// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// One upload, from a temp file on disk to a stored, recorded URL. Shared by
// POST /api/uploads and the bouncer's FILEHOST route. A failure the caller
// should answer is an UploadRequestError; anything else propagates.

import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from '../../utils/dataDir.js';
import { randomId } from '../uploadProviders/objectKey.js';
import { bufferSource, fileSource, type UploadSource } from '../uploadProviders/source.js';
import {
  effectiveSettings,
  capBytesFor,
  chunkedCapBytesFor,
  formatCapMb,
  staticImageMaxDimension,
} from './uploadLimits.js';
import * as imagePipeline from '../media/imagePipeline.js';
import { absolutizeUrl, remoteThumbStore } from './uploadThumbStore.js';
import { makeUploadProgress } from './uploadProgress.js';
import {
  classifyUpload,
  UnsupportedTypeError,
  type Classification,
} from '../media/contentClass.js';
import { scrubMediaFile, MediaScrubError } from '../media/mediaScrub.js';
import {
  resolveUploader,
  deletableWith,
  UploaderUnavailableError,
  UploaderNotConfiguredError,
  type ResolvedUploader,
} from '../uploadProviders/resolve.js';
import { insertUpload } from '../../db/uploadHistory.js';
import { findUserById, restrictionsOf } from '../../db/users.js';
import { UPLOADS_RESTRICTED } from '../../../shared/accountRestrictions.js';
import { hostedDeletable } from './hostedUploadDelete.js';
import { reportUploadSoon } from '../moderationReport.js';
import { previewsEnabled } from '../../utils/previews.js';
import { posterForUploadSoon, posterableUrl } from './uploadPoster.js';

// Uploads land in a temp file, never in the heap. 0o700: an in-flight upload is
// private and must not be readable by other local users on a shared host.
export const UPLOAD_TMP_DIR = path.join(resolveDataDir(), 'tmp', 'uploads');
fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true, mode: 0o700 });

/** The `up-` prefix is what sweepTempUploads (routes/uploads.ts) clears after
 *  a crash. */
export function uploadTempName(): string {
  return `up-${randomId()}`;
}

/** A failure to answer with `status`; `extra` rides along in a JSON body. */
export class UploadRequestError extends Error {
  readonly status: number;
  readonly extra: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'UploadRequestError';
    this.status = status;
    this.extra = extra;
  }
}

export interface UploadInput {
  userId: number;
  isAdmin: boolean;
  /** The upload's temp file. The caller removes it afterwards (the local driver
   *  may already have renamed it away). */
  tempPath: string;
  size: number;
  /** The MIME the client claimed. Classification reads the bytes, not this. */
  claimedMime: string;
  originalName: string;
  /** A per-upload uploader override, or null for the user's default. */
  requestedUploaderId: number | null;
  progressToken: string | null;
  /** Arrived in chunks (#650): the proxy's body limit never applied to it. */
  chunked?: boolean;
  /** A profile avatar (#1189): an image, cropped square. */
  avatar?: boolean;
  /** The instance's public origin, asked for only when a local upload's
   *  root-relative URL needs absolutizing. '' leaves the URL relative. */
  baseUrl: () => string;
}

export interface UploadOutput {
  id: number;
  url: string;
  mime: string;
  can_delete: boolean;
  thumbnail_url?: string;
}

// PROVIDER_AUTH is not a 401: the client's api() treats any 401 as a dead
// Lurker session and reloads to the login page. Only a config the user can
// fix is a 400.
export function providerErrorStatus(e: { code?: string }): number {
  return e.code === 'PROVIDER_CONFIG' ? 400 : 502;
}

/**
 * The 415 for an image the pipeline could not decode. The libvips sharp
 * installs has no HEVC decoder, so HEIC fails routinely, and sharp's own error
 * text gives a user nothing to act on (#626).
 */
function undecodableMessage(mime: string, detail: string): string {
  if (mime === 'image/heic' || mime === 'image/heif') {
    return `this HEIC photo could not be decoded — export it as JPEG or PNG and upload that (${detail})`;
  }
  return detail;
}

