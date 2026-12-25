// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Preview byte cache configuration, read from env like the other operator-level
// knobs rather than the instance settings #681 asks for.

import crypto from 'crypto';
import path from 'path';
import { resolveDataDir } from '../../utils/dataDir.js';
import { sanitizeSegment } from '../uploadProviders/s3.js';

export type CacheMode = 'off' | 'local' | 's3' | 'dropper';

export interface LocalCacheConfig {
  mode: 'local';
  dir: string;
  /** Ceiling for the cache directory. Eviction runs before a write that would exceed it. */
  maxBytes: number;
}

export interface S3CacheConfig {
  mode: 's3';
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Public: browsers read from it directly. */
  publicBaseUrl: string;
  /** Already sanitised and slash-trimmed; may be empty. */
  prefix: string;
  /**
   * Bytes are staged in a file, not the heap: SigV4 hashes the payload before
   * signing, so they are read twice, and an un-awaited store outlives its
   * `mediaPool` slot, so nothing would bound the buffers.
   */
  stagingDir: string;
}

/**
 * The hosted backend: the operator-run dropper service writes to the fleet's
 * bucket and the CDN serves it. Hosted cells hold no bucket credentials (CP #63).
 */
export interface DropperCacheConfig {
  mode: 'dropper';
  /** Service base, e.g. `http://10.0.0.2:8025`. Plain http is allowed: it is
   *  dialled over the fleet's private VPC, never by a browser. */
  url: string;
  /** The cell's upload key. Not delete-capable. */
  apiKey: string;
  /**
   * Includes the `/previews` prefix, e.g. `https://cdn.lurker.chat/previews`.
   * The dropper stores at the literal `previews/<key>` (its KEY_PREFIX does not
   * apply); a mismatch is caught at store time.
   */
  publicBaseUrl: string;
  /** Staged in a file: the multipart POST needs an exact Content-Length up front. */
  stagingDir: string;
}

export type CacheConfig = { mode: 'off' } | LocalCacheConfig | S3CacheConfig | DropperCacheConfig;

const DEFAULT_LOCAL_MAX_BYTES = 2 * 1024 * 1024 * 1024;

function env(name: string): string {
  return (process.env[name] ?? '').trim();
}

/**
 * Misconfiguration warns once and resolves to `off` rather than throwing: the
 * uncached path is a complete feature, so a bad value must not stop boot.
 */
export function resolveCacheConfig(warn: (msg: string) => void = defaultWarn): CacheConfig {
  const mode = env('LURKER_PREVIEW_CACHE_MODE').toLowerCase();
  if (mode === '' || mode === 'off') return { mode: 'off' };

  if (mode === 'local') {
    const raw = env('LURKER_PREVIEW_CACHE_MAX_BYTES');
    // Digits only: `parseInt` would read '2GB' as 2 bytes. Past MAX_SAFE_INTEGER
    // the eviction arithmetic is no longer exact.
    const parsed = /^\d{1,19}$/.test(raw) ? Number(raw) : Number.NaN;
    const usable = Number.isSafeInteger(parsed) && parsed > 0;
    if (raw !== '' && !usable) {
      warn(
        `[preview-cache] LURKER_PREVIEW_CACHE_MAX_BYTES="${raw}" is not a usable byte count — ` +
          `falling back to ${DEFAULT_LOCAL_MAX_BYTES}.`,
      );
    }
    return {
      mode: 'local',
      dir: env('LURKER_PREVIEW_CACHE_DIR') || path.join(resolveDataDir(), 'preview-cache'),
      maxBytes: usable ? parsed : DEFAULT_LOCAL_MAX_BYTES,
    };
  }

  if (mode === 's3') return resolveS3(warn);
  if (mode === 'dropper') return resolveDropper(warn);

  warn(`[preview-cache] unknown LURKER_PREVIEW_CACHE_MODE "${mode}" — caching is OFF.`);
  return { mode: 'off' };
}

/**
 * Browsers read these objects directly at `publicBaseUrl`, so every field is
 * validated: a half-configured bucket yields public URLs that 404.
 */
function resolveS3(warn: (msg: string) => void): CacheConfig {
  const missing: string[] = [];
  const required = (name: string): string => {
    const value = env(name);
    if (!value) missing.push(name);
    return value;
  };
  const endpoint = required('LURKER_PREVIEW_CACHE_S3_ENDPOINT');
  const bucket = required('LURKER_PREVIEW_CACHE_S3_BUCKET');
  const accessKeyId = required('LURKER_PREVIEW_CACHE_S3_ACCESS_KEY_ID');
  const secretAccessKey = required('LURKER_PREVIEW_CACHE_S3_SECRET_ACCESS_KEY');
  const publicBaseUrl = required('LURKER_PREVIEW_CACHE_S3_PUBLIC_BASE_URL');

  if (missing.length) {
    warn(`[preview-cache] mode "s3" needs ${missing.join(', ')} — caching is OFF.`);
    return { mode: 'off' };
  }

  if (!validHttpsBase(publicBaseUrl, 'LURKER_PREVIEW_CACHE_S3_PUBLIC_BASE_URL', warn)) {
    return { mode: 'off' };
  }

  // Sanitised per segment: a raw '#' would truncate the signed URL at the
  // fragment, so every object would PUT to one key. The URL-unreserved alphabet
  // also avoids the SigV4 percent-encoding mismatch.
  const prefix = env('LURKER_PREVIEW_CACHE_S3_PREFIX')
    .split('/')
    .map(sanitizeSegment)
    .filter((part) => part && !/^\.+$/.test(part))
    .join('/');

  return {
    mode: 's3',
    endpoint: endpoint.replace(/\/+$/, ''),
    bucket,
    // R2 wants literally "auto"; MinIO accepts any region. Matches the uploader.
    region: env('LURKER_PREVIEW_CACHE_S3_REGION') || 'auto',
    accessKeyId,
    secretAccessKey,
    publicBaseUrl: publicBaseUrl.replace(/\/+$/, ''),
    prefix,
    stagingDir: env('LURKER_PREVIEW_CACHE_DIR') || path.join(resolveDataDir(), 'preview-cache'),
  };
}

