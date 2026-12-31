// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Event-loop stall detector: a blocked loop answers no IRC PINGs, so a long enough stall gets the client dropped.
// Uses the native delay histogram: a JS timer is delayed by the block it
// measures and under-reports the worst stalls.
// Console-only: a stall is when SQLite is busy, so this never writes to the DB.

import { monitorEventLoopDelay } from 'node:perf_hooks';
import { envInt } from '../utils/envInt.js';
import { parseTruthyEnv } from '../utils/truthyEnv.js';

let timer: ReturnType<typeof setInterval> | null = null;
let histogram: ReturnType<typeof monitorEventLoopDelay> | null = null;

// warnMs: delays below it are scheduler jitter. context is sampled at the poll,
// just after the stall it describes; null or empty appends nothing. onStall
// gets every stall the console line reports, with the same context.
export function startEventLoopMonitor(
  opts: {
    intervalMs?: number;
    warnMs?: number;
    context?: () => string | null;
    onStall?: (ms: number, context: string | null) => void;
  } = {},
): void {
  if (parseTruthyEnv(process.env.LURKER_EVENT_LOOP_MONITOR_DISABLED)) return;
  if (timer) return;
  // Floored so a misconfigured 0 cannot become a setInterval(0) hot loop.
  const intervalMs = Math.max(
    100,
    opts.intervalMs ?? envInt('LURKER_EVENT_LOOP_MONITOR_INTERVAL_MS', 1000),
  );
  const warnMs = opts.warnMs ?? envInt('LURKER_EVENT_LOOP_MONITOR_WARN_MS', 500);
  histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const h = histogram;
  timer = setInterval(() => {
    // Worst delay in this window, in nanoseconds.
    const maxMs = Math.round(h.max / 1e6);
    h.reset();
    if (maxMs >= warnMs) {
      let context = '';
      if (opts.context) {
        try {
          const c = opts.context();
          if (c) context = `; ${c}`;
        } catch (_) {
          /* a throwing context callback must not break the monitor */
        }
      }
      console.warn(
        `[event-loop] stalled ~${maxMs}ms — synchronous work blocked socket I/O ` +
          `(IRC servers drop a client silent for a few minutes; watch for a reconnect burst near this line)` +
          context,
      );
      try {
        opts.onStall?.(maxMs, context ? context.slice(2) : null);
      } catch (_) {
        /* thrown from a timer it would be an uncaughtException: the monitor must not end the process */
      }
    }
  }, intervalMs);
  timer.unref();
}

export function stopEventLoopMonitor(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (histogram) {
    histogram.disable();
    histogram = null;
  }
}
