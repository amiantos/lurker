// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Storage side of history retention: the dirty-buffer set and the statements the
// sweeper (services/retentionSweeper.ts) runs. The messages_ad trigger keeps
// messages_fts in sync through these deletes.

import db, { EARLY_PRUNE_TYPES_SQL } from './index.js';
import { REPLY_LINE_TYPES_SQL } from '../../shared/replies.js';

// In memory: boot seeds every buffer dirty, which also makes the sweeper the
// backfill when retention is first enabled on an existing database.
const dirtyBuffers = new Set<number>();

export function markBufferDirty(bufferId: number): void {
  dirtyBuffers.add(bufferId);
}

/** Inserts during a sweep land in the emptied set and are picked up next tick. */
export function takeDirtyBuffers(): number[] {
  const out = [...dirtyBuffers];
  dirtyBuffers.clear();
  return out;
}

/** Also run after an import: imported rows bypass insertMessage, so nothing
 *  else marks their buffers. */
export function seedAllBuffersDirty(): void {
  const rows = db.prepare(`SELECT id FROM buffers`).all() as Array<{ id: number }>;
  for (const row of rows) dirtyBuffers.add(row.id);
}

export function seedUserBuffersDirty(userId: number): void {
  const rows = db.prepare(`SELECT id FROM buffers WHERE user_id = ?`).all(userId) as Array<{
    id: number;
  }>;
  for (const row of rows) dirtyBuffers.add(row.id);
}

const ownerStmt = db.prepare(
  `SELECT user_id AS userId FROM buffers WHERE id = ? AND merged_into IS NULL`,
);

/** Undefined for a deleted buffer, and for one a merge is still draining
 *  (#1307): a line cap counted over its rows alone would cut lines the
 *  survivor's cap keeps. The drain marks the survivor when done. */
export function bufferOwnerId(bufferId: number): number | undefined {
  const row = ownerStmt.get(bufferId) as { userId: number } | undefined;
  return row?.userId;
}

// Id of the newest `capLines`-th row: everything below it is over the cap, and
// no row means the buffer is within it. Message ids are one global sequence,
// so id arithmetic cannot answer this.
const offsetStmt = db.prepare(`
  SELECT id FROM messages WHERE buffer_id = ? AND id < ? ORDER BY id DESC LIMIT 1 OFFSET ?
`);

function rowAtOffset(bufferId: number, below: number, offset: number): number | undefined {
  const row = offsetStmt.get(bufferId, below, offset) as { id: number } | undefined;
  return row?.id;
}

export function retentionBoundaryId(bufferId: number, capLines: number): number | undefined {
  return rowAtOffset(bufferId, Number.MAX_SAFE_INTEGER, capLines - 1);
}

// A reply thread is kept whole until its newest line falls below the boundary,
// so a quote never shows a hole. Sparing stops at the ceiling, `cap` lines
// further down: a buffer keeps at most twice its cap, plus older bookmarks.
// Bookmarks count toward the band: excluding them would put a bookmark probe
// on every row of the ceiling walk.
// What is spared is asked in SQL per statement, never cached across the awaits
// between batches, where a new reply can land.

// Where each buffer's band walk has got to, so a stretch of spared lines longer
// than one tick is not rewalked from the top. Resuming can only postpone a
// deletion: every row is judged when it is reached. A walk resumed under a
// moved boundary has not looked at the rows between (see restartBandWalk).
const bandWalks = new Map<number, { walkFrom: number; fromBoundary: number }>();

export interface RetentionVisit {
  /** Below this, everything but bookmarks goes; 0 means nothing is that old. */
  ceilingId: number;
  /** The boundary this walk began from; older than the visit's own when it
   *  resumed an earlier visit's walk and the boundary has moved since. */
  fromBoundary: number;
  /** The ceiling's tail is done; the band is being walked. */
  belowCeilingDone: boolean;
  /** Exclusive start of the band's next window. */
  walkFrom: number;
}

/** Resumes the band walk where the last visit left it, if that is still
 *  inside the band. */
export function newRetentionVisit(
  bufferId: number,
  boundaryId: number,
  capLines: number,
): RetentionVisit {
  const ceilingId = rowAtOffset(bufferId, boundaryId, capLines - 1) ?? 0;
  const saved = bandWalks.get(bufferId);
  const resume = !!saved && saved.walkFrom < boundaryId && saved.walkFrom > ceilingId;
  return {
    ceilingId,
    fromBoundary: resume ? saved.fromBoundary : boundaryId,
    belowCeilingDone: ceilingId === 0,
    walkFrom: resume ? saved.walkFrom : boundaryId,
  };
}

