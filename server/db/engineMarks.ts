// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The engine catch-up mark (#1068): per network and engine socket, the highest
// engine line seq with a stored message row. After a re-attach the engine
// re-delivers unacked lines, and any at or below the mark are skipped.
// Seqs count from 1 on every socket, so rows are keyed by socket id: a takeover
// shares the predecessor's row, a fresh dial gets a new one.
// A BATCH's lines all share the seq of its `BATCH -` line (#1283); `ours` lets
// the process that raised the mark store the rest of the batch beside it.

import db from './index.js';

const getStmt = db.prepare('SELECT seq FROM engine_marks WHERE network_id = ? AND socket = ?');
const setStmt = db.prepare(
  `INSERT INTO engine_marks (network_id, socket, seq) VALUES (?, ?, ?)
   ON CONFLICT(network_id, socket) DO UPDATE SET seq = excluded.seq
   WHERE engine_marks.seq < excluded.seq`,
);
const pruneStmt = db.prepare('DELETE FROM engine_marks WHERE network_id = ? AND socket IS NOT ?');

/** The highest seq stored on this socket, or null if nothing was. */
export function getEngineMark(networkId: number, socket: string): number | null {
  const row = getStmt.get(networkId, socket) as { seq: number } | undefined;
  return row?.seq ?? null;
}

export function setEngineMark(networkId: number, socket: string, seq: number): void {
  setStmt.run(networkId, socket, seq);
}

/** Deletes every socket's mark but `keep`'s (all of them for null). */
export function pruneEngineMarks(networkId: number, keep: string | null): void {
  pruneStmt.run(networkId, keep);
}

// The row and the mark commit in one transaction: a mark without its row would
// lose the line.
// Immediate, so the mark re-check holds the write lock and the second process of
// a takeover stores nothing. Under a deferred BEGIN the read-then-write fails
// with BUSY_SNAPSHOT when another connection commits in between, which
// busy_timeout does not retry.
// Returns null, storing nothing, when the mark has already reached `seq`, or
// with `ours` passed it.
const storeTx = db.transaction(
  <T>(networkId: number, socket: string, seq: number, ours: boolean, insert: () => T): T | null => {
    const mark = getEngineMark(networkId, socket) ?? 0;
    if (ours ? seq < mark : seq <= mark) return null;
    const row = insert();
    setEngineMark(networkId, socket, seq);
    return row;
  },
);
export function storeUnderMark<T>(
  networkId: number,
  socket: string,
  seq: number,
  insert: () => T,
  ours = false,
): T | null {
  return storeTx.immediate(networkId, socket, seq, ours, insert) as T | null;
}
