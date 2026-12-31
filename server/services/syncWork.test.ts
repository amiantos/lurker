// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  closeIrcTurnForTests,
  describeRecentSyncWork,
  noteSyncWork,
  timeIrcEvent,
  timeIrcLine,
  timeSyncWork,
} from './syncWork.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance', 'Date', 'setTimeout', 'clearTimeout'] });
  describeRecentSyncWork();
});
afterEach(() => vi.useRealTimers());

describe('syncWork', () => {
  it('names the longest handler that just ended, once', () => {
    noteSyncWork('ws history', 800);
    noteSyncWork('GET /api/search', 4000);
    noteSyncWork('ws typing', 300);
    expect(describeRecentSyncWork()).toBe('longest work just before: GET /api/search (4000ms)');
    expect(describeRecentSyncWork()).toBeNull();
  });

  it('forgets quick work, and work that ended too long ago to be this stall', () => {
    noteSyncWork('ws typing', 20);
    expect(describeRecentSyncWork()).toBeNull();
    noteSyncWork('ws history', 900);
    vi.advanceTimersByTime(10_000);
    expect(describeRecentSyncWork()).toBeNull();
    // And old work does not shadow newer, shorter work.
    noteSyncWork('ws history', 900);
    vi.advanceTimersByTime(10_000);
    noteSyncWork('ws mark-read', 200);
    expect(describeRecentSyncWork()).toBe('longest work just before: ws mark-read (200ms)');
  });

  it('times the synchronous part of a handler, and lets its throw through', () => {
    expect(
      timeSyncWork('ws search', () => {
        vi.advanceTimersByTime(1500);
        return 7;
      }),
    ).toBe(7);
    expect(describeRecentSyncWork()).toBe('longest work just before: ws search (1500ms)');
    expect(() =>
      timeSyncWork(
        () => 'ws broken',
        () => {
          vi.advanceTimersByTime(600);
          throw new Error('boom');
        },
      ),
    ).toThrow('boom');
    expect(describeRecentSyncWork()).toBe('longest work just before: ws broken (600ms)');
  });
});

describe('IRC work', () => {
  const spend = (ms: number) => () => vi.advanceTimersByTime(ms);

  it('sums a turn of short lines into one piece of work', () => {
    for (let i = 0; i < 30; i++) timeIrcLine(7, () => timeIrcEvent('quit', 7, spend(10)));
    for (let i = 0; i < 5; i++) timeIrcLine(2, () => timeIrcEvent('join', 2, spend(4)));
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBe(
      'longest work just before: irc x35, mostly quit (2 users, most for 7) (320ms)',
    );
  });

  it('counts the parsing no listener sees', () => {
    for (let i = 0; i < 20; i++) {
      timeIrcLine(3, () => {
        vi.advanceTimersByTime(9);
        timeIrcEvent('raw', 3, spend(1));
      });
    }
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBe(
      'longest work just before: irc x20, mostly parsing (user 3) (200ms)',
    );
  });

  it('counts a line once, however many listeners it reaches', () => {
    timeIrcLine(3, () => {
      timeIrcEvent('raw', 3, spend(100));
      timeIrcEvent('userlist', 3, spend(800));
    });
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBe(
      'longest work just before: irc userlist (user 3) (900ms)',
    );
  });

  it('takes an event outside any line as work of its own', () => {
    timeIrcEvent('socket close', 9, spend(300));
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBe(
      'longest work just before: irc socket close (user 9) (300ms)',
    );
  });

  it('forgets a quiet turn, and starts the next turn from nothing', () => {
    timeIrcLine(1, spend(60));
    closeIrcTurnForTests();
    timeIrcLine(1, spend(60));
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBeNull();
  });

  it('times an event emitted from inside a listener once, as the outer one', () => {
    timeIrcEvent('raw', 4, () => {
      vi.advanceTimersByTime(100);
      timeIrcEvent('join', 4, spend(100));
    });
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBe('longest work just before: irc raw (user 4) (200ms)');
  });

  it('still counts a listener that throws', () => {
    expect(() =>
      timeIrcLine(5, () =>
        timeIrcEvent('mode', 5, () => {
          vi.advanceTimersByTime(150);
          throw new Error('boom');
        }),
      ),
    ).toThrow('boom');
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBe('longest work just before: irc mode (user 5) (150ms)');
  });
});
