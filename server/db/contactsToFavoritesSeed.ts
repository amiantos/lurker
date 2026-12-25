// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type Database from 'better-sqlite3';
import { normalizeCasemapping, foldTargetWith } from './casemapping.js';

// v19 migration: each contact's primary target becomes a favorited DM buffer,
// then the contacts tables are dropped. Safe to re-run after a partial failure.
// Takes `db`: it runs during db/index.ts evaluation, where importing buffers.ts would cycle.
// Folding uses the network's declared casemapping, as foldTargetFor does: a wrong fold
// mints a case-twin buffer or writes a target_folded the unique index disagrees with.
export function seedFavoritesFromContacts(db: Database.Database): number {
  const primaries = db
    .prepare(
      `SELECT c.id AS contactId, c.user_id AS userId, t.network_id AS networkId, t.nick AS nick
       FROM contacts c
       JOIN contact_targets t ON t.contact_id = c.id AND t.is_primary = 1
       ORDER BY c.user_id ASC, c.display_name COLLATE NOCASE ASC, c.id ASC,
                t.network_id ASC, t.nick COLLATE NOCASE ASC`,
    )
    .all() as Array<{ contactId: number; userId: number; networkId: number; nick: string }>;

  const casemappingStmt = db.prepare(`SELECT casemapping FROM networks WHERE id = ?`);
  const findBufferStmt = db.prepare(
    `SELECT id, state FROM buffers
     WHERE user_id = ? AND IFNULL(network_id, 0) = ? AND target_folded = ?`,
  );
  const reopenStmt = db.prepare(`UPDATE buffers SET state = 'open', closed_at = NULL WHERE id = ?`);
  const mintStmt = db.prepare(
    `INSERT INTO buffers (user_id, network_id, target, target_folded, kind, state, autojoin)
     VALUES (?, ?, ?, ?, 'dm', 'open', 0)`,
  );
  const nextPositionStmt = db.prepare(
    `SELECT COALESCE(MAX(position), -1) + 1 AS next FROM favorite_buffers WHERE user_id = ?`,
  );
  const insertFavoriteStmt = db.prepare(
    `INSERT OR IGNORE INTO favorite_buffers (user_id, buffer_id, position) VALUES (?, ?, ?)`,
  );
  // A favorite cannot also be pinned. Gaps left in pin positions are harmless.
  const dropPinStmt = db.prepare(`DELETE FROM pinned_buffers WHERE user_id = ? AND buffer_id = ?`);

  let seeded = 0;
  const seededContacts = new Set<number>();
  for (const { contactId, userId, networkId, nick } of primaries) {
    // An unvalidated archive can carry several primary rows per contact; the first wins.
    if (seededContacts.has(contactId)) continue;
    const raw = (nick || '').trim();
    // The prefix set is inlined rather than calling isChannelTarget: a migration
    // must keep classifying rows the way it did when it ran.
    if (!raw || raw.startsWith(':') || /^[#&+!]/.test(raw)) continue;
    const mappingRow = casemappingStmt.get(networkId) as { casemapping: string | null } | undefined;
    if (!mappingRow) continue;
    const folded = foldTargetWith(normalizeCasemapping(mappingRow.casemapping), raw);

    const existing = findBufferStmt.get(userId, networkId, folded) as
      | { id: number; state: string }
      | undefined;
    let bufferId: number;
    if (existing) {
      if (existing.state !== 'open') reopenStmt.run(existing.id);
      bufferId = existing.id;
    } else {
      bufferId = Number(mintStmt.run(userId, networkId, raw, folded).lastInsertRowid);
    }

    const { next } = nextPositionStmt.get(userId) as { next: number };
    seeded += Number(insertFavoriteStmt.run(userId, bufferId, next).changes);
    dropPinStmt.run(userId, bufferId);
    seededContacts.add(contactId);
  }

  db.exec(`DROP TABLE IF EXISTS contact_targets`);
  db.exec(`DROP TABLE IF EXISTS contacts`);
  return seeded;
}
