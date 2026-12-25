// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The bucket backend. Objects are PUT with SigV4 and read directly by browsers
// from the bucket's public base URL, so the cell ships no bytes for a cached image.
//
// A public object replays only Content-Type, Content-Disposition and
// Cache-Control; the proxy's nosniff, CSP sandbox and CORP headers are lost.
// Nothing checks the body against its declared image type, so an origin can get
// HTML cached as `image/png`. It lands on the CDN origin, not the app origin.

import { fileSource, hashOf } from '../uploadProviders/source.js';
import { putSource } from '../uploadProviders/multipart.js';
import { signObjectRequest } from '../uploadProviders/s3.js';
import { warnOnce } from './inflight.js';
import { openStagedRemoteWrite } from './remoteWrite.js';
import type { S3CacheConfig } from './config.js';

// Re-exported for the s3 route suite, which imports its seams from this module.
export { storesInFlightForTests, resetWarnThrottleForTests } from './inflight.js';

/** Matches the proxy's one day, not the uploader's immutable year, so a deleted
 *  object stops being served within a day. */
const OBJECT_CACHE_CONTROL = 'public, max-age=86400';

/** No filename: it would come from a URL someone else controls. */
const OBJECT_CONTENT_DISPOSITION = 'inline';

/** Undici keeps the connection alive for an unread body, so it cannot be left.
 *  Cancels rather than reads: `res.text()` would buffer an unbounded body, and
 *  blocks for the full timeout on a bucket that stalls after the headers. */
async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Already consumed, errored, or no body.
  }
}

export function publicUrl(cfg: S3CacheConfig, key: string): string {
  return `${cfg.publicBaseUrl}/${objectKey(cfg, key)}`;
}

/** The prefix is pre-sanitised and `key` is a hex digest, so no percent-encoding
 *  is needed and the signed and public URLs agree byte for byte. */
export function objectKey(cfg: S3CacheConfig, key: string): string {
  return cfg.prefix ? `${cfg.prefix}/${key}` : key;
}

/** Only `missing` (a 404) may forget the index row. A 403, timeout or DNS
 *  failure is `error`; dropping the row then would orphan the bytes in the bucket. */
export type S3Read =
  | {
      kind: 'ok';
      body: Buffer;
      contentType: string;
      /** Epoch ms from `Last-Modified`, or null when the store did not say. The
       *  bucket is shared between cells, so the index row's `created_at` is not
       *  the object's age. */
      storedAt: number | null;
    }
  | { kind: 'missing' }
  | { kind: 'error' };

/** One bounded GET, shared by every remote backend. `fetch` is safe here: the
 *  undici memory hazard (#543) is buffering request bodies, not responses. */
export async function readRemote(
  url: string,
  headers: Record<string, string>,
  maxBytes: number,
  signal: AbortSignal = AbortSignal.timeout(30_000),
): Promise<S3Read> {
  try {
    const res = await fetch(url, { method: 'GET', headers, signal });
    if (res.status === 404) {
      await discard(res);
      return { kind: 'missing' };
    }
    if (!res.ok) {
      await discard(res);
      return { kind: 'error' };
    }
    // An absent Content-Length is declined: `Number(null)` is 0, which would pass
    // a finite-and-under-cap test and let `arrayBuffer()` read an unbounded body.
    const raw = res.headers.get('content-length');
    const declared = raw === null ? Number.NaN : Number(raw);
    if (!Number.isFinite(declared) || declared > maxBytes) {
      await discard(res);
      return { kind: 'error' };
    }
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > maxBytes) return { kind: 'error' };
    // An absent or unparseable header becomes null (age unknown), which the
    // caller fails closed on.
    const modified = Date.parse(res.headers.get('last-modified') ?? '');
    return {
      kind: 'ok',
      body,
      contentType: res.headers.get('content-type') || 'application/octet-stream',
      storedAt: Number.isFinite(modified) ? modified : null,
    };
  } catch {
    return { kind: 'error' };
  }
}

/** Serves a client holding a descriptor minted before the store landed;
 *  otherwise clients fetch the public URL. A 404 repairs the stale index row. */
export async function readS3(cfg: S3CacheConfig, key: string, maxBytes: number): Promise<S3Read> {
  try {
    const signed = signObjectRequest({
      method: 'GET',
      endpoint: cfg.endpoint,
      bucket: cfg.bucket,
      key: objectKey(cfg, key),
      region: cfg.region,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    });
    return await readRemote(signed.url, signed.headers, maxBytes);
  } catch {
    return { kind: 'error' };
  }
}

/** Reports whether the object is gone. S3 DeleteObject returns 204 for an
 *  absent key, so there is no 404 case. */
export async function removeS3(cfg: S3CacheConfig, key: string): Promise<boolean> {
  try {
    const signed = signObjectRequest({
      method: 'DELETE',
      endpoint: cfg.endpoint,
      bucket: cfg.bucket,
      key: objectKey(cfg, key),
      region: cfg.region,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    });
    const res = await fetch(signed.url, {
      method: 'DELETE',
      headers: signed.headers,
      signal: AbortSignal.timeout(30_000),
    });
    await discard(res);
    return res.ok;
  } catch {
    return false;
  }
}

// The alias keeps the name the route suite imports.
export type { RemoteWriter as S3Writer } from './remoteWrite.js';

export async function openS3Write(
  cfg: S3CacheConfig,
  key: string,
): Promise<import('./remoteWrite.js').RemoteWriter | null> {
  return openStagedRemoteWrite(
    cfg.stagingDir,
    key,
    'bucket',
    async (stagedPath, size, contentType) => {
      const source = fileSource(stagedPath, size);
      // Two streamed passes over the temp file, one to hash and one to send,
      // rather than one pass through the heap.
      const payloadHash = await hashOf(source);
      const signed = signObjectRequest({
        method: 'PUT',
        endpoint: cfg.endpoint,
        bucket: cfg.bucket,
        key: objectKey(cfg, key),
        payloadHash,
        contentType,
        cacheControl: OBJECT_CACHE_CONTROL,
        contentDisposition: OBJECT_CONTENT_DISPOSITION,
        region: cfg.region,
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      });
      // `putSource` has a 60 s default timeout, so a stalled bucket cannot pin a
      // staged file forever.
      const resp = await putSource(signed.url, source, { headers: signed.headers });
      if (resp.status >= 200 && resp.status < 300) return true;
      warnOnce(`bucket refused a store: ${resp.status} ${resp.text.slice(0, 200)}`);
      return false;
    },
  );
}
