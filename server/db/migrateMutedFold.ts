// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type Database from 'better-sqlite3';
import { canonicalizeLevels } from '../../shared/ignoreLevels.js';

// Derived so it stays byte-identical to what the GUI and parser store.
const MUTE_CSV = canonicalizeLevels(['NOUNREAD', 'NONOTIFY']).join(',');

// Folds the deprecated per-channel `muted` flag into a network-scoped NOUNREAD+NONOTIFY
// ignore rule (#359). Runs after ignored_masks is in its final shape. A row with
// notify_always=1 gets no rule: NONOTIFY would silence the push the user asked for.
// Idempotent with no schema_version gate: converting a row clears or deletes it.
export function foldMutedIntoIgnoreRules(db: Database.Database): number {
  const mutedRows = db
    .prepare(
      `SELECT user_id AS userId, network_id AS networkId, target, notify_always AS notifyAlways
       FROM channel_notify_settings WHERE muted = 1`,
    )
    .all() as Array<{ userId: number; networkId: number; target: string; notifyAlways: number }>;
  if (!mutedRows.length) return 0;

  const findRule = db.prepare(
    `SELECT id FROM ignored_masks
     WHERE user_id = @userId AND network_id = @networkId AND mask IS NULL
       AND channels = @channels AND pattern IS NULL AND is_except = 0
       AND levels = @levels`,
  );
  const insertRule = db.prepare(
    `INSERT INTO ignored_masks (user_id, network_id, mask, channels, pattern, pattern_kind, levels, is_except)
     VALUES (@userId, @networkId, NULL, @channels, NULL, 'substr', @levels, 0)`,
  );
  const clearMuted = db.prepare(
    `UPDATE channel_notify_settings SET muted = 0
     WHERE user_id = @userId AND network_id = @networkId AND target = @target`,
  );
  const dropRow = db.prepare(
    `DELETE FROM channel_notify_settings
     WHERE user_id = @userId AND network_id = @networkId AND target = @target`,
  );

  const migrate = db.transaction(
    (rows: Array<{ userId: number; networkId: number; target: string; notifyAlways: number }>) => {
      for (const row of rows) {
        const rowKey = { userId: row.userId, networkId: row.networkId, target: row.target };
        if (row.notifyAlways) {
          clearMuted.run(rowKey);
          continue;
        }
        // Ignore channels are stored lowercased, so a later GUI toggle dedupes onto this rule.
        const ruleParams = {
          userId: row.userId,
          networkId: row.networkId,
          channels: row.target.toLowerCase(),
          levels: MUTE_CSV,
        };
        if (!findRule.get(ruleParams)) insertRule.run(ruleParams);
        dropRow.run(rowKey);
      }
    },
  );
  // Immediate: reads (findRule) before it writes (#603, #748).
  migrate.immediate(mutedRows);
  return mutedRows.length;
}
