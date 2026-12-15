// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// One upload, from a file already on disk to a stored, recorded URL: resolve the
// uploader, check the cap, classify, run the pipeline, hand it to the driver,
// thumbnail, record. Both upload routes share it: POST /api/uploads (the web and
// iOS apps, multipart) and the bouncer's FILEHOST route (IRC clients, a raw
// body). A failure the caller should answer is an UploadRequestError carrying
// its status; anything else is a bug and propagates.

import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from '../utils/dataDir.js';
import { randomId } from './uploadProviders/objectKey.js';
import { bufferSource, fileSource, type UploadSource } from './uploadProviders/source.js';
import {
  effectiveSettings,
  capBytesFor,
  chunkedCapBytesFor,
  formatCapMb,
  staticImageMaxDimension,
} from './uploadLimits.js';
import * as imagePipeline from './imagePipeline.js';
import { absolutizeUrl, remoteThumbStore } from './uploadThumbStore.js';
import { makeUploadProgress } from './uploadProgress.js';
import { classifyUpload, UnsupportedTypeError, type Classification } from './contentClass.js';
import { scrubMediaFile, MediaScrubError } from './mediaScrub.js';
import {
  resolveUploader,
  deletableWith,
  UploaderUnavailableError,
  UploaderNotConfiguredError,
  type ResolvedUploader,
} from './uploadProviders/resolve.js';
import { getUploaderConfig } from '../db/uploaderConfig.js';
import { insertUpload } from '../db/uploadHistory.js';
import { findUserById, restrictionsOf } from '../db/users.js';
import { UPLOADS_RESTRICTED } from '../../shared/accountRestrictions.js';
import { hostedDeletable } from './hostedUploadDelete.js';
import { reportUploadSoon } from './moderationReport.js';
import { previewsEnabled } from '../utils/previews.js';
import { posterForUploadSoon, posterableUrl } from './uploadPoster.js';

// Uploads land in a temp file, never in the heap. multer's memoryStorage used to
// hold the whole file, and the drivers then copied it again (and fetch copied it a
// third time) — a 200 MB upload cost ~1 GB of RSS. See services/uploadProviders/
// source.ts for the measurements. Everything downstream takes an UploadSource.
// 0o700: an in-flight upload is the user's private data and must not be readable
// by other local users on a shared host. Matches routes/exports.ts's staged-import
// posture.
export const UPLOAD_TMP_DIR = path.join(resolveDataDir(), 'tmp', 'uploads');
fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true, mode: 0o700 });

/** A fresh temp file name for an upload. The `up-` prefix is what
 *  sweepTempUploads (routes/uploads.ts) clears after a crash. */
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
  expiration?: unknown;
  linkDomain?: unknown;
  /** Arrived in chunks (#650): no proxy limit applied to the file, so none
   *  caps it here. */
  chunked?: boolean;
  /** An avatar for the profile editor (#1189): an image, cropped square and
   *  sized (imagePipeline.avatar). */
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

// Map a driver error onto an HTTP status. PROVIDER_AUTH deliberately does NOT
// become 401: that's the provider rejecting the uploader's stored credential,
// not the caller's Lurker session — and the client's api() treats any 401 as a
// dead session and hard-reloads to the login page. Upstream failures of every
// kind are 502; only a config the user can fix themselves is a 400.
export function providerErrorStatus(e: { code?: string }): number {
  return e.code === 'PROVIDER_CONFIG' ? 400 : 502;
}

/**
 * The 415 for an image the pipeline could not decode.
 *
 * ⚠ HEIC gets a sentence of its own because it is the one format that fails here
 * as a matter of course, not because the file is damaged. An iPhone photo is
 * HEVC-coded, and the libvips sharp installs has no HEVC decoder: it reads the
 * header, takes the file for an image, and cannot decode a pixel. Lurker does not
 * ship a decoder of its own for it either. sharp's words for that ("bad seek",
 * "security limit exceeded" — #626) give a user nothing to act on; what does is
 * that a JPEG export of the same photo gets through.
 */
function undecodableMessage(mime: string, detail: string): string {
  if (mime === 'image/heic' || mime === 'image/heif') {
    return `this HEIC photo could not be decoded — export it as JPEG or PNG and upload that (${detail})`;
  }
  return detail;
}

