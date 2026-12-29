// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type Database from 'better-sqlite3';
import { CTCP_MSGBUFFER_KEY, CTCP_MSGBUFFER_RENAMED } from '../../shared/settingsRenames.js';

// Moves a saved ctcp.msgbuffer `private` to `auto`, the name that choice has now (#1707).
// Idempotent with no schema_version gate: an older build run after a rollback can save the old
// name again, and an import brings it in an older archive. user_settings values are JSON.
export function renameCtcpPrivateBuffer(db: Database.Database): number {
  return db
    .prepare(
      `UPDATE user_settings SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?`,
    )
    .run(
      JSON.stringify(CTCP_MSGBUFFER_RENAMED.to),
      CTCP_MSGBUFFER_KEY,
      JSON.stringify(CTCP_MSGBUFFER_RENAMED.from),
    ).changes;
}
