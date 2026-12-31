// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Background prune loop for history retention (lurker-dev/RETENTION_PLAN.md §3.3).
// A self-rescheduling setTimeout chain. The shared better-sqlite3 connection is
// synchronous, so each tick works in small statements with a setImmediate yield between them.

import {
  takeDirtyBuffers,
  markBufferDirty,
  seedAllBuffersDirty,
  seedUserBuffersDirty,
  bufferOwnerId,
  retentionBoundaryId,
  deleteRetentionBatch,
  newRetentionVisit,
  restartBandWalk,
  dropBandWalk,
  resetBandWalksForTests,
  listUserIds,
  deleteNoiseBatch,
  getNoiseCursor,
  advanceNoiseCursor,
  listGcEligibleBuffers,
  drainBufferBatch,
  gcDeleteClosedBuffer,
  importInProgress,
} from '../db/retention.js';
import { listInflightJobs } from '../db/dataExports.js';
import {
  effectiveRetentionLines,
  userRetentionLines,
  effectiveEventRetentionHours,
  effectiveClosedBufferDays,
} from './retentionLimits.js';
import settingsService from './settingsService.js';
import * as systemLog from './systemLog.js';
import { noteSyncWork } from './syncWork.js';

export interface RetentionSweepOptions {
  /** Ceiling on rows per DELETE statement; the size used adapts between `minBatchRows` and this. */
  batchRows: number;
  /** Floor for the adapted size, and where a cold process starts. */
  minBatchRows: number;
  /** How long one full batch may block the event loop before the size is halved.
   *  Infinity pins the size at `batchRows`. */
  targetStatementMs: number;
  /** Total time a tick may spend inside synchronous statements. Infinity disables it. */
  maxTickMs: number;
  /** Bounded statements (boundary probes + delete batches) a single tick may spend. */
  maxBatchesPerTick: number;
  /** Delay before the next tick when this one finished its whole backlog. */
  idleDelayMs: number;
  /** Delay when the tick ran out of budget with work left. */
  busyDelayMs: number;
  /** Interval of the per-user pass (noise clock and closed-buffer GC). Infinity
   *  disables both; 0 runs them every tick. */
  noiseIntervalMs: number;
}

export const RETENTION_SWEEP_DEFAULTS: RetentionSweepOptions = {
  batchRows: 500,
  minBatchRows: 25,
  // Per statement, not per tick. Far below the IRC ping timeout (5 minutes, #1146).
  targetStatementMs: 50,
  maxTickMs: 1000,
  maxBatchesPerTick: 20,
  idleDelayMs: 60 * 1000,
  busyDelayMs: 5 * 1000,
  noiseIntervalMs: 60 * 60 * 1000,
};

