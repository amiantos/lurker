// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Resolves a URL to a cached preview descriptor, on client request only. No origin is fetched
// or parsed in this process: that is the decoder's job (previewClient).

import { previewsEnabled } from '../../utils/previews.js';
import { SlotPool } from '../../utils/slotPool.js';
import {
  getCachedPreview,
  putPreview,
  urlHash,
  OK_TTL_MS,
  FAIL_TTL_MS,
  type PreviewRecord,
} from '../../db/linkPreviews.js';
import { mintProxyToken, mintPosterToken } from '../media/mediaProxyToken.js';
import { isEmbeddableOrigin } from './linkEmbed.js';
import { decoderResolve, type DecoderMeta, type DecoderPoster } from './previewClient.js';
// From publicUrl.js for a historical import cycle; the index no longer imports this file.
import { publicByteUrl } from '../previewCache/publicUrl.js';
import { store, cacheEnabled, posterCacheKey, isPosterKey } from '../previewCache/index.js';

/** Checked before the URL is hashed, stored or echoed; nothing upstream caps it. */
const MAX_URL_LENGTH = 2048;

export const MAX_URLS_PER_REQUEST = 20;

/**
 * Must be >= MAX_URLS_PER_REQUEST, and overflow must queue rather than fail: resolvePreview
 * runs synchronously to its first await, so a batch starts every call before any finishes.
 */
const MAX_CONCURRENT = MAX_URLS_PER_REQUEST;
const MAX_QUEUED = 200;
/** Slot wait before giving up. The resulting `unavailable` is cached at neither end. */
const MAX_QUEUE_WAIT_MS = 10_000;

const pool = new SlotPool({
  size: MAX_CONCURRENT,
  maxQueued: MAX_QUEUED,
  waitMs: MAX_QUEUE_WAIT_MS,
});

/** Concurrent resolutions of one URL share one decoder call. */
const inFlight = new Map<string, Promise<PreviewRecord>>();

function unavailable(url: string, ttlMs: number = FAIL_TTL_MS): PreviewRecord {
  return {
    url,
    status: 'unavailable',
    kind: 'page',
    title: null,
    description: null,
    siteName: null,
    author: null,
    imageUrl: null,
    imageWidth: null,
    imageHeight: null,
    embedUrl: null,
    mime: null,
    posterKey: null,
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
  };
}

/**
 * TTL for an `unavailable` that says nothing about the URL. `expiresAt` is all a client has
 * for deciding when to re-ask, so a transient answer must not carry FAIL_TTL_MS. Short rather
 * than zero, so a saturated instance is not re-asked in a tight loop.
 */
const TRANSIENT_TTL_MS = 15_000;

/** ±25%, so simultaneous losers don't retry in lockstep. */
function transientTtl(): number {
  return Math.round(TRANSIENT_TTL_MS * (0.75 + Math.random() * 0.5));
}

/** resolvePreview must never throw; a SQLITE_BUSY here would otherwise reject a whole batch. */
function readCache(url: string): PreviewRecord | null {
  try {
    return getCachedPreview(url);
  } catch (err) {
    console.warn(`[lurker] link preview cache read failed: ${String(err)}`);
    return null;
  }
}

function writeCache(record: PreviewRecord): void {
  try {
    putPreview(record);
  } catch (err) {
    console.warn(`[lurker] link preview cache write failed: ${String(err)}`);
  }
}

/**
 * A record with neither title nor image (embedUrl only) is a degraded answer and gets
 * FAIL_TTL_MS, so it is retried within the hour.
 */
async function recordFromMeta(
  raw: string,
  meta: DecoderMeta,
  poster: DecoderPoster | null,
): Promise<PreviewRecord> {
  let posterKey: string | null = null;
  let imageWidth = meta.imageWidth;
  let imageHeight = meta.imageHeight;
  if (poster && (meta.kind === 'video' || meta.kind === 'audio') && cacheEnabled()) {
    // A poster has no origin URL to re-fetch from, so the key is recorded only when the store
    // succeeded. `store` verifies the image signature; the decoder's bytes are untrusted.
    const key = posterCacheKey(raw);
    if (await store(key, poster.jpeg, 'image/jpeg')) {
      posterKey = key;
      // For video/audio rows these columns describe the poster.
      imageWidth = poster.width;
      imageHeight = poster.height;
    }
  }
  return {
    url: raw,
    status: 'ok',
    kind: meta.kind,
    title: meta.title,
    description: meta.description,
    siteName: meta.siteName,
    author: meta.author,
    imageUrl: meta.imageUrl,
    imageWidth,
    imageHeight,
    embedUrl: meta.embedUrl,
    mime: meta.mime,
    posterKey,
    expiresAt: new Date(
      Date.now() + (meta.title || meta.imageUrl ? OK_TTL_MS : FAIL_TTL_MS),
    ).toISOString(),
  };
}

