// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type Database from 'better-sqlite3';
import { CTCP_MSGBUFFER_KEY, CTCP_MSGBUFFER_RENAMED } from '../../shared/settingsRenames.js';

// Drops a saved ctcp.msgbuffer `private`: that choice is `auto` now, the default, and a default
// is not stored (#1707). Idempotent with no schema_version gate: an older build run after a
// rollback can save the old name again. user_settings values are JSON.
export function dropCtcpPrivateBuffer(db: Database.Database): number {
  return db
    .prepare(`DELETE FROM user_settings WHERE key = ? AND value = ?`)
    .run(CTCP_MSGBUFFER_KEY, JSON.stringify(CTCP_MSGBUFFER_RENAMED.from)).changes;
}
