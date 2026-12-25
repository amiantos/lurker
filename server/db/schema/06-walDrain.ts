// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The previous step must have run first.
import './05-seeds-and-version.js';
import db, { BOOT_BUSY_TIMEOUT_MS, BUSY_TIMEOUT_MS } from './connection.js';

// Drains the WAL before anything is served (#748): left full, Litestream starts a
// RESTART checkpoint that holds the write lock, and the first writer to meet it
// throws SQLITE_BUSY. PASSIVE checkpoints never take the write lock.
// Litestream's reader caps a PASSIVE pass, so the loop sleeps between passes;
// its reader always trails, so "drained" is under one auto-checkpoint's worth.
// A refused PASSIVE reports -1 for the counts, so the last real reading is kept.
const WAL_DRAINED_FRAMES = 1000; // PRAGMA wal_autocheckpoint's default
export function drainWal(budgetMs = BOOT_BUSY_TIMEOUT_MS): {
  drained: boolean;
  behind: number;
  checkpointedBytes: number;
  ms: number;
} {
  const started = Date.now();
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  const pageSize = db.pragma('page_size', { simple: true }) as number;
  let behind = -1;
  let last = -1;
  let busy = false;
  let drained = false;
  for (;;) {
    const r = (
      db.pragma('wal_checkpoint(PASSIVE)') as { busy: number; log: number; checkpointed: number }[]
    )[0];
    busy = r.busy === 1;
    if (r.log >= 0) {
      behind = r.log - r.checkpointed;
      last = r.checkpointed;
    }
    if (!busy && behind >= 0 && behind <= WAL_DRAINED_FRAMES) {
      drained = true;
      break;
    }
    if (Date.now() - started >= budgetMs) break;
    Atomics.wait(sleep, 0, 0, 250);
  }
  const ms = Date.now() - started;
  // What is in the main file now, not what this call moved: PASSIVE does not
  // report that.
  const checkpointedBytes = Math.max(0, last) * pageSize;
  if (!drained) {
    console.warn(
      `[db] WAL not drained after ${(ms / 1000).toFixed(1)}s — ` +
        (busy
          ? 'another process holds the checkpoint lock (Litestream mid-checkpoint)'
          : `${behind} frames still behind`) +
        `; keeping the ${Math.round(BOOT_BUSY_TIMEOUT_MS / 1000)}s lock budget until it is`,
    );
  } else if (ms >= 1000) {
    console.log(
      `[db] WAL drained in ${(ms / 1000).toFixed(1)}s — ${Math.round(checkpointedBytes / 1e6)} MB checkpointed`,
    );
  }
  return { drained, behind, checkpointedBytes, ms };
}

/** The WAL is drained: a lock wait now blocks live traffic, so it gets 5 s. */
export function endBootPhase(): void {
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
}

// Not drained within the budget: the long budget stays, since a 5 s throw is the
// crash loop of #748, and a single non-sleeping PASSIVE pass retries in the
// background.
if (drainWal().drained) {
  endBootPhase();
} else {
  const retry = setInterval(() => {
    if (drainWal(0).drained) {
      clearInterval(retry);
      endBootPhase();
      console.log('[db] WAL drained; lock budget back to steady state');
    }
  }, 15_000);
  retry.unref();
}
