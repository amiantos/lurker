// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Encrypts secret columns of rows that predate LURKER_SECRET_KEY or arrived
// plaintext (import, keyless window). Columns are declared as `encryptedColumns`
// in db/exportSchema.ts.

import db from './index.js';
import { encryptSecret, isEncrypted, hasSecretKey } from '../utils/secretCrypto.js';
import { encryptedColumnsByTable } from './exportSchema.js';

// Every target must be a rowid table. Idempotent; runs at boot before IRC connects.
export function backfillEncryptColumns(map: Record<string, string[]> = encryptedColumnsByTable()): {
  scanned: number;
  encrypted: number;
} {
  if (!hasSecretKey()) return { scanned: 0, encrypted: 0 };
  let scanned = 0;
  let encrypted = 0;
  const tx = db.transaction(() => {
    for (const [table, cols] of Object.entries(map)) {
      if (cols.length === 0) continue;
      const notEmpty = cols.map((c) => `(${c} IS NOT NULL AND ${c} != '')`).join(' OR ');
      const rows = db
        .prepare(`SELECT rowid AS rid, ${cols.join(', ')} FROM ${table} WHERE ${notEmpty}`)
        .all() as Array<Record<string, string | null> & { rid: number }>;
      const update = db.prepare(
        `UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE rowid = ?`,
      );
      for (const row of rows) {
        scanned += 1;
        let dirty = false;
        const next = cols.map((col) => {
          const v = row[col];
          if (typeof v === 'string' && v !== '' && !isEncrypted(v)) {
            dirty = true;
            return encryptSecret(v);
          }
          return v;
        });
        if (dirty) {
          update.run(...next, row.rid);
          encrypted += 1;
        }
      }
    }
  });
  // Immediate: Litestream's sync can make the SELECT's read snapshot
  // un-upgradeable before the first UPDATE (SQLITE_BUSY_SNAPSHOT, #603, #748).
  tx.immediate();
  return { scanned, encrypted };
}
