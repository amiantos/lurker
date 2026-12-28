// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { TOP_REACTIONS_SENT } from '../../shared/reactions.js';

// How often a user has sent each reaction, for the picker's quick row
// (#1659). Kept on the server so every device shows the same row.

// Most used first; the later-used of two equals leads.
const topStmt = db.prepare(`
  SELECT value FROM reaction_use
  WHERE user_id = ?
  ORDER BY uses DESC, used_at DESC, value ASC
  LIMIT ?
`);

const newestStmt = db.prepare(`
  SELECT MAX(used_at) AS usedAt FROM reaction_use WHERE user_id = ?
`);

const addStmt = db.prepare(`
  INSERT INTO reaction_use (user_id, value, uses, used_at) VALUES (?, ?, 1, ?)
  ON CONFLICT (user_id, value) DO UPDATE SET uses = uses + 1, used_at = excluded.used_at
`);

const takeStmt = db.prepare(`
  UPDATE reaction_use SET uses = uses - 1 WHERE user_id = ? AND value = ?
`);

const dropSpentStmt = db.prepare(`
  DELETE FROM reaction_use WHERE user_id = ? AND value = ? AND uses <= 0
`);

export function listTopReactions(userId: number): string[] {
  return (topStmt.all(userId, TOP_REACTIONS_SENT) as { value: string }[]).map((r) => r.value);
}

const countTx = db.transaction((userId: number, value: string, remove: boolean): boolean => {
  const before = listTopReactions(userId);
  if (remove) {
    takeStmt.run(userId, value);
    dropSpentStmt.run(userId, value);
  } else {
    const newest = (newestStmt.get(userId) as { usedAt: number | null }).usedAt ?? 0;
    // Past the newest row, so two reactions in one millisecond keep their order.
    addStmt.run(userId, value, Math.max(Date.now(), newest + 1));
  }
  const after = listTopReactions(userId);
  return after.length !== before.length || after.some((v, i) => v !== before[i]);
});

/** Counts a reaction of the user's that the network applied, or uncounts one
 *  they took back. True when that changed the list `listTopReactions` gives. */
export function countReactionUse(userId: number, value: string, remove = false): boolean {
  return countTx.immediate(userId, value, remove);
}