/** Never throws: every failure becomes an `unavailable` record. */
export async function resolvePreview(raw: string): Promise<PreviewRecord> {
  // Checked before the cache read: with previews off, cached answers are not served.
  if (!previewsEnabled()) return unavailable(raw, transientTtl());
  if (raw.length > MAX_URL_LENGTH) return unavailable(raw);

  const cached = readCache(raw);
  // Rows are keyed with the fragment stripped, so the stored `url` may not be the one asked.
  if (cached) return { ...cached, url: raw };

  // Keyed by storage identity so two fragments of one document coalesce.
  const key = urlHash(raw);
  const pending = inFlight.get(key);
  if (pending) return { ...(await pending), url: raw };

  const task = (async (): Promise<PreviewRecord> => {
    // The try wraps the give-up path too, so `finally` always clears the inFlight entry.
    let acquired = false;
    try {
      acquired = await pool.acquire();
      if (!acquired) {
        // Not cached: saturation says nothing about the URL.
        return unavailable(raw, transientTtl());
      }
      // Posters are requested only when the byte cache can keep them. decoderResolve never
      // throws and bounds its own deadline.
      const out = await decoderResolve(raw, cacheEnabled());
      switch (out.status) {
        case 'ok': {
          const record = await recordFromMeta(raw, out.meta, out.poster);
          writeCache(record);
          return record;
        }
        case 'refused':
          console.warn(`[lurker] link preview refused: ${out.reason}`);
          break;
        case 'none':
        case 'dead':
          break;
        case 'backoff': {
          // No row: the pause is transient. Capped so a large Retry-After cannot park a URL.
          return unavailable(raw, Math.min(out.retryAfterS, 300) * 1000);
        }
        case 'down':
          // Decoder unreachable: says nothing about the URL, so no row.
          return unavailable(raw, transientTtl());
      }
      const record = unavailable(raw);
      writeCache(record);
      return record;
    } finally {
      if (acquired) pool.release();
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, task);
  return { ...(await task), url: raw };
}

/** The wire shape handed to clients. Byte URLs are minted here; clients never construct one. */
export interface PreviewDescriptor {
  url: string;
  status: 'ok' | 'unavailable';
  kind: PreviewRecord['kind'];
  title?: string;
  description?: string;
  siteName?: string;
  author?: string;
  src?: string;
  thumb?: string;
  thumbWidth?: number;
  thumbHeight?: number;
  embedUrl?: string;
  mime?: string;
  expiresAt: string;
}

export function toDescriptor(record: PreviewRecord): PreviewDescriptor {
  const d: PreviewDescriptor = {
    url: record.url,
    status: record.status,
    kind: record.kind,
    expiresAt: record.expiresAt,
  };
  if (record.status !== 'ok') return d;

  if (record.title) d.title = record.title;
  if (record.description) d.description = record.description;
  if (record.siteName) d.siteName = record.siteName;
  if (record.author) d.author = record.author;
  if (record.mime) d.mime = record.mime;
  // embedUrl goes into a client <iframe> and came out of a cache row. There is no CSP, so
  // this allowlist check is the frame-src.
  if (record.embedUrl && isEmbeddableOrigin(record.embedUrl)) {
    d.embedUrl = record.embedUrl;
  } else if (record.kind === 'video-embed') {
    // An embed kind without an embedUrl would render a dead play button.
    d.kind = 'page';
  }

  // Video and audio get no byte URL: the proxy keeps unrequested cards from exposing readers
  // to origins, and is not a relay for media a user chooses to play.
  const relaysBytes = record.kind !== 'video' && record.kind !== 'audio';
  if (record.imageUrl && relaysBytes) {
    // A cached object is served from its public URL. publicByteUrl returns null when unsure,
    // and the proxy path is the fallback.
    const proxied =
      publicByteUrl(record.imageUrl) ??
      `/api/link-preview/media/${mintProxyToken(record.imageUrl)}`;
    // `src` when the bytes are the content, `thumb` when they decorate a card.
    if (record.kind === 'image') {
      d.src = proxied;
    } else {
      d.thumb = proxied;
    }
    // Sent only with the image they describe, or a client reserves a box for nothing.
    if (record.imageWidth) d.thumbWidth = record.imageWidth;
    if (record.imageHeight) d.thumbHeight = record.imageHeight;
  } else if (!relaysBytes && record.posterKey && isPosterKey(record.posterKey)) {
    // A stored poster has no origin URL, so it has its own route; a miss 404s and the card
    // renders without it. The token is signed because the key is an unsalted hash any client
    // can compute.
    d.thumb = `/api/link-preview/poster/${mintPosterToken(record.posterKey)}`;
    if (record.imageWidth) d.thumbWidth = record.imageWidth;
    if (record.imageHeight) d.thumbHeight = record.imageHeight;
  }
  return d;
}
