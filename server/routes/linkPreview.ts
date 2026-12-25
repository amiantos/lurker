// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Authenticated link-preview endpoints: resolve, and the media, poster and avatar byte routes.
// This process never dials an origin: the media route asks the decoder's /fetch and relays.

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { RequestThrottle } from '../middleware/rateLimit.js';
import {
  avatarCacheKey,
  byteCacheKey,
  beginStore,
  cacheEnabled,
  cacheable,
  lookup,
  store,
  trackPendingStore,
} from '../services/previewCache/index.js';
import {
  resolvePreview,
  toDescriptor,
  MAX_URLS_PER_REQUEST,
} from '../services/previews/linkPreview.js';
import { proxyableContentType, MAX_IMAGE_PROXY_BYTES } from '../services/previews/previewShared.js';
import { decoderAvatar, decoderFetch } from '../services/previews/previewClient.js';
import {
  verifyAvatarToken,
  verifyProxyToken,
  verifyPosterToken,
} from '../services/media/mediaProxyToken.js';
import { imageSignatureOf, SIGNATURE_BYTES, webpCanvasSize } from '../utils/imageSignature.js';
import { previewsEnabled } from '../utils/previews.js';
import { SlotPool } from '../utils/slotPool.js';

const router = Router();
router.use(requireAuth);

/** Per account, not per IP: an IP key would lump everyone behind one NAT together. */
const resolveThrottle = new RequestThrottle({
  windowMs: 60_000,
  maxRequests: 120,
});

/** Per-account cap on byte requests, shared by the media, poster and avatar routes. */
const mediaThrottle = new RequestThrottle({ windowMs: 60_000, maxRequests: 300 });

/**
 * Every byte response, cached or relayed, carries these: they keep third-party bytes from
 * being interpreted as anything but the allowlisted media type.
 */
function applyMediaHeaders(res: Response, contentType: string): void {
  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  // No filename: it would come from a URL someone else controls.
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  // A token always denotes the same bytes, so cache hard. `private`: the session is
  // authenticated.
  res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
}

/**
 * Byte relays in flight across the instance. Cache hits take a slot too: a hit reads the
 * whole object into RSS.
 */
const mediaPool = new SlotPool({ size: 24, maxQueued: 200, waitMs: 3_000 });

/** Ceiling on one relayed transfer: it holds a response and a pool slot throughout. */
const MAX_TRANSFER_MS = 5 * 60_000;

router.post('/resolve', async (req: Request, res: Response) => {
  if (!previewsEnabled()) {
    res.status(404).end();
    return;
  }

  // Express 5 leaves `req.body` undefined for a non-JSON request.
  const body = (req.body ?? {}) as { urls?: unknown };
  if (!Array.isArray(body.urls)) {
    res.status(400).json({ error: 'urls must be an array' });
    return;
  }

  const urls = body.urls
    .filter((u): u is string => typeof u === 'string')
    .slice(0, MAX_URLS_PER_REQUEST);

  const verdict = resolveThrottle.allow(String(req.user!.id));
  if (!verdict.ok) {
    res.set('Retry-After', String(verdict.retryAfter));
    res.status(429).json({ error: 'too many preview requests — slow down' });
    return;
  }

  // `resolvePreview` never rejects and coalesces duplicates.
  const previews = await Promise.all(urls.map(async (u) => toDescriptor(await resolvePreview(u))));
  res.json({ previews });
});

router.get('/media/:token', async (req: Request, res: Response) => {
  if (!previewsEnabled()) {
    res.status(404).end();
    return;
  }

  const verdict = mediaThrottle.allow(String(req.user!.id));
  if (!verdict.ok) {
    res.set('Retry-After', String(verdict.retryAfter));
    res.status(429).json({ error: 'too many media requests — slow down' });
    return;
  }

  // The token is the capability: minted during resolve for a URL the decoder's guard passed.
  const raw = verifyProxyToken(String(req.params.token));
  // Poster and avatar tokens sign prefixed payloads with the same key; refuse them here.
  if (!raw || !/^https?:\/\//i.test(raw)) {
    res.status(403).end();
    return;
  }
  await relayImage(req, res, raw);
});

