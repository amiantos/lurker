// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Files an account keeps from DCC (#1133): completed receives and uploads to
// send (#1086). Nothing expires; the receiving transfer row stays as history.

import db from './index.js';
import type { DccCrcStatus } from './dccTransfers.js';

export type DccFileOrigin = 'received' | 'uploaded';

export interface DccFileRow {
  id: number;
  user_id: number;
  path: string;
  name: string;
  size: number;
  origin: DccFileOrigin;
  created_at: string;
  peer_nick: string | null;
  network_id: number | null;
  crc_status: DccCrcStatus | null;
}

/** A file as clients see it: never its path. */
export interface DccFile {
  id: number;
  name: string;
  size: number;
  origin: DccFileOrigin;
  created_at: string;
  /** Null for an upload, or once the receiving transfer is cleared from the list. */
  transfer_id: number | null;
  peer_nick: string | null;
  /** Null for an upload, or once the network was deleted. */
  network_id: number | null;
  /** Result of the CRC32-in-name check (#1082); null for an upload, or a file
   *  kept before the check was recorded. */
  crc_status: DccCrcStatus | null;
}

const VIEW = `
  SELECT f.id, f.name, f.size, f.origin, f.created_at,
         t.id AS transfer_id, f.peer_nick, f.network_id, f.crc_status
  FROM dcc_files f
  LEFT JOIN dcc_transfers t ON t.file_id = f.id AND t.direction = 'recv'
`;

/** Returns null when the user has no such transfer. */
export function keepReceivedDccFile(
  userId: number,
  transferId: number,
  f: { path: string; name: string; size: number },
): DccFile | null {
  const keep = db.transaction((): number | null => {
    const inserted = db
      .prepare(
        `INSERT INTO dcc_files (user_id, path, name, size, origin, peer_nick, network_id, crc_status)
         SELECT ?, ?, ?, ?, 'received', peer_nick, network_id, crc_status
         FROM dcc_transfers WHERE id = ? AND user_id = ?`,
      )
      .run(userId, f.path, f.name, f.size, transferId, userId);
    // With no row selected, lastInsertRowid is some earlier insert's.
    if (inserted.changes !== 1) return null;
    const id = Number(inserted.lastInsertRowid);
    db.prepare('UPDATE dcc_transfers SET file_id = ? WHERE id = ? AND user_id = ?').run(
      id,
      transferId,
      userId,
    );
    return id;
  });
  const id = keep();
  return id == null ? null : getDccFile(userId, id)!;
}

export function keepUploadedDccFile(
  userId: number,
  f: { path: string; name: string; size: number },
): DccFile {
  const inserted = db
    .prepare(
      `INSERT INTO dcc_files (user_id, path, name, size, origin) VALUES (?, ?, ?, ?, 'uploaded')`,
    )
    .run(userId, f.path, f.name, f.size);
  return getDccFile(userId, Number(inserted.lastInsertRowid))!;
}

export function listDccFiles(userId: number): DccFile[] {
  return db.prepare(`${VIEW} WHERE f.user_id = ? ORDER BY f.id DESC`).all(userId) as DccFile[];
}

export function getDccFile(userId: number, id: number): DccFile | undefined {
  return db.prepare(`${VIEW} WHERE f.user_id = ? AND f.id = ?`).get(userId, Number(id)) as
    | DccFile
    | undefined;
}

export function getDccFileRow(userId: number, id: number): DccFileRow | undefined {
  return db
    .prepare('SELECT * FROM dcc_files WHERE user_id = ? AND id = ?')
    .get(userId, Number(id)) as DccFileRow | undefined;
}

/**
 * Forgets a file the caller has already removed from disk. Returns the ids of
 * the transfers that pointed at it, for the caller to publish.
 */
export function forgetDccFile(userId: number, id: number): number[] {
  const forget = db.transaction(() => {
    const rows = db
      .prepare('SELECT id FROM dcc_transfers WHERE user_id = ? AND file_id = ?')
      .all(userId, Number(id)) as { id: number }[];
    db.prepare(
      `UPDATE dcc_transfers
         SET file_id = NULL, destination_path = NULL, file_deleted_at = datetime('now'),
             updated_at = datetime('now')
       WHERE user_id = ? AND file_id = ?`,
    ).run(userId, Number(id));
    db.prepare('DELETE FROM dcc_files WHERE user_id = ? AND id = ?').run(userId, Number(id));
    return rows.map((r) => r.id);
  });
  return forget();
}

export function dccFileAt(userId: number, path: string): boolean {
  return !!db
    .prepare('SELECT 1 FROM dcc_files WHERE user_id = ? AND path = ? LIMIT 1')
    .get(userId, path);
}

/** Kept files plus partials of unfinished transfers (#1152). Read before the account's rows are deleted.
 *  Accounts can share a folder: a kept file another account also keeps, or a partial another
 *  names at all, is left out. Compared case-insensitively, as a case-insensitive disk sees them. */
export function dccPathsOwnedBy(userId: number): string[] {
  const rows = db
    .prepare(
      `SELECT path AS p FROM dcc_files f
       WHERE user_id = ?
         AND NOT EXISTS (SELECT 1 FROM dcc_files o
                         WHERE o.user_id != f.user_id AND o.path = f.path COLLATE NOCASE)
       UNION
       SELECT destination_path FROM dcc_transfers t
       WHERE user_id = ? AND destination_path IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM dcc_files o
                         WHERE o.user_id != t.user_id
                           AND o.path = t.destination_path COLLATE NOCASE)
         AND NOT EXISTS (SELECT 1 FROM dcc_transfers o
                         WHERE o.user_id != t.user_id
                           AND o.destination_path = t.destination_path COLLATE NOCASE)`,
    )
    .all(userId, userId) as { p: string }[];
  return rows.map((r) => r.p);
}
