// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Spaces outbound IRC connects so a restart does not flood one network with
// registrations from one IP (#236). A rate limiter, not a concurrency pool: a
// connect's completion is never awaited, so an in-flight cap would leak slots.

import { envInt } from '../../utils/envInt.js';
import { parseTruthyEnv } from '../../utils/truthyEnv.js';

export interface ConnectSchedulerOptions {
  // Minimum spacing between two launches to the same destination host.
  perHostMs?: number;
  // Random extra wait in [0, jitterMs) on each per-host gate, so a herd that
  // arrived together does not launch together again.
  jitterMs?: number;
  // Minimum spacing between any two launches, whatever the host: caps the TLS
  // handshake burst on a cold start.
  globalMs?: number;
  // Every task runs inline, synchronously, on schedule().
  disabled?: boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  // In [0, 1).
  random?: () => number;
}

interface Task {
  hostKey: string;
  run: () => void;
}

export class ConnectScheduler {
  private readonly perHostMs: number;
  private readonly jitterMs: number;
  private readonly globalMs: number;
  private readonly disabled: boolean;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly random: () => number;

  private readonly queue: Task[] = [];
  // Earliest timestamp a launch to this host is allowed (last launch + gate).
  private readonly hostNextAt = new Map<string, number>();
  // Earliest timestamp any launch is allowed (last launch + global floor).
  private globalNextAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: ConnectSchedulerOptions = {}) {
    this.perHostMs = opts.perHostMs ?? 0;
    this.jitterMs = opts.jitterMs ?? 0;
    this.globalMs = opts.globalMs ?? 0;
    this.disabled = opts.disabled ?? false;
    this.now = opts.now ?? (() => Date.now());
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h));
    this.random = opts.random ?? (() => Math.random());
  }

  static fromEnv(): ConnectScheduler {
    return new ConnectScheduler({
      perHostMs: envInt('LURKER_CONNECT_THROTTLE_PER_HOST_MS', 2000),
      jitterMs: envInt('LURKER_CONNECT_THROTTLE_JITTER_MS', 2000),
      globalMs: envInt('LURKER_CONNECT_THROTTLE_GLOBAL_MS', 150),
      disabled: parseTruthyEnv(process.env.LURKER_CONNECT_THROTTLE_DISABLED),
    });
  }

  // The task revalidates itself: the connection may be torn down before its
  // slot comes up.
  schedule(host: string, run: () => void): void {
    if (this.disabled) {
      run();
      return;
    }
    const hostKey = (host || '').trim().toLowerCase();
    const pendingForHost = this.queue.reduce((n, t) => (t.hostKey === hostKey ? n + 1 : n), 0);
    this.queue.push({ hostKey, run });
    if (pendingForHost === 1) {
      // Logged when a host's second connect queues, not for each one after.
      console.log(
        `[connect-scheduler] staggering outbound connects to ${hostKey || '(unknown)'} ` +
          `to avoid a registration flood`,
      );
    }
    this.schedulePump();
  }

  pendingCount(): number {
    return this.queue.length;
  }

  // Called on shutdown, where queued launches would otherwise fire against
  // torn-down connections.
  reset(): void {
    this.queue.length = 0;
    this.hostNextAt.clear();
    this.globalNextAt = 0;
    if (this.timer != null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  // Recomputes from scratch, so a connect to a fresh host is not stranded behind
  // another host's later gate.
  private schedulePump(): void {
    if (this.timer != null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.queue.length === 0) return;
    const now = this.now();
    let soonest = Infinity;
    for (const task of this.queue) {
      const at = Math.max(this.globalNextAt, this.hostNextAt.get(task.hostKey) ?? 0);
      if (at < soonest) soonest = at;
      if (soonest <= now) break;
    }
    const delay = Math.max(0, soonest - now);
    this.timer = this.setTimer(() => this.pump(), delay);
  }

  private pump(): void {
    this.timer = null;
    if (this.queue.length === 0) return;
    const now = this.now();
    // FIFO among ready tasks: keeps same-host launches in order and is fair
    // across users.
    let pickIdx = -1;
    for (let i = 0; i < this.queue.length; i++) {
      const at = Math.max(this.globalNextAt, this.hostNextAt.get(this.queue[i].hostKey) ?? 0);
      if (at <= now) {
        pickIdx = i;
        break;
      }
    }
    if (pickIdx >= 0) {
      const [task] = this.queue.splice(pickIdx, 1);
      this.launch(task, now);
    }
    this.schedulePump();
  }

  private launch(task: Task, now: number): void {
    const jitter = this.jitterMs > 0 ? Math.floor(this.random() * this.jitterMs) : 0;
    this.hostNextAt.set(task.hostKey, now + this.perHostMs + jitter);
    this.globalNextAt = now + this.globalMs;
    try {
      task.run();
    } catch (err) {
      console.error('[connect-scheduler] launch task threw', err);
    }
  }
}

const connectScheduler = ConnectScheduler.fromEnv();
export default connectScheduler;
