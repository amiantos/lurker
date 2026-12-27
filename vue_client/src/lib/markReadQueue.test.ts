// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { socketSend } from '../composables/useSocket.js';
import {
  MARK_READ_INTERVAL_MS,
  flushMarkRead,
  markRead,
  resetMarkReadForTests,
} from './markReadQueue.js';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
}));

// `#chan:12`: the buffer and the pointer of each frame sent, in order.
const sent = () =>
  vi.mocked(socketSend).mock.calls.map(([p]) => {
    expect(p.type).toBe('mark-read');
    return `${p.target}:${p.messageId}`;
  });
const read = (target: string, messageId: number) =>
  markRead(target, { bufferId: 1, networkId: 7, target, messageId });

describe('markRead', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(socketSend).mockClear();
    resetMarkReadForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the first frame at once', () => {
    read('#chan', 10);
    expect(sent()).toEqual(['#chan:10']);
  });

  // The server closes a socket past 120 frames at once (#1721).
  it('sends a burst as its first line and, when the interval is up, its newest', () => {
    for (let id = 1; id <= 500; id++) read('#chan', id);
    expect(sent()).toEqual(['#chan:1']);
    vi.advanceTimersByTime(MARK_READ_INTERVAL_MS - 1);
    expect(sent()).toEqual(['#chan:1']);
    vi.advanceTimersByTime(1);
    expect(sent()).toEqual(['#chan:1', '#chan:500']);
    // Nothing is left to send.
    vi.advanceTimersByTime(MARK_READ_INTERVAL_MS * 3);
    expect(sent()).toHaveLength(2);
  });

  it('keeps to one frame an interval through a long burst', () => {
    for (let id = 1; id <= 3000; id++) {
      read('#chan', id);
      vi.advanceTimersByTime(1);
    }
    vi.advanceTimersByTime(MARK_READ_INTERVAL_MS);
    // Three seconds of lines: the first, one a second, and the last.
    expect(sent().length).toBeLessThanOrEqual(5);
    expect(sent().at(-1)).toBe('#chan:3000');
  });

  it('sends at once again after a quiet interval', () => {
    read('#chan', 1);
    vi.advanceTimersByTime(MARK_READ_INTERVAL_MS);
    read('#chan', 2);
    expect(sent()).toEqual(['#chan:1', '#chan:2']);
  });

  it('never holds back an older pointer in place of a newer one', () => {
    read('#chan', 1);
    read('#chan', 9);
    read('#chan', 4);
    vi.advanceTimersByTime(MARK_READ_INTERVAL_MS);
    expect(sent()).toEqual(['#chan:1', '#chan:9']);
  });

  it('a frame for another buffer sends what was held back first, then itself', () => {
    read('#chan', 1);
    read('#chan', 2);
    read('#other', 50);
    expect(sent()).toEqual(['#chan:1', '#chan:2', '#other:50']);
    vi.advanceTimersByTime(MARK_READ_INTERVAL_MS * 2);
    expect(sent()).toHaveLength(3);
  });

  it('flush sends what is held back now, once', () => {
    read('#chan', 1);
    read('#chan', 2);
    flushMarkRead();
    flushMarkRead();
    expect(sent()).toEqual(['#chan:1', '#chan:2']);
    vi.advanceTimersByTime(MARK_READ_INTERVAL_MS * 2);
    expect(sent()).toHaveLength(2);
  });

  it('paces from the flush, not from the frame before it', () => {
    read('#chan', 1);
    vi.advanceTimersByTime(MARK_READ_INTERVAL_MS - 100);
    read('#chan', 2);
    flushMarkRead();
    vi.advanceTimersByTime(200);
    read('#chan', 3);
    expect(sent()).toEqual(['#chan:1', '#chan:2']);
    vi.advanceTimersByTime(MARK_READ_INTERVAL_MS);
    expect(sent()).toEqual(['#chan:1', '#chan:2', '#chan:3']);
  });
});
