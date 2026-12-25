// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client for the lurker-previews decoder (lurker-dev/LINK_PREVIEWS_ISOLATION.md).
// There is no in-cell fallback: a second resolution path lets the SSRF guard drift.
// Requests skip `safeRequest` because the decoder lives at a private address, which
// that guard refuses. Decoder responses are untrusted data; callers re-vet them.
// 502 (dead, cached for the failure TTL) and 503 (back off, no row) must stay distinct.

import http from 'node:http';
import https from 'node:https';
import type { PreviewKind } from '../../db/linkPreviews.js';

/** Outlasts the decoder's own 30 s /resolve bound. */
const RESOLVE_TIMEOUT_MS = 32_000;
const MAX_RESOLVE_BODY = 2 * 1024 * 1024;
/** Connect-and-headers budget only; the media route paces the body. */
const FETCH_HEADERS_TIMEOUT_MS = 25_000;

/** Keep-alive is safe on this private hop: no DNS guard for a pooled socket to skip. */
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const tlsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

/** Read per call so tests can change the env. */
function baseUrl(): URL | null {
  const raw = process.env.LURKER_PREVIEWS_URL?.trim();
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export interface DecoderMeta {
  kind: PreviewKind;
  title: string | null;
  description: string | null;
  siteName: string | null;
  author: string | null;
  imageUrl: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  embedUrl: string | null;
  mime: string | null;
}

export interface DecoderPoster {
  jpeg: Buffer;
  width: number | null;
  height: number | null;
}

export type DecoderResolve =
  | { status: 'ok'; meta: DecoderMeta; poster: DecoderPoster | null }
  | { status: 'none' }
  | { status: 'refused'; reason: string }
  | { status: 'dead' }
  | { status: 'backoff'; retryAfterS: number }
  /** The decoder is unreachable or answering nonsense: transient, says nothing about the URL. */
  | { status: 'down' };

const KINDS: ReadonlySet<string> = new Set(['page', 'image', 'video', 'audio', 'video-embed']);

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function readMeta(body: unknown): { meta: DecoderMeta; poster: DecoderPoster | null } | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.kind !== 'string' || !KINDS.has(b.kind)) return null;
  const meta: DecoderMeta = {
    kind: b.kind as PreviewKind,
    title: str(b.title),
    description: str(b.description),
    siteName: str(b.siteName),
    author: str(b.author),
    imageUrl: str(b.imageUrl),
    imageWidth: num(b.imageWidth),
    imageHeight: num(b.imageHeight),
    embedUrl: str(b.embedUrl),
    mime: str(b.mime),
  };
  let poster: DecoderPoster | null = null;
  if (typeof b.poster === 'object' && b.poster !== null) {
    const p = b.poster as Record<string, unknown>;
    const b64 = str(p.jpegBase64);
    if (b64) {
      const jpeg = Buffer.from(b64, 'base64');
      if (jpeg.length > 0) poster = { jpeg, width: num(p.width), height: num(p.height) };
    }
  }
  return { meta, poster };
}

function post(
  base: URL,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const mod = base.protocol === 'https:' ? https : http;
    const req = mod.request(
      new URL(path, base),
      {
        method: 'POST',
        agent: base.protocol === 'https:' ? tlsAgent : agent,
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_RESOLVE_BODY) {
            res.destroy();
            reject(new Error('decoder response too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', reject);
      },
    );
    const deadline = setTimeout(() => req.destroy(new Error('decoder deadline')), timeoutMs);
    deadline.unref();
    req.on('close', () => clearTimeout(deadline));
    req.on('error', reject);
    req.end(payload);
  });
}

/**
 * Only errors with a syscall `code` (such as ENOTFOUND, ECONNREFUSED, ETIMEDOUT) mean the decoder is
 * unreachable; local deadline and abort errors carry none, and a 502/503 is the decoder answering.
 */
let lastUnreachableWarnMs = 0;
const UNREACHABLE_WARN_INTERVAL_MS = 60_000;
function noteDecoderUnreachable(err: unknown): void {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (typeof code !== 'string') return;
  const now = Date.now();
  if (now - lastUnreachableWarnMs < UNREACHABLE_WARN_INTERVAL_MS) return;
  lastUnreachableWarnMs = now;
  console.warn(
    `[lurker] link-preview decoder unreachable at ${process.env.LURKER_PREVIEWS_URL} (${code}) — ` +
      'previews will stay blank until the cell can reach it. The lurker and lurker-previews ' +
      'containers must share a Docker network.',
  );
}

/** Clears the throttle so the next outage warns immediately. */
function noteDecoderReached(): void {
  lastUnreachableWarnMs = 0;
}

