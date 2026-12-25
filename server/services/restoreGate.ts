// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Cross-connection cap on the channel-state refresh after an engine re-attach:
// N connections refreshing at once stall the event loop on their 353/366
// replies (#842). A counting semaphore with a FIFO wait queue.
//
// A turn is one step (one channel's NAMES/TOPIC/MODE), not a connection's whole
// walk, so steps round-robin and a slow server holds a slot for one step only.
//
// The WHO a NAMES reply triggers is outside the turn: irc-framework serialises
// WHOs behind their 315 and never recovers from a lost one, so holding a turn
// for it would cost a deadline wait per remaining channel.
//
// utils/slotPool does not fit: it grants asynchronously and a queued waiter
// cannot be dropped, which every abort path here needs.

import { envInt } from '../utils/envInt.js';

const DEFAULT_CONCURRENCY = 4;
const DESCRIBE_MAX = 6;

export interface RestoreSlot {
  // `run` fires once when a slot is free, synchronously inside start() while
  // the gate is under its cap. A slot released before its turn never starts.
  start(run: () => void): void;
  // Gives the turn back, or leaves the queue. Idempotent.
  release(): void;
}

export interface RestoreGateOptions {
  // Steps in flight at once; 0 or non-finite = no cap. Read on every decision.
  concurrency?: () => number;
  now?: () => number;
}

interface Entry {
  id: number;
  describe: () => string;
  run: (() => void) | null;
  released: boolean;
  // Still queued when a grant pass ended; what the drained log counts.
  waited: boolean;
}

export class RestoreGate {
  private readonly cap: () => number;
  private readonly now: () => number;
  private readonly waiting: Entry[] = [];
  private readonly active = new Map<number, Entry>();
  private nextId = 1;
  private pumping = false;
  // Set from the first step that has to wait until every step is done, so the
  // burst logs one line at each end.
  private burst: { since: number; queued: number } | null = null;

  constructor(opts: RestoreGateOptions = {}) {
    this.cap =
      opts.concurrency ?? (() => envInt('LURKER_RESTORE_CONCURRENCY', DEFAULT_CONCURRENCY));
    this.now = opts.now ?? (() => Date.now());
  }

  // Two-phase so the caller holds the handle before anything runs: start() may
  // grant synchronously and the step may release its slot straight away.
  reserve(describe: () => string): RestoreSlot {
    const entry: Entry = {
      id: this.nextId++,
      describe,
      run: null,
      released: false,
      waited: false,
    };
    return {
      start: (run) => {
        if (entry.released || entry.run) return;
        entry.run = run;
        this.waiting.push(entry);
        this.pump();
      },
      release: () => this.release(entry),
    };
  }

  activeCount(): number {
    return this.active.size;
  }

  waitingCount(): number {
    return this.waiting.length;
  }

  // For the [event-loop] stall line; null when idle. The monitor samples this
  // after the stall it reports, so it names the steps in flight just after.
  describeInFlight(): string | null {
    if (this.active.size === 0 && this.waiting.length === 0) return null;
    const names: string[] = [];
    for (const entry of this.active.values()) {
      if (names.length >= DESCRIBE_MAX) break;
      let label: string;
      try {
        label = entry.describe();
      } catch (_) {
        label = '?';
      }
      names.push(label);
    }
    const more = this.active.size - names.length;
    const list = names.length ? ` (${names.join(', ')}${more > 0 ? `, +${more} more` : ''})` : '';
    const waiting = this.waiting.length > 0 ? `; ${this.waiting.length} waiting` : '';
    return `re-attach channel-state refresh steps in flight: ${this.active.size}${list}${waiting}`;
  }

  // For shutdown only, before the connections detach: a detach's synchronous
  // 'close' releases its slot, which would grant the next queued step to a
  // connection about to detach, and its replies would replay to the next process.
  // Any other caller strands the queued steps and lifts the cap for those running.
  reset(): void {
    this.waiting.length = 0;
    this.active.clear();
    this.burst = null;
  }

  private limit(): number {
    const n = this.cap();
    return Number.isFinite(n) && n > 0 ? n : Infinity;
  }

  private release(entry: Entry): void {
    entry.released = true;
    const w = this.waiting.indexOf(entry);
    if (w >= 0) this.waiting.splice(w, 1);
    else if (!this.active.delete(entry.id)) return;
    this.pump();
  }

  // Re-entrant calls (a run() that reserves or releases synchronously) return
  // at once; the outer loop picks the change up. Burst bookkeeping runs after
  // the outer pass: a step enqueued and granted within it never waited.
  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.waiting.length > 0 && this.active.size < this.limit()) {
        const entry = this.waiting.shift()!;
        this.active.set(entry.id, entry);
        if (entry.waited && this.burst) this.burst.queued++;
        try {
          entry.run!();
        } catch (err) {
          // Keeping the slot of a start that threw would wedge every step behind it.
          console.error('[restore-gate] refresh step threw', err);
          this.active.delete(entry.id);
        }
      }
    } finally {
      this.pumping = false;
    }
    for (const entry of this.waiting) {
      if (entry.waited) continue;
      entry.waited = true;
      if (this.burst) continue;
      this.burst = { since: this.now(), queued: 0 };
      const n = this.active.size;
      console.log(
        `[restore-gate] ${n} channel-state refresh step${n === 1 ? '' : 's'} in flight after re-attach; ` +
          `the rest take turns (LURKER_RESTORE_CONCURRENCY=${this.limit()})`,
      );
    }
    this.noteIdle();
  }

  private noteIdle(): void {
    if (!this.burst || this.waiting.length > 0 || this.active.size > 0) return;
    const secs = ((this.now() - this.burst.since) / 1000).toFixed(1);
    const n = this.burst.queued;
    console.log(
      `[restore-gate] re-attach refreshes drained: ${n} step${n === 1 ? '' : 's'} waited for a turn, ` +
        `${secs}s since the cap was first hit`,
    );
    this.burst = null;
  }
}

const restoreGate = new RestoreGate();
export default restoreGate;
