// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Index of the preview byte cache; the bytes live on disk or in a bucket.
// Existence is answered from this table, never the backend, so a row can outlive
// its object: readers treat that as a miss and `forget` the row.

import db from './index.js';
import { NOW_ISO } from './linkPreviews.js';

// Hoisted: `db.prepare()` re-parses the SQL on each call, and these run on the byte path.
const SELECT_ENTRY = db.prepare<[string], Row>(
  `SELECT cache_key, backend, content_type, size, created_at FROM preview_cache WHERE cache_key = ?`,
);
const TOUCH_ENTRY = db.prepare<[string]>(
  `UPDATE preview_cache SET last_access = ${NOW_ISO}
    WHERE cache_key = ? AND last_access <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')`,
);
const UPSERT_ENTRY = db.prepare<[string, string, string, number]>(
  `INSERT INTO preview_cache (cache_key, backend, content_type, size)
   VALUES (?, ?, ?, ?)
   ON CONFLICT(cache_key) DO UPDATE SET
     backend = excluded.backend,
     content_type = excluded.content_type,
     size = excluded.size,
     last_access = ${NOW_ISO}`,
);
const DELETE_ENTRY = db.prepare<[string]>(`DELETE FROM preview_cache WHERE cache_key = ?`);
const SUM_BYTES = db.prepare<[string], { total: number | null }>(
  `SELECT SUM(size) AS total FROM preview_cache WHERE backend = ?`,
);
const COLDEST = db.prepare<[string, number], Row>(
  `SELECT cache_key, backend, content_type, size, created_at FROM preview_cache
    WHERE backend = ? ORDER BY last_access ASC, created_at ASC LIMIT ?`,
);
const COUNT_ALL = db.prepare<[], { n: number }>(`SELECT COUNT(*) AS n FROM preview_cache`);
const EXPIRED = db.prepare<[string, string, number], Row>(
  `SELECT cache_key, backend, content_type, size, created_at FROM preview_cache
    WHERE backend = ? AND created_at < ? ORDER BY created_at ASC LIMIT ?`,
);
const FOREIGN = db.prepare<[string, number], Row>(
  `SELECT cache_key, backend, content_type, size, created_at FROM preview_cache
    WHERE backend <> ? LIMIT ?`,
);

export interface CacheEntry {
  key: string;
  backend: string;
  contentType: string;
  size: number;
  /** Read by the age bound in the cache's `lookup`. */
  createdAt: string;
}

interface Row {
  cache_key: string;
  backend: string;
  content_type: string;
  size: number;
  created_at: string;
}

/**
 * Marks the object read, but only when `last_access` is over an hour stale: a
 * touch per hit would be a write on the shared connection, and eviction ranks over days.
 */
export function lookupCached(key: string): CacheEntry | null {
  const row = SELECT_ENTRY.get(key);
  if (!row) return null;

  TOUCH_ENTRY.run(key);

  return {
    key: row.cache_key,
    backend: row.backend,
    contentType: row.content_type,
    size: row.size,
    createdAt: row.created_at,
  };
}

/**
 * Lookup without the `last_access` touch, for descriptor minting: that runs per
 * image per snapshot row, and a WAL write each would starve the shared connection.
 * Minting is not reading, so eviction order loses nothing.
 */
export function peekCached(key: string): CacheEntry | null {
  const row = SELECT_ENTRY.get(key);
  if (!row) return null;
  return {
    key: row.cache_key,
    backend: row.backend,
    contentType: row.content_type,
    size: row.size,
    createdAt: row.created_at,
  };
}

/** Upsert, because two readers can race the same miss. */
export function recordCached(entry: Omit<CacheEntry, 'createdAt'>): void {
  UPSERT_ENTRY.run(entry.key, entry.backend, entry.contentType, entry.size);
}

export function forget(key: string): void {
  DELETE_ENTRY.run(key);
}

export function cachedBytes(backend: string): number {
  const row = SUM_BYTES.get(backend);
  return row?.total ?? 0;
}

/**
 * Least recently read first. Returns candidates instead of deleting: the caller removes the
 * bytes first and calls `forget` only for what it removed, or a file is orphaned.
 */
export function coldestCached(backend: string, limit: number): CacheEntry[] {
  return COLDEST.all(backend, limit).map((row) => ({
    key: row.cache_key,
    backend: row.backend,
    contentType: row.content_type,
    size: row.size,
    createdAt: row.created_at,
  }));
}

/**
 * Oldest first. Candidates instead of a DELETE, as in `coldestCached`.
 * `created_at` is ISO-with-Z, which compares correctly as TEXT.
 */
export function expiredCached(backend: string, cutoffIso: string, limit: number): CacheEntry[] {
  return EXPIRED.all(backend, cutoffIso, limit).map((row) => ({
    key: row.cache_key,
    backend: row.backend,
    contentType: row.content_type,
    size: row.size,
    createdAt: row.created_at,
  }));
}

/** Rows left behind by a backend switch; nothing else revisits them. */
export function foreignCached(backend: string, limit: number): CacheEntry[] {
  return FOREIGN.all(backend, limit).map((row) => ({
    key: row.cache_key,
    backend: row.backend,
    contentType: row.content_type,
    size: row.size,
    createdAt: row.created_at,
  }));
}

/** Test seam. */
export function countCached(): number {
  const row = COUNT_ALL.get();
  return row?.n ?? 0;
}
