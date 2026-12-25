// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A counting semaphore with a bounded queue and a wait deadline.

interface Waiter {
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (got: boolean) => void;
}

export interface SlotPoolConfig {
  size: number;
  maxQueued: number;
  waitMs: number;
}

export class SlotPool {
  private taken = 0;
  private waiters: Waiter[] = [];

  constructor(private readonly cfg: SlotPoolConfig) {}

  get inFlight(): number {
    return this.taken;
  }

  get queued(): number {
    return this.waiters.length;
  }

  /**
   * Resolves false when the queue is full or the wait times out. False means busy, not that
   * the work is impossible: callers must not cache a verdict derived from it.
   */
  async acquire(): Promise<boolean> {
    if (this.taken < this.cfg.size) {
      this.taken++;
      return true;
    }
    if (this.waiters.length >= this.cfg.maxQueued) return false;

    return await new Promise<boolean>((resolve) => {
      const waiter: Waiter = {
        settled: false,
        resolve,
        timer: setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          const at = this.waiters.indexOf(waiter);
          if (at !== -1) this.waiters.splice(at, 1);
          // No decrement: this caller never held a slot.
          resolve(false);
        }, this.cfg.waitMs),
      };
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  /**
   * With a waiter queued, the slot passes straight to it with no decrement, so a new caller
   * cannot take it synchronously before the woken waiter's microtask runs.
   */
  release(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift() as Waiter;
      // A timed-out waiter given the slot would never release it, shrinking the pool.
      if (waiter.settled) continue;
      waiter.settled = true;
      clearTimeout(waiter.timer);
      waiter.resolve(true);
      return;
    }
    this.taken--;
  }
}
