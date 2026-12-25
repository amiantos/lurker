// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The upload size cap (#627). Three ceilings stack and the smallest wins: the
// instance ceiling (#1131), the proxy body limit the operator declares in
// LURKER_MAX_UPLOAD_MB, and the per-user cap. Bytes are the canonical unit.

import { getUserSettings } from '../../db/settings.js';
import { uploadCeilingMbStandalone } from '../../db/instanceSettings.js';
import { isNodeMode } from '../../utils/edition.js';
import { defaultsAsObject, getOption } from '../settingsRegistry.js';
import { nodeUploadLimits } from '../uploadProviders/nodeUpload.js';
import { resolveUploader, type UploaderPolicy } from '../uploadProviders/resolve.js';

const MIB = 1024 * 1024;

/** The archive streams to a temp file, so memory stays flat. */
export const MAX_IMPORT_BYTES = 500 * 1024 * 1024;

/** In MiB (#1131). Not cached: an admin's change applies to the next upload. */
export function uploadCeilingMb(): number {
  return isNodeMode() ? nodeUploadLimits().maxMb : uploadCeilingMbStandalone();
}

export function uploadCeilingBytes(): number {
  return uploadCeilingMb() * MIB;
}

// A proxy limit covers the whole request body, but multer's fileSize and the
// advertised cap describe the file part alone, so the multipart envelope comes
// off the top. 64 KiB is far more than it needs.
const ENVELOPE_HEADROOM_BYTES = 64 * 1024;

export function effectiveSettings(userId: number): Record<string, unknown> {
  return { ...defaultsAsObject(), ...getUserSettings(userId) };
}

/** The setting is in MiB. 0 (the registry default) or anything unusable means
 *  the instance ceiling (#1131). Not clamped here. */
export function userCapBytes(settings: Record<string, unknown>): number {
  // `Number(x)` throws on an object with a null `toString`, and an import copies
  // settings rows unvalidated.
  const raw = settings['uploads.image.max_upload_mb'];
  const n = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n * MIB : uploadCeilingBytes();
}

let warnedBadTransportCap = false;

/**
 * The operator's declared proxy body limit, unclamped (the import route's larger
 * limit needs it raw), or null when none. An env var so a tenant cannot raise it.
 * Decimal MB: proxies disagree on the unit, and decimal is the smaller reading.
 */
export function declaredTransportCapBytes(): number | null {
  const raw = (process.env.LURKER_MAX_UPLOAD_MB || '').trim();
  if (!raw) return null;
  const mb = Math.floor(Number(raw));
  if (!Number.isFinite(mb) || mb <= 0) {
    // "100MB" parses to NaN. A typo must not refuse every upload, so it means
    // no ceiling.
    if (!warnedBadTransportCap) {
      warnedBadTransportCap = true;
      console.warn(
        `[lurker] LURKER_MAX_UPLOAD_MB="${raw}" is not a positive whole number of ` +
          'megabytes; ignoring it. Uploads are NOT bounded by a transport ceiling. ' +
          'Use a bare integer, e.g. LURKER_MAX_UPLOAD_MB=100.',
      );
    }
    return null;
  }
  return mb * 1_000_000 - ENVELOPE_HEADROOM_BYTES;
}

export function transportCapBytes(): number {
  const ceiling = uploadCeilingBytes();
  return Math.min(declaredTransportCapBytes() ?? ceiling, ceiling);
}

/** Applies the transport ceiling to a caller with its own limit (the import route, #649). */
export function clampToTransport(ownLimitBytes: number): number {
  const declared = declaredTransportCapBytes();
  return declared == null ? ownLimitBytes : Math.max(1, Math.min(ownLimitBytes, declared));
}

// A chunked upload (#650) is capped per chunk by the transport ceiling, not per
// file. 16 MiB keeps a dropped connection's loss small.
const UPLOAD_CHUNK_MAX_BYTES = 16 * 1024 * 1024;
let chunkBytesOverride: number | null = null;

