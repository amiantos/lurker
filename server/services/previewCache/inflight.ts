// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The store bounds every remote cache backend shares: one process runs one
// backend, so one counter and one warning throttle.

/** Stores staged, hashing or mid-send. Module state, because the config is re-resolved. */
let storesInFlight = 0;
/** A backstop against a stalled remote, not a throughput knob. */
const MAX_STORES_IN_FLIGHT = 16;

/**
 * Null at the ceiling: declined, not queued, because a queue would bound the
 * sockets but not the staged files. The returned release is idempotent.
 */
export function tryAcquireStoreSlot(): (() => void) | null {
  if (storesInFlight >= MAX_STORES_IN_FLIGHT) return null;
  storesInFlight++;
  let settled = false;
  return (): void => {
    if (settled) return;
    settled = true;
    storesInFlight--;
  };
}

export function storesInFlightForTests(): number {
  return storesInFlight;
}

/**
 * A wrong secret or bucket passes config validation and then fails every store,
 * so the warning is throttled globally to once a minute, not per key.
 */
let lastWarnAt = 0;

/** The throttle is global, so one test's warning silences the next. */
export function resetWarnThrottleForTests(): void {
  lastWarnAt = 0;
}

export function warnOnce(message: string): void {
  const now = Date.now();
  if (now - lastWarnAt < 60_000) return;
  lastWarnAt = now;
  console.warn(`[preview-cache] ${message}`);
}