/**
 * Relays an image through the decoder, or from the byte cache. The caller has throttled and
 * verified the token.
 */
async function relayImage(req: Request, res: Response, raw: string): Promise<void> {
  const isRange = typeof req.headers.range === 'string' && req.headers.range !== '';
  const cacheKey = byteCacheKey(raw);

  if (!(await mediaPool.acquire())) {
    // 503 so a media element retries; an <img> treats 404 as permanent.
    res.set('Retry-After', '5');
    res.status(503).end();
    return;
  }

  // Registered before the fetch is awaited: a client that aborts during it has already fired
  // `close`. `close` fires on finish and abort alike, so it owns the slot release; the
  // controller covers the window before there is a stream to destroy.
  const controller = new AbortController();
  let upstream: Awaited<ReturnType<typeof decoderFetch>> | null = null;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    clearTimeout(transferDeadline);
    controller.abort();
    upstream?.stream.destroy();
    mediaPool.release();
  };
  // Tearing the response down reaches `release` through `close`.
  const transferDeadline = setTimeout(() => {
    upstream?.stream.destroy();
    res.destroy();
  }, MAX_TRANSFER_MS);
  transferDeadline.unref();

  res.on('close', release);
  // A response already gone never emits `close` again. Checked on the response only: a
  // request whose body was consumed reads as destroyed.
  if (res.destroyed) {
    release();
    return;
  }

  // Inside the pool: a hit reads the whole object into RSS. After `release` is wired to
  // `close`: that is how a hit gives its slot back.
  if (cacheEnabled() && !isRange) {
    const hit = await lookup(cacheKey);
    if (hit) {
      sendCached(res, hit);
      return;
    }
  }

  try {
    upstream = await decoderFetch(
      raw,
      // Forwarded so a ranged request gets the bytes it asked for; the decoder validates it.
      typeof req.headers.range === 'string' ? req.headers.range : undefined,
      controller.signal,
    );
    // The client left, or the stream died, during the await.
    if (released || res.destroyed || upstream.stream.destroyed) {
      // `release()` may already have run and latched, so destroy the stream here.
      upstream.stream.destroy();
      release();
      return;
    }

    // 416 and 413 pass through; 503 stays transient and keeps Retry-After. Any other status
    // but 200 or 206 becomes 404, which an <img> treats as permanent.
    if (upstream.status === 416) {
      upstream.stream.destroy();
      if (upstream.headers['content-range']) {
        res.setHeader('Content-Range', String(upstream.headers['content-range']));
      }
      res.status(416).end();
      return;
    }
    if (upstream.status === 503) {
      upstream.stream.destroy();
      const retry = Number(upstream.headers['retry-after']);
      res.set('Retry-After', String(Number.isFinite(retry) && retry > 0 ? retry : 60));
      res.status(503).end();
      return;
    }
    if (upstream.status === 413) {
      upstream.stream.destroy();
      res.status(413).end();
      return;
    }
    // Parameters stripped and lowercased before the allowlist: SVG is refused by exact match,
    // and `image/svg+xml; charset=utf-8` would otherwise pass as `image/`. The decoder is
    // untrusted.
    const contentType = String(upstream.headers['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (
      (upstream.status !== 200 && upstream.status !== 206) ||
      !proxyableContentType(contentType)
    ) {
      upstream.stream.destroy();
      res.status(404).end();
      return;
    }

    applyMediaHeaders(res, contentType);
    // The decoder claims Accept-Ranges only when the origin demonstrated it.
    if (upstream.headers['accept-ranges']) {
      res.setHeader('Accept-Ranges', String(upstream.headers['accept-ranges']));
    }
    if (upstream.headers['content-range']) {
      res.setHeader('Content-Range', String(upstream.headers['content-range']));
    }
    // Content-Length only when exactly that many bytes will be sent; the cap below may cut
    // the body.
    const declared = Number(upstream.headers['content-length']);
    const cap = MAX_IMAGE_PROXY_BYTES;
    if (Number.isFinite(declared) && declared <= cap) {
      res.setHeader('Content-Length', String(declared));
    }
    res.status(upstream.status === 206 ? 206 : 200);

    // Streamed to the cache, never buffered. The writer reserves room up front: `declared`
    // when known, otherwise the cap.
    // The origin's Cache-Control is consulted for the store (see `originPermitsStoring`).
    const wantCache =
      cacheable(contentType, isRange, upstream.headers['cache-control'] as string | undefined) &&
      upstream.status !== 206;
    const writer = wantCache
      ? await beginStore(cacheKey, Number.isFinite(declared) ? declared : cap)
      : null;
    // A client that aborts during `beginStore` destroys the stream before its `close` handler
    // exists, so the writer would be neither aborted nor committed.
    if (writer && released) {
      void writer.abort();
      return;
    }
    // Registered after the race check so it is never left unsettled. Only a test waits on it.
    const settleDecision = writer ? trackPendingStore() : null;

    // The cap is enforced here as well as origin-side: the decoder is untrusted.
    let sent = 0;
    const stream = upstream.stream;
    stream.on('data', (chunk: Buffer) => {
      sent += chunk.length;
      if (sent > cap) {
        stream.destroy();
        res.destroy();
        return;
      }
      writer?.write(chunk);
    });
    stream.on('error', () => res.destroy());

    // Only `end` means a complete object; a truncated body must never be cached.
    let ended = false;
    stream.on('end', () => {
      ended = true;
    });

    // Decided on `close`, the one event that fires on every path.
    stream.on('close', () => {
      if (!writer) return;
      // The decoder re-frames whatever it got, so this hop's framing cannot prove the origin's.
      // The header is the decoder's attestation; absent, the bytes are uncacheable.
      const originFramed = upstream!.headers['x-lurker-origin-framed'] === '1';
      const chunked = String(upstream!.headers['transfer-encoding'] ?? '')
        .toLowerCase()
        .includes('chunked');
      const framed = originFramed && (chunked || (Number.isFinite(declared) && declared === sent));
      if (!ended || !framed || sent > cap) {
        void writer.abort().finally(() => settleDecision?.());
        return;
      }
      // Not awaited: a slow disk must not hold the response open. The writer swallows failures.
      void writer
        .commit(contentType)
        .catch(() => {})
        .finally(() => settleDecision?.());
    });
    stream.pipe(res);
  } catch {
    // `decoderFetch` rejects only for the seam itself (decoder down or restarting) or this
    // route's own abort. The seam is transient: 503, since an <img> holds a 404 for good.
    release();
    if (!res.headersSent) {
      res.set('Retry-After', '30');
      res.status(503).end();
    }
  }
}

