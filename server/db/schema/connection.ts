// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Opens the database and sets the pragmas every later step relies on.

import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

// Under vitest, refuse to fall back to the real database: a test that forgets to
// isolate DATABASE_PATH would write into data/lurker.db.
if (process.env.VITEST && !process.env.DATABASE_PATH) {
  throw new Error(
    'db/index.ts: refusing to open the production database (data/lurker.db) under test. ' +
      'Set DATABASE_PATH to an isolated path — import server/test-utils/isolateDb.ts first, ' +
      'or use the set-env-then-dynamic-import pattern.',
  );
}
export const dbPath =
  process.env.DATABASE_PATH || path.join(import.meta.dirname, '../../../data/lurker.db');
// Exported so the export worker can open its own readonly connection.
export const DATABASE_FILE = dbPath;
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
// WAL leaves synchronous at FULL, an fsync per commit on the main thread. NORMAL
// is safe under WAL: power loss can lose the last transaction, never corrupt the
// file.
db.pragma('synchronous = NORMAL');
// Two lock budgets (#748): 5 s in steady state, where a blocked write blocks the
// event loop; two minutes during migrations, where Litestream's RESTART
// checkpoint can hold the write lock for minutes. It drops back once drainWal
// has emptied the WAL.
export const BOOT_BUSY_TIMEOUT_MS = 120_000;
export const BUSY_TIMEOUT_MS = 5000;
db.pragma(`busy_timeout = ${BOOT_BUSY_TIMEOUT_MS}`);
db.pragma('foreign_keys = ON');

// Every transaction opens with BEGIN IMMEDIATE unless it asks otherwise. Under a
// deferred BEGIN, a transaction that reads before it writes fails at once with
// SQLITE_BUSY when another process (Litestream, the other server of a takeover)
// holds the write lock: SQLite does not call the busy handler for a read
// transaction upgrading to write, so busy_timeout never applies (#603, #748).
// Taking the write lock up front waits out the budget instead.
// better-sqlite3 hangs .deferred, .immediate and .exclusive off every variant, so
// a caller can still ask for another mode.
const deferredByDefault = db.transaction.bind(db);
db.transaction = ((fn: (...args: never[]) => unknown) =>
  deferredByDefault(fn).immediate) as typeof db.transaction;

export default db;