export interface RetentionTickResult {
  buffersExamined: number;
  rowsDeleted: number;
  noiseRowsDeleted: number;
  buffersCollected: number;
  gcRowsDeleted: number;
  /** Work remained when the tick's budget ran out. */
  backlog: boolean;
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

// A full-size delete cascading into the FTS triggers can block the loop for
// ~800ms on a large database, so the batch size adapts to measured statement
// time, carried across ticks. 0 means nothing measured yet: start at the floor.
const UNMEASURED = 0;
let adaptedBatchRows = UNMEASURED;

export function resetSweepPacingForTests(): void {
  adaptedBatchRows = UNMEASURED;
  resetBandWalksForTests();
}

function pacedBatchRows(opts: RetentionSweepOptions): number {
  // The ceiling wins over a floor above it. Never 0: a zero-row delete is not
  // recognised as a short batch.
  const floor = Math.max(1, Math.min(opts.minBatchRows, opts.batchRows));
  return Math.max(floor, Math.min(opts.batchRows, adaptedBatchRows));
}

function measure<T>(run: () => T): { value: T; ms: number } {
  const started = performance.now();
  try {
    const value = run();
    return { value, ms: performance.now() - started };
  } finally {
    // In a finally: a statement that waits out the lock budget and throws is
    // the longest stall of all.
    noteSyncWork('retention sweep', performance.now() - started);
  }
}

/**
 * Feeds one row-limited statement's cost into the batch size. Only for
 * statements whose cost scales with `rows`: a fast boundary probe or GC listing
 * says nothing about delete cost and must not grow the batch.
 */
function adaptToStatement(
  opts: RetentionSweepOptions,
  ms: number,
  full: boolean,
  shrinkOnly = false,
): void {
  // A statement sized by the batch but not bound by its deletes (a band
  // window): an overrun still says the size is too big.
  if (shrinkOnly && !full) {
    if (ms > opts.targetStatementMs) {
      adaptedBatchRows = Math.floor(pacedBatchRows(opts) / 2);
    }
    return;
  }
  // Only a full batch says anything about per-row cost. A short deleteNoiseBatch
  // scans the whole [since, cutoff) range of idx_messages_noise_time, which has
  // no user_id, so it is slow at any batch size.
  if (!full) return;
  const current = pacedBatchRows(opts);
  if (ms > opts.targetStatementMs) {
    adaptedBatchRows = Math.floor(current / 2);
  } else if (ms < opts.targetStatementMs / 2) {
    adaptedBatchRows = Math.max(current + 1, Math.ceil(current * 1.25));
  }
}

let lastNoiseSweepMs = 0;
let noisePendingUsers: number[] | null = null;
// A settings change during a pass requests another right after it; completion
// would otherwise overwrite the listener's -Infinity with Date.now().
let passRerunRequested = false;

/** One sweep over the dirty buffers plus, when due, the hourly per-user pass. */
export async function runRetentionTick(
  opts: RetentionSweepOptions = RETENTION_SWEEP_DEFAULTS,
): Promise<RetentionTickResult> {
  const result: RetentionTickResult = {
    buffersExamined: 0,
    rowsDeleted: 0,
    noiseRowsDeleted: 0,
    buffersCollected: 0,
    gcRowsDeleted: 0,
    backlog: false,
  };

  // A with-history export pages messages by ascending id with no snapshot
  // isolation; deleting ahead of its cursor would hole the archive. Skip the
  // tick; the dirty set is untouched.
  if (listInflightJobs().length > 0) return result;
  // An import commits buffers before their messages; GC would collect a
  // half-imported buffer.
  if (importInProgress()) return result;

  const capByUser = new Map<number, number>();
  let batchesSpent = 0;
  // Time inside statements, not wall-clock: the awaits between them must not count.
  let syncMsSpent = 0;
  const outOfBudget = (): boolean =>
    batchesSpent >= opts.maxBatchesPerTick || syncMsSpent >= opts.maxTickMs;
  // Charges the tick without adapting the batch size.
  const charge = <T>(run: () => T): T => {
    const { value, ms } = measure(run);
    syncMsSpent += ms;
    batchesSpent++;
    return value;
  };
  // Charges the tick and sizes the next batch. `full` says whether the LIMIT is
  // what stopped the statement.
  const chargeFull = <T extends { full: boolean; shrinkOnly?: boolean }>(run: () => T): T => {
    const { value, ms } = measure(run);
    syncMsSpent += ms;
    batchesSpent++;
    adaptToStatement(opts, ms, value.full, value.shrinkOnly);
    return value;
  };
  const chargeSized = (rows: number, run: () => number): number =>
    chargeFull(() => {
      const deleted = run();
      return { deleted, full: deleted >= rows };
    }).deleted;

  const pending = takeDirtyBuffers();
  for (let i = 0; i < pending.length; i++) {
    const bufferId = pending[i];
    try {
      if (outOfBudget()) {
        markBufferDirty(bufferId);
        result.backlog = true;
        continue;
      }
      // Yield before the buffer's first statement so no skip path chains
      // synchronous work across buffers.
      await yieldToLoop();
      const ownerId = bufferOwnerId(bufferId);
      if (ownerId === undefined) {
        dropBandWalk(bufferId); // buffer deleted; cascade got the rows
        continue;
      }
      let globalLines = capByUser.get(ownerId);
      if (globalLines === undefined) {
        globalLines = userRetentionLines(ownerId);
        capByUser.set(ownerId, globalLines);
      }
      const cap = effectiveRetentionLines(ownerId, bufferId, globalLines);
      result.buffersExamined++;
      if (cap <= 0) {
        dropBandWalk(bufferId); // unlimited
        continue;
      }

      // The OFFSET walk is O(cap) index entries, so it is charged like a delete batch.
      const boundaryId = charge(() => retentionBoundaryId(bufferId, cap));
      if (boundaryId === undefined) {
        dropBandWalk(bufferId); // within cap
        continue;
      }
      // Reply threads keep lines below the boundary, but never below the ceiling
      // this finds. A second O(cap) walk, so yield first.
      await yieldToLoop();
      const visit = charge(() => newRetentionVisit(bufferId, boundaryId, cap));

      // do/while: the O(cap) probe can spend the whole budget alone, and a pre-test
      // loop would then repeat it every busyDelayMs while deleting nothing. Keying
      // the re-mark on the budget instead of `batch.done` livelocks a small budget.
      let tailDone = false;
      do {
        // Yield first so the probe and the delete are not one unbroken block.
        await yieldToLoop();
        // A merge may have taken this buffer during the yield (#1307).
        if (bufferOwnerId(bufferId) === undefined) {
          dropBandWalk(bufferId);
          tailDone = true;
          break;
        }
        const rows = pacedBatchRows(opts);
        const batch = chargeFull(() =>
          deleteRetentionBatch(bufferId, boundaryId, ownerId, rows, visit),
        );
        result.rowsDeleted += batch.deleted;
        if (batch.done) {
          // A walk begun under an earlier boundary never looked at the rows the
          // boundary has since moved over: walk again from the top.
          if (visit.fromBoundary !== boundaryId) {
            restartBandWalk(visit, boundaryId);
            continue;
          }
          tailDone = true; // what is left below the boundary is spared
          break;
        }
      } while (!outOfBudget());
      if (!tailDone) {
        markBufferDirty(bufferId);
        result.backlog = true;
      }
    } catch (err) {
      // Re-mark the in-flight buffer and the remainder so a transient error
      // (e.g. SQLITE_BUSY) does not drop them from tracking.
      for (let j = i; j < pending.length; j++) markBufferDirty(pending[j]);
      throw err;
    }
  }

  // Hourly per-user pass. Quiet and closed buffers age out here without ever
  // being dirty. The user queue persists across ticks; a step that returns false
  // keeps its user at the head.

  // Each user's walk starts at their persisted low-water cursor, so a pass costs
  // O(rows aged since the last pass).
  const noiseStep = async (userId: number): Promise<boolean> => {
    const hours = effectiveEventRetentionHours(userId);
    if (hours <= 0) return true; // noise clock off for this user
    const cutoffIso = new Date(Date.now() - hours * 3_600_000).toISOString();
    const sinceIso = getNoiseCursor(userId);
    if (sinceIso >= cutoffIso) return true;
    // do/while: a user whose turn begins on an exhausted budget must still
    // delete one batch, or never progresses.
    do {
      await yieldToLoop();
      const rows = pacedBatchRows(opts);
      const deleted = chargeSized(rows, () => deleteNoiseBatch(userId, sinceIso, cutoffIso, rows));
      result.noiseRowsDeleted += deleted;
      if (deleted < rows) {
        // Compare-and-advance: an insert-side rewind can land during the awaits,
        // and this pass's window never covered it.
        advanceNoiseCursor(userId, sinceIso, cutoffIso);
        return true;
      }
    } while (!outOfBudget());
    return false;
  };

  // Closed-buffer GC (lurker-dev/RETENTION_PLAN.md §4.5). Drain rows in batches,
  // then drop the row: one cascading DELETE would fire the FTS trigger per row.
  // The listing, first drain batch and row delete run even on an exhausted
  // budget, or a small budget would never reach a drain.
  const GC_LIST_LIMIT = 50;
  const gcStep = async (userId: number): Promise<boolean> => {
    for (;;) {
      const days = effectiveClosedBufferDays(userId);
      if (days <= 0) return true; // GC off for this user
      const eligible = charge(() => listGcEligibleBuffers(userId, days, GC_LIST_LIMIT));
      if (eligible.length === 0) return true;
      for (const bufferId of eligible) {
        const daysNow = effectiveClosedBufferDays(userId);
        if (daysNow <= 0) return true; // turned off mid-tick
        let drained = false;
        do {
          await yieldToLoop();
          const rows = pacedBatchRows(opts);
          const deleted = chargeSized(rows, () =>
            drainBufferBatch(userId, bufferId, daysNow, rows),
          );
          result.gcRowsDeleted += deleted;
          if (deleted < rows) {
            drained = true; // empty, or refused below
            break;
          }
        } while (!outOfBudget());
        if (!drained) return false;
        if (charge(() => gcDeleteClosedBuffer(userId, bufferId, daysNow))) {
          result.buffersCollected++;
          dropBandWalk(bufferId);
        }
        // A refusal (reopened, re-closed, bookmarked) is left for the next pass.
        if (outOfBudget()) return false;
      }
      if (eligible.length < GC_LIST_LIMIT) return true;
    }
  };

  if (noisePendingUsers !== null || Date.now() - lastNoiseSweepMs >= opts.noiseIntervalMs) {
    if (noisePendingUsers === null) noisePendingUsers = listUserIds();
    while (noisePendingUsers.length > 0 && !outOfBudget()) {
      const userId = noisePendingUsers[0];
      if (!(await noiseStep(userId))) break;
      // noiseStep can finish on the statement that spent the budget; gcStep's
      // guaranteed statements would then overrun maxTickMs.
      if (outOfBudget()) break;
      if (!(await gcStep(userId))) break;
      noisePendingUsers.shift();
      for (const cb of userPassListeners) {
        try {
          cb(userId);
        } catch (err) {
          console.warn('[lurker] retention pass listener failed:', (err as Error).message);
        }
      }
    }
    if (noisePendingUsers.length === 0) {
      noisePendingUsers = null;
      lastNoiseSweepMs = passRerunRequested ? -Infinity : Date.now();
      passRerunRequested = false;
    } else {
      result.backlog = true;
    }
  }

  return result;
}

// Fired when a user's hourly pass ends: it may have left derived state with
// nothing to point at (IrcConnection.pruneAbsentMetadata).
const userPassListeners = new Set<(userId: number) => void>();

export function onRetentionUserPass(cb: (userId: number) => void): () => void {
  userPassListeners.add(cb);
  return () => {
    userPassListeners.delete(cb);
  };
}

let settingsListenerWired = false;

/** Without this a lowered line cap waits for the buffer's next insert or a restart. Idempotent. */
export function wireRetentionSettingsListener(): void {
  if (settingsListenerWired) return;
  settingsListenerWired = true;
  settingsService.on('event', ({ userId, changes }) => {
    if (Object.prototype.hasOwnProperty.call(changes, 'data.retention.lines')) {
      seedUserBuffersDirty(userId);
    }
    if (
      Object.prototype.hasOwnProperty.call(changes, 'data.retention.event_hours') ||
      Object.prototype.hasOwnProperty.call(changes, 'data.retention.closed_buffer_days')
    ) {
      // -Infinity is due under any interval. A pass in flight may already be past
      // this user, so re-queue them.
      lastNoiseSweepMs = -Infinity;
      if (noisePendingUsers !== null) {
        passRerunRequested = true;
        if (!noisePendingUsers.includes(userId)) noisePendingUsers.push(userId);
      }
    }
  });
}

let started = false;

export function startRetentionSweeper(
  opts: RetentionSweepOptions = RETENTION_SWEEP_DEFAULTS,
): void {
  if (started) return;
  started = true;
  seedAllBuffersDirty();
  wireRetentionSettingsListener();
  let consecutiveFailures = 0;
  const schedule = (delayMs: number) => {
    setTimeout(() => void tick(), delayMs).unref();
  };
  const tick = async () => {
    try {
      const r = await runRetentionTick(opts);
      consecutiveFailures = 0;
      schedule(r.backlog ? opts.busyDelayMs : opts.idleDelayMs);
    } catch (err) {
      consecutiveFailures++;
      console.warn('[lurker] retention sweep failed:', (err as Error).message);
      if (consecutiveFailures >= 3) {
        systemLog.log({
          level: 'error',
          scope: 'server',
          text:
            'Retention sweeping stopped after 3 consecutive failures; history is ' +
            'no longer being pruned. Restart the server to resume.',
        });
        return;
      }
      schedule(opts.idleDelayMs);
    }
  };
  schedule(opts.idleDelayMs);
}
