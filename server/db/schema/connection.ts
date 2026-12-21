// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Opens the database and sets the pragmas every later step relies on.

import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

// Guardrail: under vitest, refuse to fall back to the real database. A test
// that forgets to isolate DATABASE_PATH would otherwise open data/lurker.db and
// write into it — exactly how ircConnection.test.ts leaked "Joined #anime" rows
// into the operator's prod DB. Fail loud instead of silently polluting.
// (server/test-utils/isolateDb.ts is the fix for static-import test files.)
if (process.env.VITEST && !process.env.DATABASE_PATH) {
  throw new Error(
    'db/index.ts: refusing to open the production database (data/lurker.db) under test. ' +
      'Set DATABASE_PATH to an isolated path — import server/test-utils/isolateDb.ts first, ' +
      'or use the set-env-then-dynamic-import pattern.',
  );
}
export const dbPath =
  process.env.DATABASE_PATH || path.join(import.meta.dirname, '../../../data/lurker.db');
// Absolute path to the SQLite file, exported so the export worker can open its
// own readonly connection to the exact same database (and so exportJobs can
// site the data/exports/ artifact dir next to it) without re-deriving the path.
export const DATABASE_FILE = dbPath;
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
// WAL leaves synchronous at FULL, which fsyncs on every auto-commit write — and
// better-sqlite3 is synchronous on the main thread, so that fsync blocks the same
// event loop serving WS fan-out, IRC socket reads, and HTTP. NORMAL is safe under
// WAL (a power-loss can lose only the last transaction, never corrupt the file)
// and lifts the fsync off the hot path — the dominant win for a cell absorbing a
// netsplit's burst of membership-churn inserts, which arrive correlated across
// every tenant on the same network at once.
db.pragma('synchronous = NORMAL');
// Don't let a transient lock (a WAL checkpoint, or any future second connection)
// surface as an immediate SQLITE_BUSY throw — wait for it to clear. Two
// budgets (#748): steady state waits 5 s, because a blocked write blocks the
// event loop that serves everyone; the MIGRATIONS below wait two minutes,
// because nothing is being served yet and the lock one of them meets can be
// long. A migration or an index build commits hundreds of megabytes of WAL in
// one go, and on a hosted cell Litestream answers with a RESTART checkpoint
// that holds the write lock for as long as the checkpoint takes — minutes on
// a cell's disk — so the NEXT migration statement would hit SQLITE_BUSY at
// 5 s. The 2.0.0 upgrade did (seedUploaderConfig, after a five-minute
// migration); 2.4.2 rebuilds three indexes in a row. The budget drops back at
// the end of this module, once drainWal has emptied the WAL — see there.
export const BOOT_BUSY_TIMEOUT_MS = 120_000;
export const BUSY_TIMEOUT_MS = 5000;
db.pragma(`busy_timeout = ${BOOT_BUSY_TIMEOUT_MS}`);
db.pragma('foreign_keys = ON');

export default db;
