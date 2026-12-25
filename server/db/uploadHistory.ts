// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import {
  UPLOAD_KINDS,
  extraMimesForKind,
  isUploadKind,
  type UploadKind,
} from '../../shared/uploadKinds.js';
import db from './index.js';

export interface UploadHistoryRow {
  id: number;
  user_id: number;
  provider: string;
  url: string;
  filename: string | null;
  mime: string;
  byte_size: number;
  width: number | null;
  height: number | null;
  thumbnail: Buffer | null;
  thumbnail_url: string | null;
  created_at: string;
  favorited_at: string | null;
}

/**
 * List row: no thumbnail blob. thumbnail_url is a remote CDN thumbnail (node
 * edition), preferred over the local BLOB route.
 */
export interface UploadListRow {
  id: number;
  provider: string;
  url: string;
  filename: string | null;
  mime: string;
  byte_size: number;
  width: number | null;
  height: number | null;
  created_at: string;
  has_thumbnail: number;
  thumbnail_url: string | null;
  // 1 once the control plane has moderated the upload away; the row stays as a
  // tombstone.
  removed: number;
  // The API derives `can_delete` from these; the ref never reaches the client.
  uploader_config_id: number | null;
  has_ref: number;
  // Reaches the client only as a `favorite` boolean.
  favorited_at: string | null;
  // 1 while the decoder's last answer about the poster still stands (#778).
  // Server-side only.
  poster_tried: number;
}

export interface InsertUploadFields {
  provider: string;
  url: string;
  filename?: string | null;
  mime: string;
  byte_size: number;
  width?: number | null;
  height?: number | null;
  // At most one of thumbnail (inline BLOB, self-host) and thumbnail_url (remote
  // CDN object) is set.
  thumbnail: Buffer | null;
  thumbnail_url?: string | null;
  // ref is the driver's opaque delete handle.
  uploader_config_id?: number | null;
  ref?: string | null;
}