router.get('/poster/:token', async (req: Request, res: Response) => {
  if (!previewsEnabled()) {
    res.status(404).end();
    return;
  }
  const verdict = mediaThrottle.allow(String(req.user!.id));
  if (!verdict.ok) {
    res.set('Retry-After', String(verdict.retryAfter));
    res.status(429).json({ error: 'too many media requests — slow down' });
    return;
  }

  // A signed token, not a raw key: poster and byte cache keys are unsalted hashes in one
  // index, so a bare key would let any user read whatever the instance had proxied.
  const key = verifyPosterToken(String(req.params.token));
  if (!key) {
    res.status(403).end();
    return;
  }

  // A poster has no origin URL, so there is no proxy fallback: a miss is a 404 and the card
  // renders without it.
  if (!cacheEnabled()) {
    res.status(404).end();
    return;
  }

  // Pooled: a cold `lookup` can issue an outbound bucket GET, and the throttle is per account.
  if (!(await mediaPool.acquire())) {
    res.set('Retry-After', '5');
    res.status(503).end();
    return;
  }
  try {
    const hit = await lookup(key);
    if (!hit) {
      res.status(404).end();
      return;
    }
    sendCached(res, hit);
  } finally {
    // The response is ended synchronously from a buffer, so the slot is free here.
    mediaPool.release();
  }
});

/** The decoder's avatar is a WebP of at most 512 KB; a bigger body is not to be believed. */
const MAX_AVATAR_BYTES = 1024 * 1024;
/** The decoder's square is at most 256 px a side. */
const MAX_AVATAR_SIDE = 256;

/**
 * Separate from `mediaPool`: an ask holds its slot for up to the decoder's 40 s timeout, and
 * slow avatar origins must not starve /media and /poster. Four against the decoder's two
 * keeps it busy without much of a queue there.
 */