export async function processUpload(input: UploadInput): Promise<UploadOutput> {
  // An account held off the uploaders (shared/accountRestrictions.ts) is
  // refused HERE, because this is the one function every path that puts a
  // file on an uploader goes through: the web route, a chunked session's
  // finish, and the bouncer's soju.im/FILEHOST. The routes that can refuse
  // earlier (before a body is spooled, before chunks are accepted) also do,
  // but this is the gate that cannot be missed by a new entry point.
  if (!restrictionsOf(findUserById(input.userId)).uploads) {
    throw new UploadRequestError(403, UPLOADS_RESTRICTED);
  }
  // No control characters in the name: it goes into a provider's multipart
  // header and the uploads list, and a `filename*` can percent-encode a CR or LF.
  const originalName = (input.originalName || '').replace(/\p{Cc}/gu, '');

  // Resolve the configured uploader. Every isNodeMode() branch the old route
  // made (which provider, whose credentials, which caps, SVG policy, thumbnail
  // strategy) is now derived from the resolved uploader's driver + policy.
  let resolved: ResolvedUploader;
  try {
    resolved = resolveUploader({
      userId: input.userId,
      isAdmin: input.isAdmin,
      requestedId: input.requestedUploaderId,
    });
  } catch (err) {
    // A locked instance default that the operator hasn't configured →
    // server-side 503 (was: isNodeMode() && !nodeUploadConfigured()).
    if (err instanceof UploaderNotConfiguredError) throw new UploadRequestError(503, err.message);
    // No usable uploader for this account → ask the user to pick one.
    if (err instanceof UploaderUnavailableError) throw new UploadRequestError(400, err.message);
    throw err;
  }

  let driverConfig = resolved.driverConfig;
  if (input.expiration !== undefined || input.linkDomain !== undefined) {
    const row = getUploaderConfig(resolved.configId);
    if (input.avatar || row?.scope !== 'user' || row.owner_user_id !== input.userId) {
      throw new UploadRequestError(
        400,
        input.linkDomain !== undefined
          ? 'This uploader does not allow link domain overrides'
          : 'This uploader does not allow expiration overrides',
      );
    }
    if (input.linkDomain !== undefined) {
      const domain = input.linkDomain;
      if (
        typeof domain !== 'string' ||
        !resolved.driver.linkDomains?.(driverConfig).includes(domain)
      ) {
        throw new UploadRequestError(400, 'Unsupported link domain');
      }
      driverConfig = { ...driverConfig, linkDomains: domain };
    }
    if (input.expiration !== undefined) {
      const expiration = typeof input.expiration === 'string' ? input.expiration.trim() : '';
      if (
        !resolved.driver.capabilities.expirationOptions?.some(([value]) => value === expiration)
      ) {
        throw new UploadRequestError(400, 'Unsupported file expiration');
      }
      driverConfig = { ...driverConfig, expiration };
    }
    const error = resolved.driver.validateConfig?.(driverConfig);
    if (error) throw new UploadRequestError(400, error);
  }

  // Correlation token for the progress events (#545). Absent → makeUploadProgress
  // returns a no-op and the client falls back to an indeterminate label; progress
  // must never be a precondition for uploading.
  const progress = makeUploadProgress(input.userId, input.progressToken, resolved.driver.label);

  const settings = effectiveSettings(input.userId);
  // Size cap: operator-baked policy (hosted locked uploader) wins; otherwise
  // the user's own setting. A tenant can't lift a policy cap because the
  // policy is on the instance row, not their settings. Clamped to the
  // instance's transport ceiling last (#627), so a body the proxy in front of
  // us would have rejected anyway is refused with a real 413 rather than an
  // edge-level connection reset. A chunked upload never crossed the proxy in
  // one piece, so it gets the cap without that ceiling (#650).
  const maxBytes = input.chunked
    ? chunkedCapBytesFor(resolved.policy, settings)
    : capBytesFor(resolved.policy, settings);
  if (input.size > maxBytes) {
    throw new UploadRequestError(413, `file exceeds ${formatCapMb(maxBytes)} MB`);
  }

  // Classify from the MAGIC BYTES, never the client's claimed MIME (#515). The
  // claim used to decide this, which was survivable only while the alternative
  // branch was the image pipeline — the moment a class means "passthrough", a
  // claimed MIME is a route around imagePipeline.optimize(), and that's where
  // the EXIF scrub lives. See services/contentClass.ts.
  let classified: Classification;
  try {
    // The filename rides along only so a `.md`/`.json` keeps its name on platforms
    // that register no MIME for it (#788). It cannot widen the accepted set, and it
    // is not where the served extension comes from — see contentClass.ts.
    classified = await classifyUpload(input.tempPath, input.claimedMime, originalName);
  } catch (err) {
    if (err instanceof UnsupportedTypeError) throw new UploadRequestError(415, err.message);
    throw err;
  }
  const contentClass = classified.contentClass;
  // The output format is the user's, with no policy override: unlike maxDim/
  // quality/maxMb it isn't a cost lever the operator needs to bake, and the
  // hosted dropper accepts both webp and jpeg (#560). A media poster's
  // thumbnail follows it too.
  const userImageFormat: imagePipeline.OutputFormat =
    settings['uploads.image.format'] === 'jpeg' ? 'jpeg' : 'webp';
  // An avatar is a still or animated bitmap the crop can cut. sharp reads an
  // APNG's first frame only, so cropping one would lose its animation.
  if (input.avatar && (contentClass !== 'image' || classified.mime === 'image/apng')) {
    throw new UploadRequestError(
      415,
      contentClass === 'image'
        ? "an animated PNG can't be cropped; try a GIF or WebP"
        : 'an avatar must be an image',
    );
  }

  // Validate stage: the resolved driver must accept this class. This is what
  // makes hosted (whose dropper takes images + text only) refuse media, without
  // a policy flag anywhere.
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

  // Everything from here to the driver call is the pipeline: the sharp re-encode
  // for images, the in-place metadata scrub for media. Both are native one-shots
  // with no seam to count, so this phase is announced but not measured.
  progress.processing();

  if (contentClass === 'text' || contentClass === 'media') {
    // Passthrough: the bytes go out of the temp file exactly as they came in.
    // Nothing reads them into memory — the driver streams the file (#543).
    if (contentClass === 'media') {
      // …except the metadata, which is stripped in place first. A phone's MP4
      // carries GPS in moov/udta; passing it through untouched would re-open
      // exactly the leak #516 closed for photos. The scrub is size-preserving,
      // so the input size stays correct.
      try {
        await scrubMediaFile(input.tempPath, classified.mime);
      } catch (err) {
        if (err instanceof MediaScrubError) throw new UploadRequestError(415, err.message);
        throw err;
      }
    }
    // Re-stat rather than reuse the input size. The scrub is size-preserving by
    // construction — that's the whole reason boxes are retyped to `free` instead
    // of removed — but this size becomes the upload's Content-Length, and a
    // wrong one truncates the body or hangs the request. Don't make a network
    // framing invariant depend on a promise made in another module's comment.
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
            // SVG is rejected only where the resolved uploader's policy says so
            // (the hosted locked uploader serves raster + .txt). Self-host keeps
            // the SVG passthrough. Was: rasterOnly = isNodeMode().
            rasterOnly: resolved.policy.rasterOnly,
          });
      // An avatar's thumb is of the crop, so the editor's preview is what goes out.
      // Inside the try: it decodes the original a second time, and can fail the
      // same way.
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
    // The optimized image is small and bounded (resized + re-encoded), so it
    // stays a buffer — round-tripping it through another temp file would be
    // pointless I/O. The heap blowup this PR removes was the ORIGINAL bytes.
    outSource = bufferSource(optimized.buffer);
    outMime = optimized.mime;
    outExt = optimized.ext;
    outByteSize = optimized.byteSize;
    outWidth = optimized.width;
    outHeight = optimized.height;
  }

  const baseName = originalName.replace(/\.[^.]+$/, '') || `upload-${Date.now()}`;
  const filename = `${baseName}.${outExt}`;

  // The slow half on a home uplink, and the half the browser is blind to. Announce
  // it before the first byte so the user learns which leg they're waiting on even
  // for a driver that reports none (`local` renames the file — no wire to count).
  progress.sending();

  // provider.upload is from an untyped JS module boundary
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let result: any;
  try {
    result = await resolved.driver.upload(
      outSource,
      { filename, mime: outMime, contentClass, onProgress: progress.onBytes },
      driverConfig,
    );
  } catch (err) {
    const e = err as { code?: string; message?: string };
    throw new UploadRequestError(providerErrorStatus(e), e.message ?? '', {
      provider: resolved.driverId,
    });
  }

  const storesRemotely = resolved.driver.capabilities.storesRemotely;
  const mainUrl = absolutizeUrl(result.url as string, storesRemotely, input.baseUrl);

  // Thumbnail strategy is a resolved policy value, not isNodeMode(): a
  // hostsThumbnails uploader (the hosted in-house one) stores the thumb as a
  // remote object under a `thumbs/` prefix so it doesn't bloat the cell DB /
  // R2 backups; everyone else keeps the inline BLOB. Best-effort: a thumb
  // upload failure falls back to the BLOB so a hiccup never blocks the user.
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
      // keep thumbnailBlob — fall back to the inline BLOB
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

  // Report the upload to the control plane's moderation index. Self-gates to
  // a no-op in standalone (no control plane configured), so it's called
  // unconditionally; fire-and-forget, never blocks the response.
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

  // A video or audio file has no thumbnail yet: the decoder makes its poster
  // from the stored URL, after this answers (#778, services/uploadPoster.ts).
  if (contentClass === 'media' && previewsEnabled() && posterableUrl(mainUrl)) {
    posterForUploadSoon({
      userId: input.userId,
      uploadId: id,
      url: mainUrl,
      format: userImageFormat,
      storeRemotely: resolved.policy.hostsThumbnails ? storeThumbRemotely : null,
    });
  }

  // Deletability is decided at capture time (decision 8): the driver returned
  // a ref only if this specific upload's bytes can be destroyed later. Hosted
  // uploads are deleted through the control plane instead (control-plane #55).
  const canDelete =
    hostedDeletable(
      { provider: resolved.driver.driver, uploader_config_id: resolved.configId },
      input.isAdmin,
    ) ||
    (Boolean(result.ref) && deletableWith(resolved.driver, resolved.driverConfig));
  return {
    id,
    url: mainUrl,
    // The REAL mime, derived from the bytes — the client builds its optimistic
    // history row from this rather than from what the browser guessed, so the
    // row's type icon isn't a lie until the next refetch.
    mime: outMime,
    can_delete: canDelete,
    ...(thumbnailUrl ? { thumbnail_url: thumbnailUrl } : {}),
  };
}