const insertStmt = db.prepare(`
  INSERT INTO upload_history
    (user_id, provider, url, filename, mime, byte_size, width, height, thumbnail,
     thumbnail_url, uploader_config_id, ref)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

export function insertUpload(userId: number, row: InsertUploadFields): number {
  const info = insertStmt.run(
    userId,
    row.provider,
    row.url,
    row.filename ?? null,
    row.mime,
    row.byte_size,
    row.width ?? null,
    row.height ?? null,
    row.thumbnail,
    row.thumbnail_url ?? null,
    row.uploader_config_id ?? null,
    row.ref ?? null,
  );
  return Number(info.lastInsertRowid);
}

export { UPLOAD_KINDS, isUploadKind, type UploadKind };

/** Escapes LIKE wildcards so `%` and `_` in a search term match literally. */
function likeTerm(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export function listUploads(
  userId: number,
  {
    before = null,
    limit = 50,
    q = null,
    kind = null,
    favorites = false,
  }: {
    before?: number | null;
    limit?: number;
    q?: string | null;
    kind?: UploadKind | null;
    favorites?: boolean;
  } = {},
): UploadListRow[] {
  // The cap also bounds the favourites view, which is fetched whole, not paged.
  const lim = Math.max(1, Math.min(200, Number(limit) || 50));

  const where = ['user_id = ?'];
  const params: (string | number)[] = [userId];

  if (favorites) {
    // A moderated-away upload has no bytes, so favourites must not offer its URL.
    where.push('favorited_at IS NOT NULL AND removed = 0');
  }
  // An id cursor pages the wrong rows under the favorited_at ordering, so
  // favourites come back in one page.
  if (before && !favorites) {
    where.push('id < ?');
    params.push(Number(before));
  }
  if (q) {
    where.push("filename LIKE ? ESCAPE '\\'");
    params.push(likeTerm(q));
  }
  if (kind) {
    // Extras are mimes the kind covers outside its prefix, e.g. application/json
    // under text (#788). No ESCAPE needed: `kind` is validated against UPLOAD_KINDS.
    const extras = extraMimesForKind(kind);
    const clauses = ['mime LIKE ?', ...extras.map(() => 'mime = ?')];
    where.push(`(${clauses.join(' OR ')})`);
    params.push(`${kind}/%`, ...extras);
  }

  // Favourites sort by when they were starred; `id DESC` makes the order total.
  const orderBy = favorites ? 'favorited_at DESC, id DESC' : 'id DESC';

  // `has_thumbnail` keeps the blob out of the list response.
  return db
    .prepare(
      `
    SELECT id, provider, url, filename, mime, byte_size, width, height, created_at,
           thumbnail_url, removed, uploader_config_id, favorited_at,
           (thumbnail IS NOT NULL) AS has_thumbnail, (ref IS NOT NULL) AS has_ref,
           (poster_tried_at IS NOT NULL AND poster_tried_at >
              strftime('%Y-%m-%dT%H:%M:%fZ','now','-${POSTER_RETRY_DAYS} days')) AS poster_tried
    FROM upload_history
    WHERE ${where.join(' AND ')}
    ORDER BY ${orderBy}
    LIMIT ?
  `,
    )
    .all(...params, lim) as UploadListRow[];
}

// SQLite counts a matched row as changed even when the value is unchanged, so
// re-unstarring returns true. Not gated on `removed`: a moderated upload starred
// before the takedown must stay un-starrable.
const favoriteStmt = db.prepare(
  `UPDATE upload_history SET favorited_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE user_id = ? AND id = ?`,
);
const unfavoriteStmt = db.prepare(
  'UPDATE upload_history SET favorited_at = NULL WHERE user_id = ? AND id = ?',
);

export function setUploadFavorite(userId: number, id: number, favorite: boolean): boolean {
  const stmt = favorite ? favoriteStmt : unfavoriteStmt;
  return stmt.run(userId, Number(id)).changes > 0;
}

export function getThumbnail(userId: number, id: number): { thumbnail: Buffer | null } | undefined {
  return db
    .prepare(
      `
    SELECT thumbnail FROM upload_history
    WHERE user_id = ? AND id = ?
  `,
    )
    .get(userId, Number(id)) as { thumbnail: Buffer | null } | undefined;
}

/** What a delete needs to unlink the bytes on drivers that own their storage
 *  (local, s3). */
export interface UploadReapRow {
  uploader_config_id: number | null;
  ref: string | null;
  provider: string;
  removed: number;
}

export function getUploadForReap(userId: number, id: number): UploadReapRow | undefined {
  return db
    .prepare(
      'SELECT uploader_config_id, ref, provider, removed FROM upload_history WHERE user_id = ? AND id = ?',
    )
    .get(userId, Number(id)) as UploadReapRow | undefined;
}

// A tombstone is the owner's record of why the upload went, and outlives their
// own delete.
export function deleteUploadUnlessRemoved(userId: number, id: number): boolean {
  return (
    db
      .prepare('DELETE FROM upload_history WHERE user_id = ? AND id = ? AND removed = 0')
      .run(userId, Number(id)).changes > 0
  );
}

export function deleteUpload(userId: number, id: number): boolean {
  const info = db
    .prepare(
      `
    DELETE FROM upload_history WHERE user_id = ? AND id = ?
  `,
    )
    .run(userId, Number(id));
  return info.changes > 0;
}

const REPORT_COLS = 'id, user_id, url, thumbnail_url, mime, byte_size, width, height';

export interface UnsyncedUploadRow {
  id: number;
  user_id: number;
  url: string;
  thumbnail_url: string | null;
  mime: string;
  byte_size: number;
  width: number | null;
  height: number | null;
}

// Node-edition rows the control plane's moderation index has not acknowledged,
// oldest first. The periodic flush drains them after a control-plane outage.
export function listUnsyncedUploads(limit = 50): UnsyncedUploadRow[] {
  const lim = Math.max(1, Math.min(500, Number(limit) || 50));
  return db
    .prepare(
      `SELECT ${REPORT_COLS}
       FROM upload_history
       WHERE synced_to_cp = 0
       ORDER BY id ASC
       LIMIT ?`,
    )
    .all(lim) as UnsyncedUploadRow[];
}

// A hosted delete reports a row the control plane has not indexed, then asks
// again.
export function getUploadForReport(userId: number, id: number): UnsyncedUploadRow | undefined {
  return db
    .prepare(`SELECT ${REPORT_COLS} FROM upload_history WHERE user_id = ? AND id = ?`)
    .get(userId, Number(id)) as UnsyncedUploadRow | undefined;
}

// Dropping an unacknowledged row would take the only copy of its moderation
// report with it, so the caller reports it first (#1289).
export function getUnsyncedUploadForReport(
  userId: number,
  id: number,
): UnsyncedUploadRow | undefined {
  return db
    .prepare(
      `SELECT ${REPORT_COLS} FROM upload_history WHERE user_id = ? AND id = ? AND synced_to_cp = 0`,
    )
    .get(userId, Number(id)) as UnsyncedUploadRow | undefined;
}

/**
 * How long "no poster" stands before a list asks again: the decoder cannot tell
 * a file with no frame from one it failed to reach or decode that day.
 */
export const POSTER_RETRY_DAYS = 7;

export function markPosterTried(id: number): void {
  db.prepare(
    `UPDATE upload_history SET poster_tried_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
  ).run(Number(id));
}

export function uploadAwaitsThumbnail(id: number): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM upload_history
       WHERE id = ? AND removed = 0 AND thumbnail IS NULL AND thumbnail_url IS NULL`,
    )
    .get(Number(id));
}

/**
 * Sets a poster made after the upload (#778): the inline BLOB or the remote URL,
 * never both. A remote thumbnail marks the row unsynced so the reporter sends it
 * to the control plane again.
 */
export function setUploadThumbnail(
  id: number,
  thumbnail: Buffer | null,
  thumbnailUrl: string | null,
): boolean {
  return (
    db
      .prepare(
        `UPDATE upload_history
         SET thumbnail = ?, thumbnail_url = ?,
             poster_tried_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
             synced_to_cp = CASE WHEN ? IS NULL THEN synced_to_cp ELSE 0 END
         WHERE id = ? AND removed = 0 AND thumbnail IS NULL AND thumbnail_url IS NULL`,
      )
      .run(thumbnail, thumbnailUrl, thumbnailUrl, Number(id)).changes > 0
  );
}

// Syncs only a row still holding the thumbnail the acknowledged report named:
// one that gained a thumbnail while the report was in flight stays unsynced.
export function markUploadSynced(id: number, reportedThumbUrl: string | null): void {
  db.prepare('UPDATE upload_history SET synced_to_cp = 1 WHERE id = ? AND thumbnail_url IS ?').run(
    Number(id),
    reportedThumbUrl,
  );
}

// Moderation takedown from the control plane, by the id the cell reported as
// cell_upload_id. Not user-scoped: a privileged node-API action, never a tenant
// request.
export function markUploadRemovedById(id: number): boolean {
  const info = db
    .prepare('UPDATE upload_history SET removed = 1, thumbnail = NULL WHERE id = ?')
    .run(Number(id));
  return info.changes > 0;
}
