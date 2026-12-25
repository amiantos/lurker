// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The preview byte cache: `lookup` before fetching, `store` after. Every function
// answers a miss rather than throwing; the uncached path always works.

import {
  expiredCached,
  foreignCached,
  lookupCached,
  recordCached,
  forget,
} from '../../db/previewCache.js';
import { kindForContentType, MAX_IMAGE_PROXY_BYTES } from '../previews/previewShared.js';
import { imageSignatureOf, SIGNATURE_BYTES } from '../../utils/imageSignature.js';
import { cacheConfig, cacheEnabled, expired, MAX_AGE_MS } from './config.js';
import {
  evictLocal,
  objectPath,
  openLocalWrite,
  readLocal,
  removeLocal,
  type LocalRead,
} from './local.js';
import { openS3Write, readS3, removeS3, type S3Read, type S3Writer } from './s3.js';
import { openDropperWrite, readDropper } from './dropper.js';

export type { CacheConfig, CacheMode } from './config.js';
export { objectPath };
// Defined in `config.ts` to avoid an import cycle with the resolver.
export {
  byteCacheKey,
  avatarCacheKey,
  posterCacheKey,
  isPosterKey,
  cacheConfig,
  cacheEnabled,
  resetCacheConfigForTests,
} from './config.js';
export { publicByteUrl, publicObjectUrl } from './publicUrl.js';

/**
 * The only hit shape, for every backend. Sending a client to the CDN is decided at
 * descriptor-mint time (`publicByteUrl`), never by a redirect from the route: a
 * redirect would forward a client's `Authorization` header to the CDN.
 */
export interface BufferHit {
  kind: 'buffer';
  body: Buffer;
  contentType: string;
}
export type CacheHit = BufferHit;

export interface StoreWriter {
  write(chunk: Buffer): void;
  commit(contentType: string): Promise<boolean>;
  abort(): Promise<void>;
}

/**
 * Drops index rows past the age bound; returns how many went. `s3` has no size
 * ceiling and few reads to repair on (its hits are served from a URL the cell never
 * sees fetched), so this sweep is what bounds its index. Bounded per pass.
 */
const SWEEP_BATCH = 500;

export async function sweepPreviewCache(): Promise<number> {
  try {
    const cfg = cacheConfig();
    if (cfg.mode === 'off') return 0;

    const cutoff = new Date(Date.now() - MAX_AGE_MS).toISOString();
    let swept = 0;
    for (const entry of expiredCached(cfg.mode, cutoff, SWEEP_BATCH)) {
      // Bytes first, then the row, so no object is left unindexed. `s3` objects are
      // not deleted: retention there is the bucket's lifecycle rule.
      if (cfg.mode === 'local' && !(await removeLocal(cfg, entry.key))) continue;
      forget(entry.key);
      swept++;
    }

    // Rows from a backend that is no longer configured; nothing else revisits them.
    // The row only: the old backend's location is unknown here, so its bytes are
    // left for the operator.
    for (const entry of foreignCached(cfg.mode, SWEEP_BATCH)) {
      forget(entry.key);
      swept++;
    }
    return swept;
  } catch {
    return 0;
  }
}

/**
 * Uses `kindForContentType`, not `startsWith('image/')`: that allowlist is what
 * refuses `image/svg+xml`.
 */
export function cacheable(
  contentType: string | undefined,
  isRangeRequest: boolean,
  cacheControl?: string,
): boolean {
  if (!cacheEnabled()) return false;
  // Range requests bypass the cache: it cannot answer a byte window.
  if (isRangeRequest) return false;
  if (!originPermitsStoring(cacheControl)) return false;
  return !!contentType && kindForContentType(contentType) === 'image';
}

/**
 * Whether the origin permits keeping a copy. No Cache-Control is permission.
 * `no-cache` is refused because this cache never revalidates; `private` because
 * this is a shared cache.
 */
function originPermitsStoring(cacheControl: string | undefined): boolean {
  if (!cacheControl) return true;
  const directives = cacheControl
    .toLowerCase()
    .split(',')
    .map((d) => d.trim());
  if (
    directives.includes('no-store') ||
    directives.includes('no-cache') ||
    directives.includes('private')
  ) {
    return false;
  }
  // A positive `s-maxage` overrides `max-age` for a shared cache (RFC 9111 §5.2.2.10).
  const shared = directives.find((d) => /^s-maxage=\d+$/.test(d));
  if (shared) return Number(shared.slice('s-maxage='.length)) > 0;
  // Only an explicit `max-age=0` refuses (GitHub's og:image placeholder sends it);
  // a missing or unparseable max-age does not.
  return !directives.some((d) => /^max-age=0+$/.test(d));
}