/** For a walk begun under an earlier boundary that reached the ceiling: the
 *  top was not walked under this one. */
export function restartBandWalk(visit: RetentionVisit, boundaryId: number): void {
  visit.walkFrom = boundaryId;
  visit.fromBoundary = boundaryId;
}

export function dropBandWalk(bufferId: number): void {
  bandWalks.delete(bufferId);
}

export function resetBandWalksForTests(): void {
  bandWalks.clear();
}

// No ORDER BY: every unbookmarked row below the ceiling goes eventually. The probe
// is scoped by user_id because user_bookmarks has no index on message_id
// alone; a buffer's owner is the only user able to bookmark its rows.
const deleteBelowStmt = db.prepare(`
  DELETE FROM messages WHERE id IN (
    SELECT m.id FROM messages m
     WHERE m.buffer_id = ? AND m.id < ?
       AND NOT EXISTS (
         SELECT 1 FROM user_bookmarks ub
          WHERE ub.user_id = ? AND ub.message_id = m.id
       )
     LIMIT ?
  )
`);

// One window of the band, [@low, @walkFrom): rows not bookmarked and in no
// thread alive at or above the boundary, as a reply or as the line that
// started one. The msgid probe finds a thread's first line stored late by
// backfill. INDEXED BY because nothing runs ANALYZE. Exported so the plan test
// plans this text.
export const BAND_DELETE_SQL = `
  DELETE FROM messages WHERE id IN (
    SELECT m.id FROM messages m
     WHERE m.buffer_id = @bufferId AND m.id < @walkFrom AND m.id >= @low
       AND NOT EXISTS (
         SELECT 1 FROM user_bookmarks ub WHERE ub.user_id = @ownerId AND ub.message_id = m.id
       )
       AND NOT (m.reply_root_msgid IS NOT NULL AND (
         EXISTS (
           SELECT 1 FROM messages r INDEXED BY idx_messages_reply_root
            WHERE r.buffer_id = @bufferId AND r.reply_root_msgid = m.reply_root_msgid
              AND r.id >= @boundaryId
         )
         OR EXISTS (
           SELECT 1 FROM messages q
            WHERE q.network_id = m.network_id AND q.msgid = m.reply_root_msgid
              AND +q.buffer_id = @bufferId AND q.id >= @boundaryId
              AND q.type IN ${REPLY_LINE_TYPES_SQL}
         )
       ))
       AND NOT (m.msgid IS NOT NULL AND m.type IN ${REPLY_LINE_TYPES_SQL} AND EXISTS (
         SELECT 1 FROM messages r INDEXED BY idx_messages_reply_root
          WHERE r.buffer_id = @bufferId AND r.reply_root_msgid = m.msgid AND r.id >= @boundaryId
       ))
  )
`;
const bandDeleteStmt = db.prepare(BAND_DELETE_SQL);

export interface RetentionBatch {
  deleted: number;
  /** Below the ceiling is clear and the band is walked down to it. */
  done: boolean;
  /** A full batch of deletes; its time may grow or shrink the sweeper's pacing. */
  full: boolean;
  /** A band window of `limit` rows walked. A slow one may shrink the pacing; a
   *  cheap one may have deleted nothing, so it never grows it. */
  shrinkOnly?: boolean;
}

/**
 * One step, about `limit` rows: below the ceiling first, then one band window
 * per call. Every call makes progress, so the sweeper loops on `done`.
 */
export function deleteRetentionBatch(
  bufferId: number,
  boundaryId: number,
  ownerUserId: number,
  limit: number,
  visit: RetentionVisit,
): RetentionBatch {
  let below = 0;
  if (!visit.belowCeilingDone) {
    below = deleteBelowStmt.run(bufferId, visit.ceilingId, ownerUserId, limit).changes;
    if (below >= limit) return { deleted: below, done: false, full: true };
    visit.belowCeilingDone = true;
    // A short delete returns so one call costs one statement. An empty one goes
    // on into the band, or a tick whose budget the probes had spent would repeat
    // a statement that deletes nothing, every tick.
    if (below > 0) return { deleted: below, done: false, full: false };
  }
  // `limit` rows down from the walk, or the ceiling when fewer are left.
  const low = rowAtOffset(bufferId, visit.walkFrom, limit - 1);
  const last = low === undefined || low <= visit.ceilingId;
  const windowLow = last ? visit.ceilingId : low;
  const deleted = bandDeleteStmt.run({
    bufferId,
    walkFrom: visit.walkFrom,
    low: windowLow,
    ownerId: ownerUserId,
    boundaryId,
  }).changes;
  visit.walkFrom = windowLow;
  if (last) bandWalks.delete(bufferId);
  else bandWalks.set(bufferId, { walkFrom: windowLow, fromBoundary: visit.fromBoundary });
  return { deleted, done: last, full: false, shrinkOnly: true };
}

