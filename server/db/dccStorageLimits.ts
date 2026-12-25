// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Per-user DCC storage limits (#1125), set by an admin. No row means no limit.

import db from './index.js';

const getStmt = db.prepare('SELECT limit_bytes FROM dcc_storage_limits WHERE user_id = ?');
const setStmt = db.prepare(`
  INSERT INTO dcc_storage_limits (user_id, limit_bytes) VALUES (?, ?)
  ON CONFLICT(user_id) DO UPDATE SET limit_bytes = excluded.limit_bytes
`);
const clearStmt = db.prepare('DELETE FROM dcc_storage_limits WHERE user_id = ?');
const listStmt = db.prepare('SELECT user_id, limit_bytes FROM dcc_storage_limits');

export function getDccStorageLimit(userId: number): number | null {
  const row = getStmt.get(userId) as { limit_bytes: number } | undefined;
  return row ? row.limit_bytes : null;
}

export function setDccStorageLimit(userId: number, limitBytes: number | null): void {
  if (limitBytes === null) clearStmt.run(userId);
  else setStmt.run(userId, limitBytes);
}

export function listDccStorageLimits(): Map<number, number> {
  const rows = listStmt.all() as { user_id: number; limit_bytes: number }[];
  return new Map(rows.map((r) => [r.user_id, r.limit_bytes]));
}
