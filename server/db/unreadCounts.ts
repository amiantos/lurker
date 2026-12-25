// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The stored unread count (#1436). The triggers in db/index.ts keep it through
// inserts, deletes and moves; this module reads it, advances it and builds it.
//
// Every statement walks at most UNREAD_WALK_ROWS rows. A longer range is counted
// across ticks by services/unreadFiller.ts, whose place is `unread_fill_id`:
// rows at or below it are kept by the triggers, rows above are still to be walked.

import db from './index.js';
import { countableSql, serverBufferSql } from './unreadRule.js';

/** Rows one statement may walk before leaving the buffer to the fill. */
export const UNREAD_WALK_ROWS = 2000;

export interface UnreadCount {
  count: number;
}

interface CounterRow {
  server: number;
  userId: number;
  afterId: number;
  count: number | null;
  fillId: number | null;
}

const rowStmt = db.prepare(`
  SELECT ${serverBufferSql('')} AS server, user_id AS userId,
         unread_after_id AS afterId, unread_count AS count,
         unread_fill_id AS fillId
    FROM buffers WHERE id = ?
`);

// A fill counts from the stored pointer: a reader's can be a tick old.
const pointerStmt = db.prepare(`
  SELECT last_read_message_id AS id FROM buffer_reads WHERE user_id = ? AND buffer_id = ?
`);

// The LIMIT is on rows walked, not rows counted, so the cost is fixed however
// little of a buffer counts. Uses idx_messages_buf_unread.
const walkSql = (server: boolean) => {
  const countable = countableSql('', server ? '1' : '0');
  return `
  SELECT COUNT(*) AS walked, COALESCE(SUM(c), 0) AS n, MAX(id) AS lastId
    FROM (
      SELECT id, ${countable} AS c
        FROM messages
       WHERE buffer_id = @bufferId AND id > @after AND id <= @upTo
       ORDER BY id ASC
       LIMIT @limit
    )`;
};
export const UNREAD_WALK_SQL = walkSql(false);
const walkStmts = { channel: db.prepare(UNREAD_WALK_SQL), server: db.prepare(walkSql(true)) };

interface Walk {
  walked: number;
  n: number;
  lastId: number | null;
}

let walkRows = UNREAD_WALK_ROWS;

export function setUnreadWalkRowsForTests(rows: number | null): void {
  walkRows = rows ?? UNREAD_WALK_ROWS;
}

function walk(row: CounterRow, bufferId: number, after: number, upTo: number): Walk {
  const stmt = row.server ? walkStmts.server : walkStmts.channel;
  return stmt.get({ bufferId, after, upTo, limit: walkRows }) as Walk;
}

/** Whether a walk reached the end of its range. */
const complete = (w: Walk) => w.walked < walkRows;

const storeStmt = db.prepare(`
  UPDATE buffers
     SET unread_after_id = @afterId, unread_count = @count, unread_fill_id = @fillId
   WHERE id = @bufferId
`);

function store(bufferId: number, afterId: number, count: number): UnreadCount {
  storeStmt.run({ bufferId, afterId, count, fillId: null });
  return { count };
}

const known = (row: CounterRow) => row.count !== null && row.fillId === null;

// In memory only: `unread_fill_id` is the durable half, and
// queueInterruptedFills re-seeds this at boot.
const fillQueue = new Set<number>();
let wakeFiller: () => void = () => {};

/** Called when a buffer joins an empty queue. */
export function setUnreadFillWaker(fn: () => void): void {
  wakeFiller = fn;
}

function queueFill(bufferId: number): void {
  const wasEmpty = fillQueue.size === 0;
  fillQueue.add(bufferId);
  if (wasEmpty) wakeFiller();
}

export function nextFillBuffer(): number | undefined {
  for (const id of fillQueue) return id;
  return undefined;
}

export function queueInterruptedFills(): number {
  const rows = db.prepare(`SELECT id FROM buffers WHERE unread_fill_id IS NOT NULL`).all() as {
    id: number;
  }[];
  for (const { id } of rows) fillQueue.add(id);
  return rows.length;
}