export function listUserIds(): number[] {
  return (db.prepare(`SELECT id FROM users`).all() as Array<{ id: number }>).map((r) => r.id);
}

// Per-user low-water marks (userId → cutoff ISO of the last completed sweep),
// one JSON map in app_meta. Without them every pass re-walks permanently
// retained entries (bookmarked noise, event_hours=0 backlogs); persisted so a
// restart does not re-pay that. Noise un-bookmarked below its owner's cursor
// is not revisited; the line cap reaps it.
const NOISE_CURSOR_KEY = 'retention_noise_cursors';

// Hydrated from app_meta on first use; every write goes through persistCursors.
// maxCursorIso is the insert path's early-out and must be the largest cursor:
// only a time at or above every cursor proves a row is not below its owner's.
let noiseCursors: Map<number, string> | null = null;
let maxCursorIso: string | null = null;

function loadNoiseCursors(): Map<number, string> {
  if (noiseCursors !== null) return noiseCursors;
  noiseCursors = new Map();
  const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(NOISE_CURSOR_KEY) as
    | { value: string }
    | undefined;
  if (row) {
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (parsed && typeof parsed === 'object') {
        // Only string values: a corrupted blob must degrade to a sweep from the
        // beginning, not a non-string SQL bind that throws every tick.
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string') noiseCursors.set(Number(k), v);
        }
      }
    } catch {
      /* unparseable = never swept */
    }
  }
  recomputeMaxCursor();
  return noiseCursors;
}

function recomputeMaxCursor(): void {
  maxCursorIso = null;
  for (const v of noiseCursors?.values() ?? []) {
    if (maxCursorIso === null || v > maxCursorIso) maxCursorIso = v;
  }
}

function persistCursors(): void {
  const map = loadNoiseCursors();
  const obj: Record<string, string> = {};
  for (const [k, v] of map) obj[String(k)] = v;
  db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(NOISE_CURSOR_KEY, JSON.stringify(obj));
  recomputeMaxCursor();
}

/** '' means never swept; it compares below every ISO timestamp. */
export function getNoiseCursor(userId: number): string {
  return loadNoiseCursors().get(userId) ?? '';
}

export function setNoiseCursor(userId: number, cutoffIso: string): void {
  loadNoiseCursors().set(userId, cutoffIso);
  persistCursors();
}

/**
 * Compare-and-advance: an insert-side rewind (noteNoiseInsert) can land during
 * the pass's awaits, and a blind write would skip the rows it rewound for.
 */
export function advanceNoiseCursor(userId: number, fromIso: string, toIso: string): void {
  if (getNoiseCursor(userId) !== fromIso) return;
  setNoiseCursor(userId, toIso);
}

/** For data import, whose bulk inserts bypass insertMessage's rewind. */
export function clearNoiseCursorForUser(userId: number): void {
  const map = loadNoiseCursors();
  if (map.delete(userId)) persistCursors();
}

/**
 * Stored times can lie in the past (server-time tags, bouncer replay), so a
 * noise row can land below its owner's cursor; rewinding to the row's time
 * puts it in the next pass's window.
 */
export function noteNoiseInsert(bufferId: number, timeIso: string): void {
  loadNoiseCursors();
  if (maxCursorIso === null || timeIso >= maxCursorIso) return;
  const ownerId = bufferOwnerId(bufferId);
  if (ownerId === undefined) return;
  const cursor = getNoiseCursor(ownerId);
  if (cursor !== '' && timeIso < cursor) setNoiseCursor(ownerId, timeIso);
}

// INDEXED BY: nothing runs ANALYZE, and without it the planner drives from
// buffers(user_id). SQLite also refuses to prepare it once the partial index
// stops covering EARLY_PRUNE_TYPES, failing the boot instead of scanning.
// `time < ?` compares the stored ISO-8601 strings lexicographically. The
// bookmark exemption must be in the SELECT: an exempt candidate would make a
// batch of survivors read as progress forever.
const noiseDeleteStmt = db.prepare(`
  DELETE FROM messages WHERE id IN (
    SELECT m.id FROM messages m INDEXED BY idx_messages_noise_time
     JOIN buffers b ON b.id = m.buffer_id
     WHERE m.type IN (${EARLY_PRUNE_TYPES_SQL})
       AND m.time >= ?
       AND m.time < ?
       AND b.user_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM user_bookmarks ub
          WHERE ub.user_id = ? AND ub.message_id = m.id
       )
     LIMIT ?
  )
`);

