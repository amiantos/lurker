// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The stdout record of engine re-attaches (#1069): one line per connection
// when its catch-up goes live, and one total per burst of them.
//
// A burst ends once none is open and none has started or ended for QUIET_MS,
// not as soon as none is open: the engine answers the CONNECTs one at a time,
// so a connection can be live before its neighbour's `attached` has been read.
// A catch-up open past STALE_MS stops holding the burst open: one that never
// closes would otherwise silence the totals for the life of the process.
// Elapsed time runs from the first `attached`, not the CONNECT: until the
// engine answers, it may be a dial rather than an attach.

export interface Reattach {
  networkId: number;
  detachedForMs: number;
  // Lines in the `attached` frame.
  replay: number;
  // Lines the engine reported lost, summed over every `gap` frame.
  dropped: number;
}

const QUIET_MS = 1000;
const STALE_MS = 10 * 60_000;
let quietMs = QUIET_MS;
let staleMs = STALE_MS;

interface Burst {
  since: number;
  until: number;
  // When a catch-up last started or ended; the quiet spell runs from here.
  stirred: number;
  // Catch-ups between `attached` and `live`, with when each started.
  open: Map<Reattach, number>;
  // Open past STALE_MS: still in this burst, but no longer holding it open.
  stale: Set<Reattach>;
  conns: number;
  replay: number;
  backlog: number;
  gaps: number;
}

let burst: Burst | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

export function reattachStarted(
  networkId: number,
  detachedForMs: number,
  replay: number,
): Reattach {
  const r: Reattach = { networkId, detachedForMs, replay, dropped: 0 };
  const now = Date.now();
  burst ??= {
    since: now,
    until: now,
    stirred: now,
    open: new Map(),
    stale: new Set(),
    conns: 0,
    replay: 0,
    backlog: 0,
    gaps: 0,
  };
  burst.open.set(r, now);
  burst.stirred = now;
  arm();
  return r;
}

export function reattachGap(r: Reattach, dropped: number): void {
  r.dropped += dropped;
}

export function reattachLive(r: Reattach, backlog: number): void {
  const gap = r.dropped > 0 ? `gap ${r.dropped} dropped` : 'gap none';
  console.log(
    `[engine] network ${r.networkId}: re-attached (away ${r.detachedForMs}ms, replay ${r.replay}, backlog ${backlog}, ${gap})`,
  );
  // Not in the current burst: it went stale and its burst was already totalled.
  if (!burst || !(burst.open.delete(r) || burst.stale.delete(r))) return;
  burst.until = burst.stirred = Date.now();
  burst.conns++;
  burst.replay += r.replay;
  burst.backlog += backlog;
  if (r.dropped > 0) burst.gaps++;
}

// The catch-up ended without `live`: the socket closed, or another attach or
// dial replaced it.
export function reattachAbandoned(r: Reattach): void {
  if (burst && (burst.open.delete(r) || burst.stale.delete(r))) burst.stirred = Date.now();
}

function arm(): void {
  if (timer || !burst) return;
  timer = setTimeout(tick, quietMs);
  timer.unref();
}

function tick(): void {
  timer = null;
  const b = burst;
  if (!b) return;
  const now = Date.now();
  for (const [r, at] of b.open) {
    if (now - at < staleMs) continue;
    b.open.delete(r);
    b.stale.add(r);
  }
  if (b.open.size > 0 || now - b.stirred < quietMs) {
    arm();
    return;
  }
  burst = null;
  // One connection's line already says everything a total would.
  if (b.conns + b.stale.size < 2) return;
  const secs = ((b.until - b.since) / 1000).toFixed(1);
  const stale = b.stale.size > 0 ? `, ${b.stale.size} still catching up` : '';
  console.log(
    `[engine] ${b.conns} connection${b.conns === 1 ? '' : 's'} re-attached in ${secs}s (replay ${b.replay}, backlog ${b.backlog}, gap on ${b.gaps}${stale})`,
  );
}

export function configureReattachLogForTests(opts: { quietMs?: number; staleMs?: number }): void {
  if (timer) clearTimeout(timer);
  timer = null;
  burst = null;
  quietMs = opts.quietMs ?? QUIET_MS;
  staleMs = opts.staleMs ?? STALE_MS;
}
