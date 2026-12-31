// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A setting's value for one network or one buffer (#1768): network_settings and
// buffer_settings. Which keys may have one is the registry's `scope`; the
// service checks that, and that the network or buffer is the user's.

import db from './index.js';

/** Stored values by key, for each network and each buffer that has any. */
export interface ScopedSettings {
  networks: Record<number, Record<string, unknown>>;
  buffers: Record<number, Record<string, unknown>>;
}

type Row = { id: number; key: string; value: string };

function byId(rows: Row[]): Record<number, Record<string, unknown>> {
  const out: Record<number, Record<string, unknown>> = {};
  for (const row of rows) {
    let value: unknown;
    try {
      value = JSON.parse(row.value);
    } catch (_) {
      // A malformed row reads as unset, as in user_settings.
      continue;
    }
    (out[row.id] ??= {})[row.key] = value;
  }
  return out;
}

const listNetworkStmt = db.prepare(
  `SELECT network_id AS id, key, value FROM network_settings WHERE user_id = ?`,
);
const listBufferStmt = db.prepare(
  `SELECT buffer_id AS id, key, value FROM buffer_settings WHERE user_id = ?`,
);

export function getScopedSettings(userId: number): ScopedSettings {
  return {
    networks: byId(listNetworkStmt.all(userId) as Row[]),
    buffers: byId(listBufferStmt.all(userId) as Row[]),
  };
}

const upsertNetworkStmt = db.prepare(`
  INSERT INTO network_settings (user_id, network_id, key, value, updated_at)
  VALUES (?, ?, ?, ?, datetime('now'))
  ON CONFLICT (user_id, network_id, key) DO UPDATE SET
    value = excluded.value,
    updated_at = excluded.updated_at
`);
const deleteNetworkStmt = db.prepare(
  `DELETE FROM network_settings WHERE user_id = ? AND network_id = ? AND key = ?`,
);
const upsertBufferStmt = db.prepare(`
  INSERT INTO buffer_settings (user_id, buffer_id, key, value, updated_at)
  VALUES (?, ?, ?, ?, datetime('now'))
  ON CONFLICT (user_id, buffer_id, key) DO UPDATE SET
    value = excluded.value,
    updated_at = excluded.updated_at
`);
const deleteBufferStmt = db.prepare(
  `DELETE FROM buffer_settings WHERE user_id = ? AND buffer_id = ? AND key = ?`,
);

export function setNetworkSetting(
  userId: number,
  networkId: number,
  key: string,
  value: unknown,
): void {
  upsertNetworkStmt.run(userId, networkId, key, JSON.stringify(value));
}

export function deleteNetworkSetting(userId: number, networkId: number, key: string): void {
  deleteNetworkStmt.run(userId, networkId, key);
}

export function setBufferSetting(
  userId: number,
  bufferId: number,
  key: string,
  value: unknown,
): void {
  upsertBufferStmt.run(userId, bufferId, key, JSON.stringify(value));
}

export function deleteBufferSetting(userId: number, bufferId: number, key: string): void {
  deleteBufferStmt.run(userId, bufferId, key);
}