/** Gives up on the fill for now; the next read of the buffer queues it again. */
export function dropUnreadFill(bufferId: number): void {
  fillQueue.delete(bufferId);
}

export function resetUnreadFillQueueForTests(): void {
  fillQueue.clear();
}

// The fill's place starts at the pointer itself, so the triggers apply nothing
// until the walk has passed a row.
function beginFill(bufferId: number, afterId: number): void {
  storeStmt.run({ bufferId, afterId, count: 0, fillId: afterId });
  queueFill(bufferId);
}

/**
 * One chunk of a buffer's fill. 'idle' means there was nothing to do: the
 * buffer is gone, or a mark-read counted it in the meantime.
 */
export function fillUnreadStep(bufferId: number): 'more' | 'done' | 'idle' {
  const row = rowStmt.get(bufferId) as CounterRow | undefined;
  if (!row || row.fillId === null || row.count === null) {
    fillQueue.delete(bufferId);
    return 'idle';
  }
  const w = walk(row, bufferId, row.fillId, Number.MAX_SAFE_INTEGER);
  const done = complete(w);
  storeStmt.run({
    bufferId,
    afterId: row.afterId,
    count: row.count + w.n,
    fillId: done ? null : w.lastId,
  });
  if (done) fillQueue.delete(bufferId);
  return done ? 'done' : 'more';
}

/**
 * The buffer's unread count past `afterId`, or null when it is not known yet.
 * On null the buffer is left with the fill, which counts from the stored
 * pointer.
 */
export function readUnreadCount(bufferId: number, afterId: number): UnreadCount | null {
  const row = rowStmt.get(bufferId) as CounterRow | undefined;
  if (!row) return null;
  if (known(row) && row.afterId === afterId) {
    return { count: row.count as number };
  }
  if (row.fillId !== null) {
    queueFill(bufferId);
    return null;
  }
  const w = walk(row, bufferId, afterId, Number.MAX_SAFE_INTEGER);
  if (complete(w)) return store(bufferId, afterId, w.n);
  // A caller a tick behind the stored pointer must not discard a count that
  // is right for that pointer.
  const pointer = (pointerStmt.get(row.userId, bufferId) as { id: number } | undefined)?.id ?? 0;
  if (!(known(row) && row.afterId === pointer)) beginFill(bufferId, pointer);
  return null;
}

/**
 * Carry the count to a read pointer that just advanced to `afterId`.
 *
 * Bounded tries: what is left past the new pointer, then what the pointer
 * moved over; a deep buffer tries those in the other order. Otherwise the fill.
 */
export function advanceUnreadCount(bufferId: number, afterId: number): void {
  const row = rowStmt.get(bufferId) as CounterRow | undefined;
  if (!row) return;
  if (row.count !== null && row.afterId === afterId) return;

  const movedOver = (): boolean => {
    if (!known(row) || row.afterId >= afterId) return false;
    const w = walk(row, bufferId, row.afterId, afterId);
    if (!complete(w)) return false;
    // A count that drifted is clamped at zero, not carried negative.
    store(bufferId, afterId, Math.max(0, (row.count as number) - w.n));
    return true;
  };

  // The pointer moved inside the part a running fill has walked: subtract what
  // it moved over and let the fill carry on, rather than restart the walk.
  const movedOverMidFill = (): boolean => {
    if (row.count === null || row.fillId === null) return false;
    if (row.afterId >= afterId || afterId > row.fillId) return false;
    const w = walk(row, bufferId, row.afterId, afterId);
    if (!complete(w)) return false;
    storeStmt.run({
      bufferId,
      afterId,
      count: Math.max(0, row.count - w.n),
      fillId: row.fillId,
    });
    queueFill(bufferId);
    return true;
  };

  const deep = known(row) && (row.count as number) >= walkRows;
  if (deep && movedOver()) return;
  const left = walk(row, bufferId, afterId, Number.MAX_SAFE_INTEGER);
  if (complete(left)) {
    store(bufferId, afterId, left.n);
    return;
  }
  if (!deep && movedOver()) return;
  if (movedOverMidFill()) return;
  beginFill(bufferId, afterId);
}
