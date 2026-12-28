// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type Database from 'better-sqlite3';

// Counts each user's own standing reactions from stored history, so the
// picker's quick row (#1659) starts from what they already use. Run once for
// everyone, when reaction_use is first made, and for one user after importing
// an archive that predates the table. A count already there is kept.
export function seedReactionUse(db: Database.Database, userId?: number): number {
  return db
    .prepare(
      `INSERT OR IGNORE INTO reaction_use (user_id, value, uses, used_at)
       SELECT n.user_id, r.value, COUNT(*), CAST(ROUND(unixepoch(MAX(r.time), 'subsec') * 1000) AS INTEGER)
         FROM message_reactions r
         JOIN networks n ON n.id = r.network_id
        WHERE r.self = 1 AND r.removed_at IS NULL
          AND (@userId IS NULL OR n.user_id = @userId)
        GROUP BY n.user_id, r.value`,
    )
    .run({ userId: userId ?? null }).changes;
}
