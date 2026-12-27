// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { RECENT_REACTIONS_KEPT } from '../../shared/reactions.js';

// The reactions a user last sent, newest first, for the picker's quick row
// (#1659). Kept on the server so every device shows the same row.

const listStmt = db.prepare(`
  SELECT value FROM recent_reactions
  WHERE user_id = ?
  ORDER BY used_at DESC
  LIMIT ?
`);

const newestStmt = db.prepare(`
  SELECT value, used_at AS usedAt FROM recent_reactions
  WHERE user_id = ?
  ORDER BY used_at DESC
  LIMIT 1
`);

const upsertStmt = db.prepare(`
  INSERT INTO recent_reactions (user_id, value, used_at) VALUES (?, ?, ?)
  ON CONFLICT (user_id, value) DO UPDATE SET used_at = excluded.used_at
`);

const trimStmt = db.prepare(`
  DELETE FROM recent_reactions
  WHERE user_id = ? AND value NOT IN (
    SELECT value FROM recent_reactions WHERE user_id = ? ORDER BY used_at DESC LIMIT ?
  )
`);

export function listRecentReactions(userId: number): string[] {
  return (listStmt.all(userId, RECENT_REACTIONS_KEPT) as { value: string }[]).map((r) => r.value);
}

const recordTx = db.transaction((userId: number, value: string): boolean => {
  const newest = newestStmt.get(userId) as { value: string; usedAt: number } | undefined;
  if (newest?.value === value) return false;
  // Past the newest row, so two reactions in one millisecond keep their order.
  upsertStmt.run(userId, value, Math.max(Date.now(), (newest?.usedAt ?? 0) + 1));
  trimStmt.run(userId, userId, RECENT_REACTIONS_KEPT);
  return true;
});

/** False when the value already led the list, so nothing changed. */
export function recordRecentReaction(userId: number, value: string): boolean {
  return recordTx.immediate(userId, value);
}
