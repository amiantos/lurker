// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The step before this one, first: this file's statements rely on its having run.
import './05-seeds-and-version.js';
import db, { BOOT_BUSY_TIMEOUT_MS, BUSY_TIMEOUT_MS } from './connection.js';

// --- end of the migrations: drain the WAL, then the steady-state lock budget --
//
// The migrations above may have left hundreds of megabytes in the WAL. Left
// there, Litestream's next sync starts a RESTART checkpoint over all of it,
// which holds the write lock for as long as the copy takes — and whichever
// writer meets it after boot (an IRC insert, a WS command, an hourly purge)
// throws SQLITE_BUSY at 5 s, uncaught, and the process crash-loops until the
// checkpoint ends (#748). So the WAL is drained HERE, before anything is
// served: PASSIVE checkpoints copy frames into the main file without ever
// taking the write lock, so nothing is blocked by them, and once they are done
// Litestream's checkpoint has nothing left to do. Litestream's own reader caps
// how far a PASSIVE pass can reach, so the loop lets it catch up between
// passes (a synchronous sleep: nothing else runs during boot). A WAL that is
// a few frames behind is steady state — Litestream's reader always trails a
// little — so "drained" is "under one auto-checkpoint's worth".
//
// Exported for the test. `budgetMs` caps the wait; `drained` says whether the
// loop got there. When PASSIVE itself is refused (busy: another process —
// Litestream — is mid-checkpoint) SQLite reports -1 for the counts, so the
// last real reading is kept and the warning names the lock instead.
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
  // What of this WAL is in the main file now — not what this call moved, which
  // PASSIVE doesn't report, and never the WAL's total, which would overstate
  // a drain that stopped short.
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

// Drained → steady state now. Not drained within the budget → the long budget
// STAYS (a 5 s throw here is the crash loop this exists to prevent; a long
// wait blocks the loop but keeps the process), and a background pass — one
// PASSIVE checkpoint, no sleeping, so it never blocks for long — keeps
// draining until it is, then drops the budget.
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