/** Never throws: every local failure is `down`. */
export async function decoderResolve(url: string, wantPoster: boolean): Promise<DecoderResolve> {
  const base = baseUrl();
  if (!base) return { status: 'down' };
  try {
    const res = await post(base, '/resolve', { url, wantPoster }, RESOLVE_TIMEOUT_MS);
    noteDecoderReached();
    switch (res.status) {
      case 200: {
        let parsed: unknown;
        try {
          parsed = JSON.parse(res.body.toString('utf8'));
        } catch {
          return { status: 'down' };
        }
        const read = readMeta(parsed);
        // An unrecognised 200 shape is version skew mid-deploy: transient.
        if (!read) return { status: 'down' };
        return { status: 'ok', meta: read.meta, poster: read.poster };
      }
      case 204:
        return { status: 'none' };
      case 403: {
        let reason = 'refused';
        try {
          const parsed = JSON.parse(res.body.toString('utf8')) as { reason?: unknown };
          if (typeof parsed.reason === 'string' && parsed.reason) reason = parsed.reason;
        } catch {
          // The reason is only used for logging.
        }
        return { status: 'refused', reason };
      }
      case 502:
        return { status: 'dead' };
      case 503: {
        const retry = Number(res.headers['retry-after']);
        return {
          status: 'backoff',
          retryAfterS: Number.isFinite(retry) && retry > 0 ? retry : 30,
        };
      }
      default:
        return { status: 'down' };
    }
  } catch (err) {
    noteDecoderUnreachable(err);
    return { status: 'down' };
  }
}

/** Outlasts the decoder's 30 s avatar bound plus up to 5 s queued for a slot. */
const AVATAR_TIMEOUT_MS = 40_000;

export type DecoderAvatar =
  /** `cacheControl` is the origin's. */
  | { status: 'ok'; webp: Buffer; cacheControl?: string }
  /** The decoder predates /avatar (lurker#1190); the caller relays the origin instead. */
  | { status: 'unsupported' }
  | { status: 'backoff'; retryAfterS: number }
  /** Refused, dead, not an image, or over a bound. */
  | { status: 'none' }
  | { status: 'down' };

/**
 * Returns the image at `url` as a square WebP of at most 256 px. Never throws.
 * The bytes are untrusted; the caller checks them.
 */
export async function decoderAvatar(url: string): Promise<DecoderAvatar> {
  const base = baseUrl();
  if (!base) return { status: 'down' };
  try {
    const res = await post(base, '/avatar', { url }, AVATAR_TIMEOUT_MS);
    noteDecoderReached();
    switch (res.status) {
      case 200: {
        const cc = res.headers['cache-control'];
        return { status: 'ok', webp: res.body, ...(cc ? { cacheControl: String(cc) } : {}) };
      }
      // /avatar never answers 404 itself, so a 404 means the endpoint is missing.
      case 404:
        return { status: 'unsupported' };
      case 503: {
        const retry = Number(res.headers['retry-after']);
        return { status: 'backoff', retryAfterS: Number.isFinite(retry) && retry > 0 ? retry : 30 };
      }
      // 403/413/415/502 and anything else are verdicts about the image, not transient.
      default:
        return { status: 'none' };
    }
  } catch (err) {
    noteDecoderUnreachable(err);
    return { status: 'down' };
  }
}

export interface DecoderFetchResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage;
}

/**
 * Rejects when the hop is dead (no decoder, connect refused, no headers); the route maps
 * that to a transient 503. The caller owns the returned stream and must destroy it.
 */
export function decoderFetch(
  url: string,
  range: string | undefined,
  signal: AbortSignal,
): Promise<DecoderFetchResponse> {
  return new Promise((resolve, reject) => {
    const base = baseUrl();
    if (!base) return reject(new Error('LURKER_PREVIEWS_URL is not configured'));
    if (signal.aborted) return reject(new Error('caller abandoned the request'));
    const payload = JSON.stringify({ url, ...(range ? { range } : {}) });
    const mod = base.protocol === 'https:' ? https : http;
    let settled = false;
    const req = mod.request(
      new URL('/fetch', base),
      {
        method: 'POST',
        agent: base.protocol === 'https:' ? tlsAgent : agent,
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
        },
      },
      (res) => {
        settled = true;
        clearTimeout(deadline);
        noteDecoderReached();
        resolve({ status: res.statusCode || 0, headers: res.headers, stream: res });
      },
    );
    const deadline = setTimeout(
      () => req.destroy(new Error('decoder headers deadline')),
      FETCH_HEADERS_TIMEOUT_MS,
    );
    deadline.unref();
    const onAbort = (): void => {
      req.destroy(new Error('caller abandoned the request'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => {
      clearTimeout(deadline);
      signal.removeEventListener('abort', onAbort);
    });
    req.on('error', (err) => {
      if (settled) return;
      noteDecoderUnreachable(err);
      reject(err);
    });
    req.end(payload);
  });
}
