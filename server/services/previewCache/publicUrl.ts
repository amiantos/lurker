// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Decides which backend can mint a public URL. A leaf module: `toDescriptor`
// calls it and ./index.ts imports the resolver, so importing the index would cycle.

import { peekCached } from '../../db/previewCache.js';
import { byteCacheKey, cacheConfig, expired } from './config.js';
import { publicUrl as s3PublicUrl } from './s3.js';
import { publicDropperUrl } from './dropper.js';

/**
 * The public URL for a cached image, or null to use the proxy. Never throws.
 *
 * Minted into the descriptor instead of redirecting, so no client can forward its
 * `Authorization` header to a third-party host.
 * The age bound is enforced here because the client fetches the CDN directly and
 * a 404 for an expired object never reaches the server.
 * `peekCached`, not `lookupCached`: this runs per image per resolve, and the
 * `last_access` touch is a WAL write on the shared connection.
 */
export function publicByteUrl(imageUrl: string): string | null {
  return publicObjectUrl(byteCacheKey(imageUrl));
}

/** For any key: a resized avatar has no origin URL of its own to hash (lurker#1190). */
export function publicObjectUrl(key: string): string | null {
  try {
    const cfg = cacheConfig();
    if (cfg.mode !== 's3' && cfg.mode !== 'dropper') return null;

    const entry = peekCached(key);
    if (!entry || entry.backend !== cfg.mode || expired(entry.createdAt)) return null;
    return cfg.mode === 's3' ? s3PublicUrl(cfg, key) : publicDropperUrl(cfg, key);
  } catch {
    return null;
  }
}
