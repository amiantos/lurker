// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Admin-granted per-user gates for features that are off by default. Add new
// capability keys here.

import db from './index.js';

/** Each DCC part needs both the cell-wide LURKER_DCC_ENABLED switch and the
 *  per-user grant (#1080). */
export const CAPABILITY_DCC_CHAT = 'dcc.chat';
export const CAPABILITY_DCC_RECEIVE = 'dcc.receive';
/** Separate from receiving: sending opens a port to a peer and offers the
 *  account's files (#1086). */
export const CAPABILITY_DCC_SEND = 'dcc.send';

export interface UserCapabilityRow {
  capability: string;
  enabled: number;
  updated_at: string;
}

const getStmt = db.prepare(
  'SELECT enabled FROM user_capabilities WHERE user_id = ? AND capability = ?',
);

/** An absent row means off. */
export function userHasCapability(userId: number, capability: string): boolean {
  const row = getStmt.get(userId, capability) as { enabled: number } | undefined;
  return !!row && row.enabled === 1;
}

const upsertStmt = db.prepare(`
  INSERT INTO user_capabilities (user_id, capability, enabled, updated_at)
  VALUES (?, ?, ?, datetime('now'))
  ON CONFLICT(user_id, capability)
  DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at
`);

export function setUserCapability(userId: number, capability: string, enabled: boolean): void {
  upsertStmt.run(userId, capability, enabled ? 1 : 0);
}

const holdersStmt = db.prepare(
  'SELECT user_id FROM user_capabilities WHERE capability = ? AND enabled = 1',
);

export function userIdsWithCapability(capability: string): Set<number> {
  const rows = holdersStmt.all(capability) as { user_id: number }[];
  return new Set(rows.map((r) => r.user_id));
}

export function listUserCapabilities(userId: number): UserCapabilityRow[] {
  return db
    .prepare('SELECT capability, enabled, updated_at FROM user_capabilities WHERE user_id = ?')
    .all(userId) as UserCapabilityRow[];
}
