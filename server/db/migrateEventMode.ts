// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type Database from 'better-sqlite3';
import { EVENT_MODE_KEY, EVENT_MODE_KEY_MOBILE, type EventMode } from '../../shared/eventFilter.js';

const LEGACY_KEY = 'chat.smart_filter';

// Moves the retired `chat.smart_filter` switch onto the `chat.events` tier (#666).
// Both tier keys are written: the preference was global before the tier split by device.
// Idempotent with no schema_version gate: legacy rows are deleted as they convert.
export function migrateSmartFilterToEventMode(db: Database.Database): number {
  const rows = db
    .prepare(`SELECT user_id AS userId, value FROM user_settings WHERE key = ?`)
    .all(LEGACY_KEY) as Array<{ userId: number; value: string }>;
  if (!rows.length) return 0;

  const readKey = db.prepare(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = ?`,
  ) as Database.Statement;
  const writeKey = db.prepare(`
    INSERT INTO user_settings (user_id, key, value, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT (user_id, key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `);
  const dropLegacy = db.prepare(`DELETE FROM user_settings WHERE user_id = ? AND key = ?`);

  const migrate = db.transaction((pending: Array<{ userId: number; value: string }>) => {
    let migrated = 0;
    for (const row of pending) {
      let smart = false;
      try {
        smart = JSON.parse(row.value) === true;
      } catch {
        // A malformed row counts as unset, as in getUserSettings.
      }
      // `all` is the registry default; storing it would mark the setting as modified.
      const mode: EventMode = smart ? 'smart' : 'all';
      if (mode === 'smart') {
        for (const key of [EVENT_MODE_KEY, EVENT_MODE_KEY_MOBILE]) {
          // A tier already written by a newer client outranks the legacy row.
          const existing = readKey.get(row.userId, key) as { value: string } | undefined;
          if (existing !== undefined) continue;
          writeKey.run(row.userId, key, JSON.stringify(mode));
        }
      }
      dropLegacy.run(row.userId, LEGACY_KEY);
      migrated += 1;
    }
    return migrated;
  });

  // Immediate, because the transaction reads before it writes: under a deferred BEGIN a
  // concurrent Litestream sync stales the snapshot and the first write fails with the
  // non-retryable SQLITE_BUSY_SNAPSHOT.
  return migrate.immediate(rows) as number;
}
