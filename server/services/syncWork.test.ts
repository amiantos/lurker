// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  closeIrcTurnForTests,
  describeRecentSyncWork,
  noteSyncWork,
  timeIrcEvent,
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

describe('timeIrcEvent', () => {
  const spend = (ms: number) => () => vi.advanceTimersByTime(ms);

  it('sums a turn of short handlers into one piece of work', () => {
    for (let i = 0; i < 30; i++) timeIrcEvent('quit', 7, spend(10));
    for (let i = 0; i < 5; i++) timeIrcEvent('join', 2, spend(4));
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBe(
      'longest work just before: irc x35, mostly quit (2 users, most for 7) (320ms)',
    );
  });

  it('names a single slow event and its user', () => {
    timeIrcEvent('userlist', 3, spend(900));
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBe(
      'longest work just before: irc userlist (user 3) (900ms)',
    );
  });

  it('forgets a quiet turn, and starts the next turn from nothing', () => {
    timeIrcEvent('privmsg', 1, spend(60));
    closeIrcTurnForTests();
    timeIrcEvent('privmsg', 1, spend(60));
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBeNull();
  });

  it('times an event emitted from inside a handler once, as the outer one', () => {
    timeIrcEvent('raw', 4, () => {
      vi.advanceTimersByTime(100);
      timeIrcEvent('join', 4, spend(100));
    });
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBe('longest work just before: irc raw (user 4) (200ms)');
  });

  it('still runs and counts a handler that throws', () => {
    expect(() =>
      timeIrcEvent('mode', 5, () => {
        vi.advanceTimersByTime(150);
        throw new Error('boom');
      }),
    ).toThrow('boom');
    closeIrcTurnForTests();
    expect(describeRecentSyncWork()).toBe('longest work just before: irc mode (user 5) (150ms)');
  });
});