/**
 * Validated like `resolveS3`, except that `url` may be plain http: it is
 * dialled over the fleet's private VPC, never by a browser.
 */
function resolveDropper(warn: (msg: string) => void): CacheConfig {
  const missing: string[] = [];
  const required = (name: string): string => {
    const value = env(name);
    if (!value) missing.push(name);
    return value;
  };
  const url = required('LURKER_PREVIEW_CACHE_DROPPER_URL');
  const apiKey = required('LURKER_PREVIEW_CACHE_DROPPER_API_KEY');
  const publicBaseUrl = required('LURKER_PREVIEW_CACHE_DROPPER_PUBLIC_BASE_URL');

  if (missing.length) {
    warn(`[preview-cache] mode "dropper" needs ${missing.join(', ')} — caching is OFF.`);
    return { mode: 'off' };
  }

  let service: URL;
  try {
    service = new URL(url);
  } catch {
    warn(
      `[preview-cache] LURKER_PREVIEW_CACHE_DROPPER_URL "${url}" is not a URL — caching is OFF.`,
    );
    return { mode: 'off' };
  }
  if (service.protocol !== 'https:' && service.protocol !== 'http:') {
    warn(
      `[preview-cache] LURKER_PREVIEW_CACHE_DROPPER_URL must be http(s) (got "${service.protocol}") — caching is OFF.`,
    );
    return { mode: 'off' };
  }
  // Scheme://host[:port] only: the backend appends `/api/previews` itself, so a
  // pasted full endpoint would fail every store.
  if ((service.pathname !== '/' && service.pathname !== '') || service.search || service.hash) {
    warn(
      `[preview-cache] LURKER_PREVIEW_CACHE_DROPPER_URL must have no path, query or fragment ` +
        `(got "${url}") — the /api/previews path is appended automatically. Caching is OFF.`,
    );
    return { mode: 'off' };
  }

  if (!validHttpsBase(publicBaseUrl, 'LURKER_PREVIEW_CACHE_DROPPER_PUBLIC_BASE_URL', warn)) {
    return { mode: 'off' };
  }

  return {
    mode: 'dropper',
    url: url.replace(/\/+$/, ''),
    apiKey,
    publicBaseUrl: publicBaseUrl.replace(/\/+$/, ''),
    stagingDir: env('LURKER_PREVIEW_CACHE_DIR') || path.join(resolveDataDir(), 'preview-cache'),
  };
}

/**
 * These URLs are image sources on an https page, where an http:// image is
 * blocked as mixed content.
 */
function validHttpsBase(raw: string, label: string, warn: (msg: string) => void): boolean {
  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    warn(`[preview-cache] ${label} "${raw}" is not a URL — caching is OFF.`);
    return false;
  }
  if (base.protocol !== 'https:') {
    warn(`[preview-cache] ${label} must be https (got "${base.protocol}") — caching is OFF.`);
    return false;
  }
  return true;
}

function defaultWarn(msg: string): void {
  console.warn(msg);
}

/**
 * The bucket lifecycle rule, in days. The cell can neither run nor observe it.
 * Hosted sets 30 on the `previews/` prefix; a self-hoster's bucket is their own.
 */
const LIFECYCLE_DAYS = 30;

/**
 * How long a cached object may be served before it is re-fetched. Stays under
 * `LIFECYCLE_DAYS`, with margin for clock skew and the sweep interval, so a row
 * never outlives its object: the browser fetches the public URL directly, so
 * that 404 would go unseen. Not tied to `link_previews`' OK_TTL, which governs
 * titles (#776).
 */
export const MAX_AGE_MS = (LIFECYCLE_DAYS - 5) * 24 * 60 * 60 * 1000;

export function expired(createdAt: string): boolean {
  return Date.now() - Date.parse(createdAt) > MAX_AGE_MS;
}

/**
 * Not `db/linkPreviews.ts`'s `urlHash`: that folds in `RESOLVER_VERSION`, and a
 * metadata bump must not discard every cached byte. Fragment stripped, so `#a`
 * and `#b` of one image share an object.
 */
function hashKey(version: string, url: string): string {
  let key: string;
  try {
    const canonical = new URL(url);
    canonical.hash = '';
    key = canonical.toString();
  } catch {
    key = url.replace(/#[\s\S]*$/, '');
  }
  return crypto.createHash('sha256').update(`${version}|${key}`).digest('hex');
}

/** The shape `posterCacheKey` mints. */
export function isPosterKey(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

export function posterCacheKey(url: string): string {
  return hashKey('poster-v1', url);
}

/**
 * The decoder's resized, cropped avatar, not the origin's bytes, hence its own
 * version prefix (#1190).
 */
export function avatarCacheKey(url: string): string {
  return hashKey('avatar-v1', url);
}

export function byteCacheKey(url: string): string {
  return hashKey('bytes-v1', url);
}

/**
 * Resolved once per process: re-reading per byte request would re-run the
 * validation and re-log its warnings.
 */
let memoised: CacheConfig | null = null;

export function cacheConfig(): CacheConfig {
  memoised ??= resolveCacheConfig();
  return memoised;
}

export function resetCacheConfigForTests(): void {
  memoised = null;
}

export function cacheEnabled(): boolean {
  return cacheConfig().mode !== 'off';
}
