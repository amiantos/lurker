// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { METADATA_SUB_KEYS } from '../../shared/metadataKeys.js';

// The user's own IRCv3 metadata per network (#1189), kept because most servers
// forget it at disconnect. A null value is a saved unset, cleared on the
// server at the next connect.

export interface NetworkMetadataRow {
  network_id: number;
  user_id: number;
  key: string;
  value: string | null;
  updated_at: string;
}

const listStmt = db.prepare(`
  SELECT key, value FROM network_metadata WHERE network_id = ? ORDER BY key
`);

const upsertStmt = db.prepare(`
  INSERT INTO network_metadata (network_id, user_id, key, value, updated_at)
  VALUES (@networkId, @userId, @key, @value, datetime('now'))
  ON CONFLICT(network_id, key) DO UPDATE SET
    value = excluded.value,
    updated_at = excluded.updated_at
`);

const clearStmt = db.prepare(`
  UPDATE network_metadata SET value = NULL, updated_at = datetime('now')
  WHERE network_id = ? AND value IS NOT NULL
`);

export function listNetworkMetadata(networkId: number): Map<string, string | null> {
  const rows = listStmt.all(networkId) as Array<{ key: string; value: string | null }>;
  return new Map(rows.map((row) => [row.key, row.value]));
}

export function networkMetadataValues(networkId: number): {
  values: Record<string, string>;
  unset: string[];
} {
  const rows = [...listNetworkMetadata(networkId)];
  // fromEntries makes own properties, a key named `__proto__` included.
  return {
    values: Object.fromEntries(rows.filter((row): row is [string, string] => row[1] !== null)),
    unset: rows.filter(([, value]) => value === null).map(([key]) => key),
  };
}

export function saveNetworkMetadata(
  userId: number,
  networkId: number,
  key: string,
  value: string | null,
): void {
  upsertStmt.run({ networkId, userId, key, value });
}

export const saveNetworkMetadataMany = db.transaction(
  (userId: number, networkId: number, values: Map<string, string | null>): void => {
    for (const [key, value] of values) upsertStmt.run({ networkId, userId, key, value });
  },
);

/**
 * `METADATA * CLEAR`: every saved key and every key Lurker shows becomes a
 * saved unset, so one set from another client is cleared at the next connect.
 * `asOf` is the saved rows when the CLEAR was typed (#1259): a key saved while
 * it waited in the send queue is newer and keeps its value.
 */
export const clearNetworkMetadata = db.transaction(
  (userId: number, networkId: number, asOf?: Map<string, string | null>): void => {
    if (!asOf) {
      clearStmt.run(networkId);
      for (const key of METADATA_SUB_KEYS) upsertStmt.run({ networkId, userId, key, value: null });
      return;
    }
    const now = listNetworkMetadata(networkId);
    for (const key of new Set([...now.keys(), ...METADATA_SUB_KEYS])) {
      if ((now.get(key) ?? null) !== (asOf.get(key) ?? null)) continue;
      upsertStmt.run({ networkId, userId, key, value: null });
    }
  },
);