const avatarPool = new SlotPool({ size: 4, maxQueued: 200, waitMs: 5_000 });

type AvatarOutcome =
  | { kind: 'ok'; webp: Buffer }
  | { kind: 'relay' }
  | { kind: 'busy'; retryAfterS: number }
  | { kind: 'none' };

/** One ask per avatar at a time: every attached client sees a channel's speaker at once. */
const avatarAsks = new Map<string, Promise<AvatarOutcome>>();

function askAvatar(key: string, raw: string): Promise<AvatarOutcome> {
  let ask = avatarAsks.get(key);
  if (!ask) {
    ask = askDecoderForAvatar(key, raw).finally(() => avatarAsks.delete(key));
    avatarAsks.set(key, ask);
  }
  return ask;
}

async function askDecoderForAvatar(key: string, raw: string): Promise<AvatarOutcome> {
  if (!(await avatarPool.acquire())) return { kind: 'busy', retryAfterS: 5 };
  try {
    const got = await decoderAvatar(raw);
    switch (got.status) {
      case 'ok': {
        // The decoder is untrusted: verify the magic bytes and the canvas size in the header.
        // The byte cap does not bound the canvas: a plain full-size WebP is small.
        const body = got.webp;
        const canvas = webpCanvasSize(body);
        if (
          body.length > MAX_AVATAR_BYTES ||
          imageSignatureOf(body.subarray(0, SIGNATURE_BYTES)) !== 'image/webp' ||
          !canvas ||
          canvas.width > MAX_AVATAR_SIDE ||
          canvas.height > MAX_AVATAR_SIDE
        ) {
          return { kind: 'none' };
        }
        // Not awaited: `store` never throws, and a failure stays a miss.
        if (cacheable('image/webp', false, got.cacheControl)) {
          const settle = trackPendingStore();
          void store(key, body, 'image/webp')
            .catch(() => false)
            .finally(settle);
        }
        return { kind: 'ok', webp: body };
      }
      case 'unsupported':
        // A decoder older than its /avatar endpoint: relay the origin's bytes (#1190).
        return { kind: 'relay' };
      case 'backoff':
        return { kind: 'busy', retryAfterS: got.retryAfterS };
      case 'down':
        // The seam itself is transient, as on /media.
        return { kind: 'busy', retryAfterS: 30 };
      case 'none':
        return { kind: 'none' };
    }
  } finally {
    avatarPool.release();
  }
}

function sendCached(res: Response, hit: { body: Buffer; contentType: string }): void {
  applyMediaHeaders(res, hit.contentType);
  res.setHeader('Content-Length', String(hit.body.length));
  res.status(200).end(hit.body);
}

router.get('/avatar/:token', async (req: Request, res: Response) => {
  if (!previewsEnabled()) {
    res.status(404).end();
    return;
  }
  const verdict = mediaThrottle.allow(String(req.user!.id));
  if (!verdict.ok) {
    res.set('Retry-After', String(verdict.retryAfter));
    res.status(429).json({ error: 'too many media requests — slow down' });
    return;
  }
  const raw = verifyAvatarToken(String(req.params.token));
  if (!raw) {
    res.status(403).end();
    return;
  }
  const key = avatarCacheKey(raw);

  // A hit reads the whole object into RSS, so it takes a media slot.
  if (cacheEnabled()) {
    if (!(await mediaPool.acquire())) {
      res.set('Retry-After', '5');
      res.status(503).end();
      return;
    }
    try {
      const hit = await lookup(key);
      if (hit) {
        sendCached(res, hit);
        return;
      }
    } finally {
      mediaPool.release();
    }
  }

  const outcome = await askAvatar(key, raw);
  switch (outcome.kind) {
    case 'ok':
      sendCached(res, { body: outcome.webp, contentType: 'image/webp' });
      return;
    case 'relay':
      await relayImage(req, res, raw);
      return;
    case 'busy':
      res.set('Retry-After', String(outcome.retryAfterS));
      res.status(503).end();
      return;
    case 'none':
      res.status(404).end();
      return;
  }
});

export default router;