/**
 * Keys a remote backend reported missing, and until when (epoch ms). Spares a repeat
 * bucket 404 for URLs that are never stored. Consulted only when no row exists.
 */
const absentFromBackend = new Map<string, number>();
const ABSENT_MEMO_MS = 60_000;

function noteAbsent(key: string, now = Date.now()): void {
  for (const [seen, until] of absentFromBackend) {
    if (until <= now) absentFromBackend.delete(seen);
  }
  absentFromBackend.set(key, now + ABSENT_MEMO_MS);
}

function forgetAbsent(key: string): void {
  absentFromBackend.delete(key);
}

function recentlyAbsent(key: string, now = Date.now()): boolean {
  const until = absentFromBackend.get(key);
  if (until === undefined) return false;
  if (until <= now) {
    absentFromBackend.delete(key);
    return false;
  }
  return true;
}

export function resetAbsentMemoForTests(): void {
  absentFromBackend.clear();
}

/**
 * A cached copy, or null. Never throws.
 *
 * A row whose object is missing or the wrong size is dropped: the writer does not
 * fsync before renaming, so a crash can leave a short file under a full-length row.
 *
 * On a remote backend an absent or expired row does not mean the object is gone
 * (#776): the object outlives its row, so the backend is asked and only a 404 means
 * gone. A cold hit records no row: the object's age is unknown, and a row stamped
 * now could outlive the bucket's lifecycle rule and let `publicByteUrl` mint a dead URL.
 */
export async function lookup(key: string): Promise<CacheHit | null> {
  try {
    const cfg = cacheConfig();
    if (cfg.mode === 'off') return null;

    let entry = lookupCached(key);
    if (entry && entry.backend !== cfg.mode) {
      forget(key);
      entry = null;
    }

    // The row's age is a proxy for the object's. On a shared bucket another cell may
    // have rewritten the object, so a stale remote row falls through and the bound
    // is enforced on the object's `Last-Modified` in the cold branch.
    if (entry && expired(entry.createdAt)) {
      if (cfg.mode === 'local') {
        if (await removeLocal(cfg, key)) forget(key);
        return null;
      }
      // The remote row is kept: it carries the size and content type the read is
      // checked against, and only a 404 may drop it.
    }

    // No cold path for `local`: an absent row means an eviction, and resurrecting
    // the file would desync the size accounting.
    if (!entry && cfg.mode === 'local') return null;
    // The memo applies only with no row; an expired row is worth one probe.
    if (!entry && recentlyAbsent(key)) return null;

    // `remote` is held separately because the cold branch needs the object's age and
    // content type, which `LocalRead` does not carry.
    let read: LocalRead | S3Read;
    let remote: S3Read | null = null;
    if (cfg.mode === 'local') {
      read = await readLocal(cfg, key);
    } else {
      remote =
        cfg.mode === 's3'
          ? await readS3(cfg, key, MAX_IMAGE_PROXY_BYTES)
          : await readDropper(cfg, key, MAX_IMAGE_PROXY_BYTES);
      read = remote;
    }
    // Only a missing object (ENOENT, 404) forgets its row. A transient error is a
    // plain miss, or the row would go while the object stayed.
    if (read.kind === 'missing') {
      forget(key);
      if (cfg.mode !== 'local') noteAbsent(key);
      return null;
    }
    if (read.kind === 'error') return null;

    if (entry) {
      if (read.body.length !== entry.size) {
        // `local` drops the row only if the bad file went with it. A remote object
        // of the wrong size is left alone; the next store rewrites it.
        if (cfg.mode !== 'local' || (await removeLocal(cfg, key))) forget(key);
        return null;
      }
      return { kind: 'buffer', body: read.body, contentType: entry.contentType };
    }

    // A cold hit: no row vouches for these bytes, so age, type and signature are
    // checked on the object. A missing `Last-Modified` fails closed.
    if (!remote || remote.kind !== 'ok') return null;
    if (remote.storedAt === null || Date.now() - remote.storedAt > MAX_AGE_MS) return null;

    const contentType = remote.contentType.split(';')[0].trim().toLowerCase();
    if (kindForContentType(contentType) !== 'image') return null;
    if (!imageSignatureOf(read.body.subarray(0, SIGNATURE_BYTES))) return null;
    return { kind: 'buffer', body: read.body, contentType };
  } catch {
    return null;
  }
}
/**
 * Outstanding cache decisions, not outstanding writes. A test seam: the route does
 * not await a store, so a test asserting that nothing was cached has to wait for
 * the decision to be reached.
 */
