// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Child process that runs one search statement at a time on a read-only connection.
// Imports none of the app's modules: it is killed and restarted whenever a search is
// abandoned, so it must start in milliseconds.

import Database from 'better-sqlite3';
import { Worker } from 'node:worker_threads';

interface Query {
  id: number;
  sql: string;
  params: Array<string | number>;
}

const file = process.argv[2];
if (!file || !process.send) {
  console.error('[search] searchProcess is started by the server, with the database path');
  process.exit(2);
}
// Without the callback a failed write (server gone) is an unhandled 'error'.
const send = (reply: unknown) =>
  process.send!(reply, (err: Error | null) => {
    if (err) process.exit(0);
  });

// The main thread is blocked inside a statement and cannot notice the server dying, so a
// second thread watches for re-parenting and kills the process. Evaluated JavaScript: a
// worker file would need the TypeScript loader.
// The parent pid comes from the server: read here after a slow start, it could already be
// the orphan's new parent (#1474).
const server = Number(process.argv[3]) || process.ppid;
const watchdog = new Worker(
  `const parent = require('node:worker_threads').workerData;
   setInterval(() => {
     if (process.ppid !== parent) process.kill(process.pid, 'SIGKILL');
   }, 1000);`,
  { eval: true, workerData: server },
);
watchdog.unref();

const db = new Database(file, { readonly: true, fileMustExist: true });
// A checkpoint or a migration can hold the file for a moment.
db.pragma('busy_timeout = 5000');

process.on('message', (query: Query) => {
  try {
    send({ id: query.id, rows: db.prepare(query.sql).all(...query.params) });
  } catch (err) {
    send({ id: query.id, error: err instanceof Error ? err.message : String(err) });
  }
});
process.on('disconnect', () => process.exit(0));
