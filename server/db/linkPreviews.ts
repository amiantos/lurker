// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import crypto from 'node:crypto';
import db from './index.js';

/** Decided from Content-Type, never from the file extension. */
export type PreviewKind = 'image' | 'video' | 'audio' | 'page' | 'video-embed';
export type PreviewStatus = 'ok' | 'unavailable';

export interface PreviewRecord {
  url: string;
  status: PreviewStatus;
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
  /** Byte-cache key of a stored poster frame; video/audio only. For those rows
   *  `imageWidth`/`imageHeight` describe the poster, and `imageUrl` names the media
   *  and is never minted into a byte URL. */
  posterKey: string | null;
  expiresAt: string;
}

export const OK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** A 403 or a timeout is often transient, so failures are retried sooner. */
export const FAIL_TTL_MS = 60 * 60 * 1000;

/**
 * Bump whenever the resolver would produce a different record for the same input,
 * including a field filled in on a row that stays `ok`. Folded into the cache key, so
 * a bump orphans every row of every kind; the expiry sweep collects them.
 */
const RESOLVER_VERSION = 5;

/**
 * Keyed on the URL as requested, never the post-redirect one: the client looks a
 * preview up by the string it sent.
 */
export function urlHash(url: string): string {
  // Canonicalised by `URL` (host case, default port, dot-segments, no fragment), not by
  // `normalizeUrl`, so the key does not depend on the SSRF address policy. Keying the raw
  // string would let a client force a fresh outbound fetch by varying the host's case.
  let key: string;
  try {
    const canonical = new URL(url);
    canonical.hash = '';
    key = canonical.toString();
  } catch {
    // Not a URL: it still gets a negative row, keyed without the fragment.
    key = url.replace(/#[\s\S]*$/, '');
  }
  return crypto.createHash('sha256').update(`v${RESOLVER_VERSION}|${key}`).digest('hex');
}

/**
 * `now` in the ISO-8601 format `expires_at` is stored in. SQLite compares TEXT
 * lexicographically, so `datetime('now')` miscompares against it, and wrapping the
 * column in `datetime()` makes `idx_link_previews_expires` unusable.
 */
export const NOW_ISO = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;

/** Exported so tests EXPLAIN the statements that run. */
export const SELECT_SQL = `
  SELECT * FROM link_previews
  WHERE url_hash = ? AND expires_at > ${NOW_ISO}
`;
export const SWEEP_SQL = `DELETE FROM link_previews WHERE expires_at <= ${NOW_ISO}`;

const selectStmt = db.prepare(SELECT_SQL);

const upsertStmt = db.prepare(`
  INSERT INTO link_previews (
    url_hash, url, status, kind, title, description, site_name, author,
    image_url, image_width, image_height, embed_url, mime, poster_key, fetched_at, expires_at
  ) VALUES (
    @urlHash, @url, @status, @kind, @title, @description, @siteName, @author,
    @imageUrl, @imageWidth, @imageHeight, @embedUrl, @mime, @posterKey, datetime('now'), @expiresAt
  )
  ON CONFLICT(url_hash) DO UPDATE SET
    status = excluded.status, kind = excluded.kind, title = excluded.title,
    description = excluded.description, site_name = excluded.site_name,
    author = excluded.author, image_url = excluded.image_url,
    image_width = excluded.image_width, image_height = excluded.image_height,
    embed_url = excluded.embed_url, mime = excluded.mime, poster_key = excluded.poster_key,
    fetched_at = datetime('now'), expires_at = excluded.expires_at
`);

const sweepStmt = db.prepare(SWEEP_SQL);

interface Row {
  url: string;
  status: string;
  kind: string;
  title: string | null;
  description: string | null;
  site_name: string | null;
  author: string | null;
  image_url: string | null;
  image_width: number | null;
  image_height: number | null;
  embed_url: string | null;
  mime: string | null;
  poster_key: string | null;
  expires_at: string;
}

function toRecord(row: Row): PreviewRecord {
  return {
    url: row.url,
    status: row.status as PreviewStatus,
    kind: row.kind as PreviewKind,
    title: row.title,
    description: row.description,
    siteName: row.site_name,
    author: row.author,
    imageUrl: row.image_url,
    imageWidth: row.image_width,
    imageHeight: row.image_height,
    embedUrl: row.embed_url,
    mime: row.mime,
    posterKey: row.poster_key,
    expiresAt: row.expires_at,
  };
}

/** Null on miss or expiry. */
export function getCachedPreview(url: string): PreviewRecord | null {
  const row = selectStmt.get(urlHash(url)) as Row | undefined;
  return row ? toRecord(row) : null;
}

export function putPreview(record: PreviewRecord): void {
  upsertStmt.run({ ...record, urlHash: urlHash(record.url) });
}

export function sweepExpiredPreviews(): number {
  return sweepStmt.run().changes;
}