let pendingDecisions = 0;
let decisionWaiters: Array<() => void> = [];

/** Returns the one-shot settle for a decision that has begun. */
export function trackPendingStore(): () => void {
  pendingDecisions++;
  let settled = false;
  return () => {
    if (settled) return;
    settled = true;
    pendingDecisions--;
    if (pendingDecisions > 0) return;
    const waiters = decisionWaiters;
    decisionWaiters = [];
    for (const w of waiters) w();
  };
}

/** Test-only. */
export function whenStoresSettle(): Promise<void> {
  if (pendingDecisions === 0) return Promise.resolve();
  return new Promise((resolve) => decisionWaiters.push(resolve));
}

/**
 * Returns whether anything was kept. Never throws. The row is written after the
 * bytes, and the bytes are rolled back if the index write fails.
 */
export async function store(key: string, body: Buffer, contentType: string): Promise<boolean> {
  const writer = await beginStore(key, body.length);
  if (!writer) return false;
  writer.write(body);
  return writer.commit(contentType);
}

/**
 * Begins storing an object whose bytes are still arriving. Room is made before any
 * byte is written, so eviction does not depend on a write that a full volume would
 * fail. `expected` is the origin's declared length, or the transfer cap
 * when it gave none. An object larger than the whole ceiling is refused: eviction
 * could never make room for it and would discard live entries trying.
 */
export async function beginStore(key: string, expected: number): Promise<StoreWriter | null> {
  try {
    const cfg = cacheConfig();
    if (cfg.mode === 'off') return null;

    // Only `local` has a size ceiling; a bucket's retention is its lifecycle rule.
    if (cfg.mode === 'local') {
      if (expected > cfg.maxBytes) return null;
      await evictLocal(cfg, expected);
    }

    // `local` carries the content type in the index row alone; `s3` puts it on the
    // object, where a browser reading it directly sees it.
    let writer: S3Writer;
    if (cfg.mode === 'local') {
      const local = await openLocalWrite(cfg, key);
      if (!local) return null;
      writer = {
        write: (chunk) => local.write(chunk),
        commit: () => local.commit(),
        abort: () => local.abort(),
      };
    } else {
      const remote =
        cfg.mode === 's3' ? await openS3Write(cfg, key) : await openDropperWrite(cfg, key);
      if (!remote) return null;
      writer = remote;
    }

    let size = 0;
    const head: Buffer[] = [];
    let headLen = 0;
    return {
      write(chunk: Buffer): void {
        if (headLen < SIGNATURE_BYTES) {
          // Copied: a `subarray` view would pin the whole chunk until `commit`.
          const want = Buffer.from(chunk.subarray(0, SIGNATURE_BYTES - headLen));
          head.push(want);
          headLen += want.length;
        }
        size += chunk.length;
        writer.write(chunk);
      },
      async commit(contentType: string): Promise<boolean> {
        try {
          // An empty body is aborted so the writer's stream and temp file are released.
          if (size === 0) {
            await writer.abort();
            return false;
          }
          // The Content-Type is the origin's claim. Without a signature check, HTML
          // sent as `image/png` would be stored and served inline from this origin.
          // An unrecognised format is not cached.
          if (!imageSignatureOf(Buffer.concat(head))) {
            await writer.abort();
            return false;
          }
          if (!(await writer.commit(contentType))) return false;
          forgetAbsent(key);
          try {
            recordCached({ key, backend: cfg.mode, contentType, size });
          } catch {
            // The bytes landed without an index row, so they are removed. `dropper`
            // has no rollback: the cell holds an upload-only key, and the hosted
            // bucket's lifecycle rule reclaims the object.
            if (cfg.mode === 'local') await removeLocal(cfg, key);
            else if (cfg.mode === 's3') await removeS3(cfg, key);
            return false;
          }
          return true;
        } catch {
          return false;
        }
      },
      async abort(): Promise<void> {
        await writer.abort().catch(() => {});
      },
    };
  } catch {
    return null;
  }
}