export async function processUpload(input: UploadInput): Promise<UploadOutput> {
  // Refused here because every path onto an uploader goes through this
  // function, including a chunked finish and the bouncer's FILEHOST.
  if (!restrictionsOf(findUserById(input.userId)).uploads) {
    throw new UploadRequestError(403, UPLOADS_RESTRICTED);
  }
  // No control characters in the name: it goes into a provider's multipart
  // header and the uploads list, and a `filename*` can percent-encode a CR or LF.
  const originalName = (input.originalName || '').replace(/\p{Cc}/gu, '');

  let resolved: ResolvedUploader;
  try {
    resolved = resolveUploader({
      userId: input.userId,
      isAdmin: input.isAdmin,
      requestedId: input.requestedUploaderId,
    });
  } catch (err) {
    // A locked instance default that the operator hasn't configured.
    if (err instanceof UploaderNotConfiguredError) throw new UploadRequestError(503, err.message);
    if (err instanceof UploaderUnavailableError) throw new UploadRequestError(400, err.message);
    throw err;
  }

  // Without a token (#545) this is a no-op; progress is never a precondition
  // for uploading.
  const progress = makeUploadProgress(input.userId, input.progressToken, resolved.driver.label);

  const settings = effectiveSettings(input.userId);
  // A policy cap wins over the user's setting. The cap is clamped to the proxy's
  // transport ceiling (#627) so an oversized body gets a real 413; a chunked
  // upload never crossed the proxy in one piece, so it skips the ceiling (#650).
  const maxBytes = input.chunked
    ? chunkedCapBytesFor(resolved.policy, settings)
    : capBytesFor(resolved.policy, settings);
  if (input.size > maxBytes) {
    throw new UploadRequestError(413, `file exceeds ${formatCapMb(maxBytes)} MB`);
  }

  // Classified from the magic bytes, never the claimed MIME (#515): a claim
  // would be a route around the image pipeline's EXIF scrub.
  let classified: Classification;
  try {
    // The filename only lets a `.md`/`.json` keep its name where no MIME is
    // registered for it (#788). It cannot widen the accepted set.
    classified = await classifyUpload(input.tempPath, input.claimedMime, originalName);
  } catch (err) {
    if (err instanceof UnsupportedTypeError) throw new UploadRequestError(415, err.message);
    throw err;
  }
  const contentClass = classified.contentClass;
  // The format has no policy override (#560). A media poster's thumbnail
  // follows it too.
  const userImageFormat: imagePipeline.OutputFormat =
    settings['uploads.image.format'] === 'jpeg' ? 'jpeg' : 'webp';
  // sharp reads an APNG's first frame only, so cropping one would lose its
  // animation.
  if (input.avatar && (contentClass !== 'image' || classified.mime === 'image/apng')) {
    throw new UploadRequestError(
      415,
      contentClass === 'image'
        ? "an animated PNG can't be cropped; try a GIF or WebP"
        : 'an avatar must be an image',
    );
  }

  // This is how hosted, whose dropper takes images and text only, refuses media.
  if (!resolved.driver.capabilities.acceptsContentClasses.includes(contentClass)) {
    throw new UploadRequestError(
      415,
      `${resolved.driver.label} does not accept ${contentClass} files`,
    );
  }

  let outSource: UploadSource;
  let outMime: string;
  let outExt: string;
  let outByteSize: number;
  let outWidth: number | null = null;
  let outHeight: number | null = null;
  let thumb: Buffer | null = null;

  // The pipeline is native one-shots, so this phase is announced, not measured.
  progress.processing();

  if (contentClass === 'text' || contentClass === 'media') {
    // Passthrough: the driver streams the temp file (#543).
    if (contentClass === 'media') {
      // Metadata is stripped in place first: a phone's MP4 carries GPS in
      // moov/udta, the leak #516 closed for photos.
      try {
        await scrubMediaFile(input.tempPath, classified.mime);
      } catch (err) {
        if (err instanceof MediaScrubError) throw new UploadRequestError(415, err.message);
        throw err;
      }
    }
    // Re-stat rather than trust the scrub to preserve size: this becomes the
    // Content-Length, and a wrong one truncates the body or hangs the request.
    const { size: bytesOnDisk } = await fs.promises.stat(input.tempPath);
    outSource = fileSource(input.tempPath, bytesOnDisk);
    outMime = classified.mime;
    outExt = classified.ext;
    outByteSize = bytesOnDisk;
  } else {
    const format = userImageFormat;
    const quality = resolved.policy.quality ?? (Number(settings['uploads.image.quality']) || 85);
    let optimized: imagePipeline.OptimizeResult;
    try {
      optimized = input.avatar
        ? await imagePipeline.avatar(input.tempPath, { quality, format })
        : await imagePipeline.optimize(input.tempPath, {
            maxDim: staticImageMaxDimension(resolved.policy, settings),
            quality,
            format,
            // Only the hosted locked uploader's policy rejects SVG.
            rasterOnly: resolved.policy.rasterOnly,
          });
      // An avatar's thumb is of the crop. Inside the try: it decodes the
      // original a second time, and can fail the same way.
      thumb = await imagePipeline.thumbnail(input.avatar ? optimized.buffer : input.tempPath, {
        format,
      });
    } catch (err) {
      const e = err as { code?: string; message?: string };
      if (e.code === 'UNSUPPORTED_FORMAT') {
        throw new UploadRequestError(415, undecodableMessage(classified.mime, e.message ?? ''));
      }
      throw err;
    }
    // The optimized image is small and bounded, so it stays a buffer.
    outSource = bufferSource(optimized.buffer);
    outMime = optimized.mime;
    outExt = optimized.ext;
    outByteSize = optimized.byteSize;
    outWidth = optimized.width;
    outHeight = optimized.height;
  }

  const baseName = originalName.replace(/\.[^.]+$/, '') || `upload-${Date.now()}`;
  const filename = `${baseName}.${outExt}`;

  // Announced before the first byte: some drivers report no progress (`local`
  // renames the file).
  progress.sending();

  // provider.upload is from an untyped JS module boundary
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let result: any;
  try {
    result = await resolved.driver.upload(
      outSource,
      { filename, mime: outMime, contentClass, onProgress: progress.onBytes },
      resolved.driverConfig,
    );
  } catch (err) {
    const e = err as { code?: string; message?: string };
    throw new UploadRequestError(providerErrorStatus(e), e.message ?? '', {
      provider: resolved.driverId,
    });
  }

  const storesRemotely = resolved.driver.capabilities.storesRemotely;
  const mainUrl = absolutizeUrl(result.url as string, storesRemotely, input.baseUrl);

  // A hostsThumbnails uploader stores the thumb remotely, keeping it out of the
  // DB and its backups. A failed thumb upload falls back to the inline BLOB.
  const storeThumbRemotely = remoteThumbStore(
    resolved.driver,
    resolved.driverConfig,
    input.baseUrl,
  );
  let thumbnailBlob: Buffer | null = thumb;
  let thumbnailUrl: string | null = null;
  if (resolved.policy.hostsThumbnails && thumb) {
    try {
      thumbnailUrl = await storeThumbRemotely(thumb);
      if (thumbnailUrl) thumbnailBlob = null;
    } catch {
      // fall back to the inline BLOB
    }
  }

  const id = insertUpload(input.userId, {
    provider: resolved.driverId,
    url: mainUrl,
    filename: originalName || null,
    mime: outMime,
    byte_size: outByteSize,
    width: outWidth,
    height: outHeight,
    thumbnail: thumbnailBlob,
    thumbnail_url: thumbnailUrl,
    uploader_config_id: resolved.configId,
    ref: (result.ref as string | undefined) ?? null,
  });

  // A no-op without a control plane; fire-and-forget.
  reportUploadSoon({
    cell_upload_id: id,
    cell_user_id: input.userId,
    url: mainUrl,
    thumb_url: thumbnailUrl,
    mime: outMime,
    byte_size: outByteSize,
    width: outWidth,
    height: outHeight,
  });

  // Media has no thumbnail yet: the decoder makes its poster from the stored
  // URL after this answers (#778).
  if (contentClass === 'media' && previewsEnabled() && posterableUrl(mainUrl)) {
    posterForUploadSoon({
      userId: input.userId,
      uploadId: id,
      url: mainUrl,
      format: userImageFormat,
      storeRemotely: resolved.policy.hostsThumbnails ? storeThumbRemotely : null,
    });
  }

  // The driver returns a ref only if this upload's bytes can be destroyed
  // later. Hosted uploads are deleted through the control plane.
  const canDelete =
    hostedDeletable(
      { provider: resolved.driver.driver, uploader_config_id: resolved.configId },
      input.isAdmin,
    ) ||
    (Boolean(result.ref) && deletableWith(resolved.driver, resolved.driverConfig));
  return {
    id,
    url: mainUrl,
    // Derived from the bytes; the client builds its optimistic history row
    // from it.
    mime: outMime,
    can_delete: canDelete,
    ...(thumbnailUrl ? { thumbnail_url: thumbnailUrl } : {}),
  };
}
