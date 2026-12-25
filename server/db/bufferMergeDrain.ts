// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { BUFFER_SCOPED_TABLES } from './bufferKeyedTables.js';
import { markBufferDirty } from './retention.js';
import { RENDERABLE_MAX_SCAN } from './messages.js';

// Moves a merged buffer's messages to the survivor a chunk at a time, so a
// large merge does not hold the event loop (#1307).
//
// A draining row (buffers.merged_into IS NOT NULL) exists only for the foreign
// key its messages hold: its name is vacated, listings and lookup by id leave
// it out, and it holds no satellite state.
//
// Newest first. Each chunk is "move the newest N that are left": no cursor, so
// boot resumes an interrupted drain. Until it ends, reads by buffer miss the
// survivor's older history; a lookup a write depends on must also search the
// draining rows (bufferResolve.findAcrossDrain).

/** Rows moved per transaction. No fewer than one page read scans, so the
 *  page a client fetches on the merge is whole after the first chunk. */
export const MERGE_CHUNK_ROWS = RENDERABLE_MAX_SCAN;

export function mergeChunkRows(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return MERGE_CHUNK_ROWS;
  return Math.max(1, Math.floor(requested));
}

// The inner SELECT is the head of one run of idx_messages_buf_unread
// (buffer_id, id DESC). Exported for the plan test.
export const MOVE_CHUNK_SQL = `
  UPDATE messages SET buffer_id = ? WHERE id IN (
    SELECT id FROM messages WHERE buffer_id = ? ORDER BY id DESC LIMIT ?
  )
`;
const moveChunkStmt = db.prepare(MOVE_CHUNK_SQL);
const hasRowsStmt = db.prepare(`SELECT 1 FROM messages WHERE buffer_id = ? LIMIT 1`);

/** Returns how many moved. Runs inside the caller's transaction. */
export function moveMessageChunk(
  survivorId: number,
  absorbedId: number,
  chunkRows: number,
): number {
  return moveChunkStmt.run(survivorId, absorbedId, chunkRows).changes;
}

export function bufferHasMessages(bufferId: number): boolean {
  return hasRowsStmt.get(bufferId) !== undefined;
}

// NUL cannot occur in an IRC name or a ':'-sentinel, and the id keeps the
// unique index satisfied.
const drainingFold = (bufferId: number) => `\u0000merging:${bufferId}`;

// Closed with no closed_at is the "never surfaced" shape, which closed-buffer
// GC does not collect.
const hideStmt = db.prepare(`
  UPDATE buffers
     SET merged_into = ?, target_folded = ?, state = 'closed', closed_at = NULL,
         autojoin = 0, key = NULL
   WHERE id = ?
`);
// Nothing may point at a row that is itself draining.
const repointDrainingStmt = db.prepare(`UPDATE buffers SET merged_into = ? WHERE merged_into = ?`);

const satelliteDeletes = BUFFER_SCOPED_TABLES.filter(
  (t) => t.status === 'buffer_id' && t.table !== 'messages',
).map((t) => db.prepare(`DELETE FROM ${t.table} WHERE buffer_id = ?`));

/** Called by a merge before it moves anything. */
export function repointDraining(survivorId: number, absorbedId: number): void {
  repointDrainingStmt.run(survivorId, absorbedId);
}

/** Runs inside the merge's transaction, after the survivor has adopted what
 *  it adopts. The drain's first step is a turn of the loop away, by which
 *  time the synchronous transaction has committed or rolled back. */
export function leaveDraining(survivorId: number, absorbedId: number, chunkRows?: number): void {
  for (const stmt of satelliteDeletes) stmt.run(absorbedId);
  hideStmt.run(survivorId, drainingFold(absorbedId), absorbedId);
  kickMergeDrain(chunkRows);
}

const nextDrainingStmt = db.prepare(`
  SELECT id, merged_into AS survivorId FROM buffers
   WHERE merged_into IS NOT NULL ORDER BY id LIMIT 1
`);
// Only an empty row goes: the delete cascades to messages, and a row that
// reached this buffer by its id since the chunk was read must not go with it.
const deleteDrainedStmt = db.prepare(`
  DELETE FROM buffers
   WHERE id = ? AND merged_into IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM messages WHERE buffer_id = buffers.id)
`);

// drainedInto is set when the last chunk moved and the row was deleted.
type ChunkResult = { more: false } | { more: true; drainedInto?: number };

const drainChunkTx = db.transaction((chunkRows: number): ChunkResult => {
  const next = nextDrainingStmt.get() as { id: number; survivorId: number } | undefined;
  if (!next) return { more: false };
  const moved = moveMessageChunk(next.survivorId, next.id, chunkRows);
  if (moved < chunkRows && deleteDrainedStmt.run(next.id).changes > 0) {
    // The survivor's line cap now counts the whole merged history.
    markBufferDirty(next.survivorId);
    return { more: true, drainedInto: next.survivorId };
  }
  return { more: true };
});

const drainedListeners = new Set<(survivorId: number) => void>();

/**
 * Called after the last chunk's commit, never for a merge that fit in one
 * chunk. Returns the unsubscribe.
 */
export function onMergeDrained(cb: (survivorId: number) => void): () => void {
  drainedListeners.add(cb);
  return () => drainedListeners.delete(cb);
}

/**
 * Returns false when there is nothing draining. An IMMEDIATE transaction,
 * since it reads before it writes (SQLITE_BUSY_SNAPSHOT under Litestream).
 */
export function drainMergeChunk(chunkRows?: number): boolean {
  // Checked outside the transaction so an idle call takes no write lock.
  if (!nextDrainingStmt.get()) return false;
  const result = drainChunkTx.immediate(mergeChunkRows(chunkRows));
  if (result.more && result.drainedInto !== undefined) {
    for (const cb of drainedListeners) {
      try {
        cb(result.drainedInto);
      } catch (e) {
        console.warn('[merge] drained listener failed:', (e as Error)?.message || e);
      }
    }
  }
  return result.more;
}

/** Drains without yielding the loop. For tools and tests. */
export function drainMergesNow(chunkRows?: number): void {
  while (drainMergeChunk(chunkRows)) {
    /* next chunk */
  }
}

const RETRY_MS = 5_000;
let running = false;

/**
 * Starts the background drain if it is not running, yielding the loop between
 * chunks. A chunk that throws (a write lock held past the busy timeout) is
 * retried later.
 */
export function kickMergeDrain(chunkRows?: number): void {
  if (running) return;
  running = true;
  const step = () => {
    let more: boolean;
    try {
      more = drainMergeChunk(chunkRows);
    } catch (e) {
      console.warn('[merge] drain chunk failed, will retry:', (e as Error)?.message || e);
      setTimeout(step, RETRY_MS).unref();
      return;
    }
    if (more) setImmediate(step);
    else running = false;
  };
  setImmediate(step);
}
