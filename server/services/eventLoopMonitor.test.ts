// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, afterEach, vi } from 'vitest';
import { startEventLoopMonitor, stopEventLoopMonitor } from './eventLoopMonitor.js';
import { until } from '../test-utils/until.js';

// Well above the warn threshold, so a loaded CI box still records a clear stall.
const BLOCK_MS = 150;
const WARN_MS = 50;

function block(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* spin: the stall under test is synchronous */
  }
}

async function stallReport(context?: () => string | null): Promise<string> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  // A dev shell exporting the kill switch would turn every case into a timeout.
  delete process.env.LURKER_EVENT_LOOP_MONITOR_DISABLED;
  startEventLoopMonitor({ intervalMs: 100, warnMs: WARN_MS, context });
  // Node's delay histogram records nothing for its first tick after enable()
  // (20 ms resolution), so a block that starts before it is invisible.
  await new Promise((r) => setTimeout(r, 50));
  // On a loaded machine the first tick can come later than 50 ms and swallow
  // the block (#1474). The tick is not observable, so the block is retried.
  for (let attempt = 0; attempt < 5 && warn.mock.calls.length === 0; attempt++) {
    block(BLOCK_MS);
    await until(() => warn.mock.calls.length > 0, 300, 'a stall report').catch(() => {});
  }
  expect(warn, 'a stall report').toHaveBeenCalled();
  return String(warn.mock.calls[0][0]);
}

afterEach(() => {
  stopEventLoopMonitor();
  vi.restoreAllMocks();
});

describe('eventLoopMonitor', () => {
  it('appends the context to the stall line', async () => {
    const line = await stallReport(
      () => 're-attach channel-state refreshes in flight: 2 (net 1 #a, net 2 #b)',
    );
    expect(line).toMatch(/^\[event-loop\] stalled ~\d+ms — synchronous work blocked socket I\/O/);
    expect(line).toMatch(
      /near this line\); re-attach channel-state refreshes in flight: 2 \(net 1 #a, net 2 #b\)$/,
    );
  });

  it('hands each stall to onStall with the context, and survives its throw', async () => {
    const stalls: Array<[number, string | null]> = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    delete process.env.LURKER_EVENT_LOOP_MONITOR_DISABLED;
    startEventLoopMonitor({
      intervalMs: 100,
      warnMs: WARN_MS,
      context: () => 'longest work just before: ws history (140ms)',
      onStall: (ms, context) => {
        stalls.push([ms, context]);
        throw new Error('the system log is locked');
      },
    });
    await new Promise((r) => setTimeout(r, 50));
    for (let attempt = 0; attempt < 5 && stalls.length === 0; attempt++) {
      block(BLOCK_MS);
      await until(() => stalls.length > 0, 300, 'a stall').catch(() => {});
    }
    expect(stalls.length).toBeGreaterThan(0);
    expect(stalls[0]![0]).toBeGreaterThanOrEqual(WARN_MS);
    expect(stalls[0]![1]).toBe('longest work just before: ws history (140ms)');
    expect(warn).toHaveBeenCalled();
  });

  it('appends nothing when there is no context', async () => {
    const line = await stallReport(() => null);
    expect(line).toMatch(/near this line\)$/);
  });

  it('is unchanged when the context provider throws', async () => {
    const line = await stallReport(() => {
      throw new Error('boom');
    });
    expect(line).toMatch(/near this line\)$/);
  });
});