export function uploadChunkBytes(): number {
  const max = chunkBytesOverride ?? UPLOAD_CHUNK_MAX_BYTES;
  const declared = declaredTransportCapBytes();
  return Math.max(1, declared == null ? max : Math.min(max, declared));
}

export function setUploadChunkBytesForTests(bytes: number | null): void {
  chunkBytesOverride = bytes;
}

/** Whole bytes, at least 1: multer 2.4+ throws on a fractional fileSize limit. */
export function clampUploadCapBytes(bytes: number): number {
  // transportCapBytes() is already under the instance ceiling.
  return Math.max(1, Math.floor(Math.min(bytes, transportCapBytes())));
}

/** Null when the default uploader is unusable; the cap then falls back to the
 *  user's own settings. */
function defaultUploaderPolicy(userId: number, isAdmin: boolean): UploaderPolicy | null {
  try {
    return resolveUploader({ userId, isAdmin, requestedId: null }).policy;
  } catch {
    return null;
  }
}

export function capBytesFor(
  policy: Pick<UploaderPolicy, 'maxMb'> | null,
  settings: Record<string, unknown>,
): number {
  return clampUploadCapBytes(chunkedCapBytesFor(policy, settings));
}

/** The cap for a chunked upload (#650), which no transport ceiling touches. */
export function chunkedCapBytesFor(
  policy: Pick<UploaderPolicy, 'maxMb'> | null,
  settings: Record<string, unknown>,
): number {
  const policyMb = policy?.maxMb;
  const bytes = policyMb == null ? userCapBytes(settings) : policyMb * MIB;
  return Math.max(1, Math.floor(Math.min(bytes, uploadCeilingBytes())));
}

/** Resolved for the user's default uploader; the handler re-checks a per-upload
 *  `uploaderId` override. */
export function effectiveUploadCapBytes(userId: number, isAdmin: boolean): number {
  return capBytesFor(defaultUploaderPolicy(userId, isAdmin), effectiveSettings(userId));
}

/**
 * The longest edge the pipeline keeps of a static image (#872). Animated
 * GIF/WebP/APNG and SVG bypass the resize.
 */
export function staticImageMaxDimension(
  policy: Pick<UploaderPolicy, 'maxDim'> | null,
  settings: Record<string, unknown>,
): number {
  // Whole positive pixels: sharp rejects a resize to 0 or a fraction, and
  // resolve.ts accepts any finite number from the config row.
  const usable = (v: unknown): number | null => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  // The last fallback covers a stored value that isn't usable.
  return (
    usable(policy?.maxDim) ??
    usable(settings['uploads.image.max_dimension']) ??
    (getOption('uploads.image.max_dimension')?.default as number)
  );
}

export interface AdvertisedUploadLimits {
  maxUploadBytes: number;
  maxStaticImageDimension: number;
  maxChunkedUploadBytes: number;
  uploadChunkBytes: number;
  /** The instance ceiling (#1131), and the bound on the user's own cap setting. */
  uploadCeilingBytes: number;
}

/**
 * Advisory, resolved for the user's default uploader. An `uploaderId` override
 * may keep more pixels than the default's dimension, so a client sending one
 * should upload images as-is.
 */
export function advertisedUploadLimits(userId: number, isAdmin: boolean): AdvertisedUploadLimits {
  const policy = defaultUploaderPolicy(userId, isAdmin);
  const settings = effectiveSettings(userId);
  return {
    maxUploadBytes: capBytesFor(policy, settings),
    maxStaticImageDimension: staticImageMaxDimension(policy, settings),
    maxChunkedUploadBytes: chunkedCapBytesFor(policy, settings),
    uploadChunkBytes: uploadChunkBytes(),
    uploadCeilingBytes: uploadCeilingBytes(),
  };
}

/** One decimal below 10 MB: the transport headroom makes a whole number wrong. */
export function formatCapMb(bytes: number): string {
  const mb = bytes / MIB;
  return (mb >= 10 ? Math.floor(mb) : Math.floor(mb * 10) / 10).toString();
}
