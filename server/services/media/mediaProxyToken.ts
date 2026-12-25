// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Signed capabilities for the byte proxy. A token is minted at resolve time, after the URL
// passed the SSRF guard, so the proxy is not an open fetcher for anyone with a session.
// The proxy still re-runs the guard at connect time: the DNS answer may have changed since.
// The key is HKDF-derived from the session secret so a token is never session material.

import crypto from 'node:crypto';
import { resolveSessionSecret } from '../../utils/sessionSecret.js';
import { isPosterKey } from '../previewCache/config.js';

const INFO = Buffer.from('lurker-media-proxy-v1');

let cachedKey: Buffer | null = null;

function key(): Buffer {
  if (!cachedKey) {
    const { secret } = resolveSessionSecret();
    cachedKey = Buffer.from(
      crypto.hkdfSync('sha256', Buffer.from(secret), Buffer.alloc(0), INFO, 32),
    );
  }
  return cachedKey;
}

/** Test-only: drop the cached key so a suite can swap the session secret. */
export function resetProxyKeyCache(): void {
  cachedKey = null;
}

function sign(payload: string): string {
  return crypto.createHmac('sha256', key()).update(payload).digest('base64url');
}

/** Mint a proxy token for a URL the caller has already vetted. */
export function mintProxyToken(url: string): string {
  const payload = Buffer.from(url, 'utf8').toString('base64url');
  return `${payload}.${sign(payload)}`;
}

/**
 * Returns the URL, or null if the signature doesn't check out.
 *
 * Lengths are compared as bytes, not string length: `timingSafeEqual` throws on a
 * byte-length mismatch, and a signature with a multibyte character passes a string check.
 */
export function verifyProxyToken(token: string): string | null {
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);

  const provided = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(payload));
  if (provided.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(provided, expected)) return null;

  try {
    return Buffer.from(payload, 'base64url').toString('utf8');
  } catch {
    return null;
  }
}

/**
 * A poster frame has no origin URL, so its token signs the cache key, prefixed apart from a
 * media token. `posterCacheKey` and `byteCacheKey` are unsalted sha256 in one cache index:
 * unsigned, any user could compute `byteCacheKey(url)` and read another user's proxied bytes.
 */
const POSTER_TOKEN_PREFIX = 'poster:';

export function mintPosterToken(key: string): string {
  return mintProxyToken(`${POSTER_TOKEN_PREFIX}${key}`);
}

/** Null if unsigned, mis-prefixed, or mis-shaped. */
export function verifyPosterToken(token: string): string | null {
  const payload = verifyProxyToken(token);
  if (payload === null || !payload.startsWith(POSTER_TOKEN_PREFIX)) return null;
  const key = payload.slice(POSTER_TOKEN_PREFIX.length);
  return isPosterKey(key) ? key : null;
}

/**
 * Signs `avatar:<origin url>` (lurker#1190). The prefix makes the avatar route refuse a media
 * token; the media route takes only http(s) URLs, so it refuses this one.
 */
const AVATAR_TOKEN_PREFIX = 'avatar:';

export function mintAvatarToken(url: string): string {
  return mintProxyToken(`${AVATAR_TOKEN_PREFIX}${url}`);
}

/** Null if unsigned or mis-prefixed. */
export function verifyAvatarToken(token: string): string | null {
  const payload = verifyProxyToken(token);
  if (payload === null || !payload.startsWith(AVATAR_TOKEN_PREFIX)) return null;
  return payload.slice(AVATAR_TOKEN_PREFIX.length) || null;
}
