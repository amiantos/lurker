// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Signed capabilities for the byte proxy.
//
// The proxy endpoint fetches a URL and streams it back, which is a description
// of an open proxy unless something constrains which URLs it will accept. That
// something is this: the server mints a token during resolve, after the URL has
// already passed the SSRF guard, and the proxy will serve nothing else. A client
// can only ever REPLAY a decision the server already made — it has no way to
// author one, because it doesn't have the key.
//
// This is defence in depth, not the only defence. The proxy is also
// authenticated, and it re-runs the full guard at connect time, because the DNS
// answer that was safe at resolve time may not be safe now. The token's job is
// narrower: it stops the endpoint from being a general-purpose fetcher for
// anyone who already has a session.
//
// The key is DERIVED from the session secret rather than being it. They have
// different lifetimes and different blast radii — rotating the session secret
// should invalidate sessions, and it will also invalidate outstanding proxy
// tokens, but the reverse coupling (a proxy token being usable as session
// material) must not exist. HKDF with a distinct label is what keeps that true.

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
 * Recover the URL from a token, or null if the signature doesn't check out.
 *
 * `timingSafeEqual` throws on a length mismatch, so the lengths are compared
 * first — and a wrong-length signature is rejected without leaking anything,
 * since the length of an HMAC-SHA256 is not a secret.
 *
 * ⚠ Compared as BYTES, not as string length. `String.length` counts UTF-16 code
 * units while `timingSafeEqual` compares byte lengths, so a 43-character
 * signature containing any multibyte character — `é` plus 42 ASCII — passed the
 * guard and then threw `RangeError: Input buffers must have the same byte
 * length` out of a function documented to return null. Express percent-decodes
 * the path parameter, so that is reachable from any authenticated GET: a 500
 * and a logged stack where a 403 belongs.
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
 * A poster frame has NO origin URL — its bytes were decoded by this instance and live only in
 * the byte cache under `posterCacheKey`. So a poster capability signs the KEY itself, prefixed
 * so it can never be confused with a URL-bearing media token.
 *
 * ⚠⚠ The signature is the whole security of the poster route. `posterCacheKey` and
 * `byteCacheKey` are UNSALTED sha256 that share one cache index, so without this any
 * authenticated user could compute `byteCacheKey(anyUrl)` and read whatever the instance had
 * proxied — the exact cross-user oracle the media route's HMAC exists to prevent. The poster
 * route must serve nothing whose key we did not sign.
 */
const POSTER_TOKEN_PREFIX = 'poster:';

export function mintPosterToken(key: string): string {
  return mintProxyToken(`${POSTER_TOKEN_PREFIX}${key}`);
}

/** Recover a poster cache key from a token, or null if unsigned, mis-prefixed, or mis-shaped. */
export function verifyPosterToken(token: string): string | null {
  const payload = verifyProxyToken(token);
  if (payload === null || !payload.startsWith(POSTER_TOKEN_PREFIX)) return null;
  const key = payload.slice(POSTER_TOKEN_PREFIX.length);
  return isPosterKey(key) ? key : null;
}

/**
 * An avatar capability (lurker#1190) signs `avatar:<origin url>`: the avatar route asks the
 * decoder for that URL resized, and serves nothing it was not minted for. Prefixed so a media
 * token (a bare URL) is refused here, and the media route refuses any payload that isn't an
 * http(s) URL, so this one is refused there.
 */
const AVATAR_TOKEN_PREFIX = 'avatar:';

export function mintAvatarToken(url: string): string {
  return mintProxyToken(`${AVATAR_TOKEN_PREFIX}${url}`);
}

/** Recover an avatar's origin URL from a token, or null if unsigned or mis-prefixed. */
export function verifyAvatarToken(token: string): string | null {
  const payload = verifyProxyToken(token);
  if (payload === null || !payload.startsWith(AVATAR_TOKEN_PREFIX)) return null;
  return payload.slice(AVATAR_TOKEN_PREFIX.length) || null;
}
