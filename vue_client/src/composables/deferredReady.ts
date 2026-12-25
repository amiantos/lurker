// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { watch } from 'vue';

// Budget for a cold-start deep link: buffers and the socket come up
// asynchronously over the WS, and loadAround() no-ops while the socket is closed.
export const COLD_START_TIMEOUT_MS = 10000;

/**
 * Runs `act` once `ready()` first holds, or `onTimeout` after `timeoutMs`.
 * Returns a disposer. `ready` must read only reactive state: a getter over a
 * plain Map or a module-level variable never re-fires the watch.
 */
export function whenReady(
  ready: () => boolean,
  act: () => void,
  onTimeout?: () => void,
  timeoutMs: number = COLD_START_TIMEOUT_MS,
): () => void {
  if (ready()) {
    act();
    return () => {};
  }
  let done = false;
  // Watch the boolean itself: a fresh [a, b] array compares unequal every tick.
  const stop = watch(ready, (ok) => {
    if (!ok) return;
    cleanup();
    act();
  });
  const timer = setTimeout(() => {
    cleanup();
    onTimeout?.();
  }, timeoutMs);
  function cleanup(): void {
    if (done) return;
    done = true;
    stop();
    clearTimeout(timer);
  }
  return cleanup;
}