// Deleting a whole buffer is the policy-driven exception to deleteBuffer's
// "only when no history" contract (db/buffers.ts). Every rule is enforced in
// the statements, not sampled at listing: the drain yields between batches,
// and a buffer can be reopened or bookmarked meanwhile. julianday compares
// both the SQLite datetime the close path writes and the ISO stamps of imports.
// Messages drain in batches before the row goes: one cascading delete would
// fire the FTS trigger per row synchronously on the shared connection.

// The bookmark exclusion is a non-correlated subquery driven from the user's
// bookmarks, not a probe over each candidate buffer's rows.
const GC_AGE = `julianday(closed_at) < julianday('now') - ?`;
const GC_BOOKMARKED_BUFFERS = `
  SELECT m.buffer_id FROM user_bookmarks ub JOIN messages m ON m.id = ub.message_id
   WHERE ub.user_id = ? AND m.buffer_id IS NOT NULL`;

// A closed buffer a merge is still draining into (#1307) is not collected: the
// delete would cascade to rows not yet arrived, and the bookmark exclusion
// cannot see a bookmark among them.
const GC_NOT_DRAINED_INTO = `NOT EXISTS (SELECT 1 FROM buffers d WHERE d.merged_into = buffers.id)`;

const gcEligibleStmt = db.prepare(`
  SELECT id FROM buffers
   WHERE user_id = ? AND state = 'closed' AND closed_at IS NOT NULL
     AND kind NOT IN ('server', 'system') AND autojoin = 0
     AND ${GC_AGE}
     AND id NOT IN (${GC_BOOKMARKED_BUFFERS})
     AND ${GC_NOT_DRAINED_INTO}
   LIMIT ?
`);

export function listGcEligibleBuffers(userId: number, days: number, limit: number): number[] {
  return (gcEligibleStmt.all(userId, days, userId, limit) as Array<{ id: number }>).map(
    (r) => r.id,
  );
}

const drainBufferStmt = db.prepare(`
  DELETE FROM messages WHERE id IN (
    SELECT m.id FROM messages m
      JOIN buffers b ON b.id = m.buffer_id
     WHERE m.buffer_id = ? AND b.state = 'closed' AND ${GC_AGE.replace('closed_at', 'b.closed_at')}
       AND NOT EXISTS (
         SELECT 1 FROM user_bookmarks ub WHERE ub.user_id = ? AND ub.message_id = m.id
       )
     LIMIT ?
  )
`);

/** A return below `limit` means nothing more may go this pass: the buffer is
 *  empty, reopened, or a bookmark protects a row. */
export function drainBufferBatch(
  userId: number,
  bufferId: number,
  days: number,
  limit: number,
): number {
  return drainBufferStmt.run(bufferId, days, userId, limit).changes;
}

const gcDeleteStmt = db.prepare(`
  DELETE FROM buffers
   WHERE id = ? AND user_id = ? AND state = 'closed' AND ${GC_AGE}
     AND NOT EXISTS (SELECT 1 FROM messages WHERE buffer_id = buffers.id)
     AND ${GC_NOT_DRAINED_INTO}
`);

/** Returns false and deletes nothing if the buffer was reopened, re-closed
 *  too recently, or still holds rows (a mid-drain bookmark). */
export function gcDeleteClosedBuffer(userId: number, bufferId: number, days: number): boolean {
  return gcDeleteStmt.run(bufferId, userId, days).changes > 0;
}

// The sweeper skips ticks while an import runs: buffers commit (with archive
// closed_at values, possibly years old) before their messages, so GC would
// collect a half-imported buffer.
let importsInFlight = 0;
export function beginImport(): void {
  importsInFlight++;
}
export function endImport(): void {
  importsInFlight = Math.max(0, importsInFlight - 1);
}
export function importInProgress(): boolean {
  return importsInFlight > 0;
}

/** Deletes within [sinceIso, cutoffIso). A return below `limit` means this
 *  user's window is done. */
export function deleteNoiseBatch(
  userId: number,
  sinceIso: string,
  cutoffIso: string,
  limit: number,
): number {
  return noiseDeleteStmt.run(sinceIso, cutoffIso, userId, userId, limit).changes;
}
