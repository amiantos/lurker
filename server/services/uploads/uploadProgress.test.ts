// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fanOutToUser = vi.fn<(userId: number, payload: unknown) => void>();
vi.mock('../ws/wsHub.js', () => ({
  fanOutToUser: (userId: number, payload: unknown) => fanOutToUser(userId, payload),
}));

const { makeUploadProgress } = await import('./uploadProgress.js');

interface Frame {
  kind: string;
  token: string;
  phase: string;
  destination: string;
  percent: number | null;
}

const framesFor = (userId: number): Frame[] =>
  fanOutToUser.mock.calls.filter((c) => c[0] === userId).map((c) => c[1] as Frame);

beforeEach(() => {
  fanOutToUser.mockClear();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('makeUploadProgress', () => {
  it('announces the phases the browser cannot see', () => {
    const p = makeUploadProgress(7, 'tok-1', 'Catbox');
    p.processing();
    p.sending();

    expect(framesFor(7)).toEqual([
      {
        kind: 'upload-progress',
        token: 'tok-1',
        phase: 'processing',
        destination: 'Catbox',
        percent: null,
      },
      {
        kind: 'upload-progress',
        token: 'tok-1',
        phase: 'sending',
        destination: 'Catbox',
        // Indeterminate, not 0: `local` never reports a byte (it renames the temp
        // file), so a 0 would sit at 0% for the whole send.
        percent: null,
      },
    ]);
  });

  // No token means the client did not ask for progress, or is an older one.
  it('emits nothing at all without a token', () => {
    const p = makeUploadProgress(7, null, 'Catbox');
    p.processing();
    p.sending();
    p.onBytes(500, 1000);
    expect(fanOutToUser).not.toHaveBeenCalled();
  });

  it('throttles the byte stream instead of spraying a frame per chunk', () => {
    const p = makeUploadProgress(7, 'tok-1', 'Catbox');
    p.sending();
    fanOutToUser.mockClear();

    for (let i = 1; i <= 50; i++) p.onBytes(i * 1000, 100_000);

    // No time advances, so all 50 fall inside one throttle window.
    expect(framesFor(7).length).toBeLessThanOrEqual(1);
  });

  it('lets progress through once the throttle window passes', () => {
    const p = makeUploadProgress(7, 'tok-1', 'Catbox');
    // sending() emits its own frame and primes the throttle clock, so a byte frame
    // in the same instant is suppressed.
    p.sending();
    fanOutToUser.mockClear();

    vi.advanceTimersByTime(200);
    p.onBytes(10_000, 100_000);
    vi.advanceTimersByTime(200);
    p.onBytes(20_000, 100_000);
    vi.advanceTimersByTime(200);
    p.onBytes(30_000, 100_000);

    expect(framesFor(7).map((f) => f.percent)).toEqual([10, 20, 30]);
  });

  // Dropping the final frame would strand the bar short of done (#545).
  it('always emits 100% even when it lands inside the throttle window', () => {
    const p = makeUploadProgress(7, 'tok-1', 'Catbox');
    p.sending();
    fanOutToUser.mockClear();

    p.onBytes(99_000, 100_000);
    p.onBytes(100_000, 100_000);

    expect(framesFor(7).at(-1)!.percent).toBe(100);
  });

  // Many chunks of a large file round to the same percent; the throttle alone
  // would let one through every 150ms.
  it('never repeats a percent it has already sent', () => {
    const p = makeUploadProgress(7, 'tok-1', 'Catbox');
    p.sending();
    fanOutToUser.mockClear();

    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(200); // past the throttle window
      p.onBytes(50_000 + i, 100_000); // still 50%
    }

    expect(framesFor(7).map((f) => f.percent)).toEqual([50]);
  });

  // Math.round(0.996 * 100) is 100. A premature 100 would also set lastPercent, so
  // the real 100% on the final chunk would be dropped as a duplicate.
  it('never says 100% until the last byte is actually gone', () => {
    const p = makeUploadProgress(7, 'tok-1', 'Catbox');
    p.sending();
    fanOutToUser.mockClear();

    vi.advanceTimersByTime(200);
    p.onBytes(99_600, 100_000); // 99.6%: rounds to 100, floors to 99
    expect(framesFor(7).at(-1)!.percent).toBe(99);

    p.onBytes(100_000, 100_000);
    expect(framesFor(7).at(-1)!.percent).toBe(100);
  });

  it('never flatters the number on the way up', () => {
    const p = makeUploadProgress(7, 'tok-1', 'Catbox');
    p.sending();
    fanOutToUser.mockClear();

    vi.advanceTimersByTime(200);
    p.onBytes(1990, 10_000); // 19.9%: round() would give 20
    expect(framesFor(7).at(-1)!.percent).toBe(19);
  });

  it('reports a finite percent for an empty body', () => {
    const p = makeUploadProgress(7, 'tok-1', 'Local disk');
    p.sending();
    fanOutToUser.mockClear();
    vi.advanceTimersByTime(200);
    // 0/0 would be NaN.
    p.onBytes(0, 0);
    expect(framesFor(7).at(-1)!.percent).toBe(100);
  });

  it('scopes frames to the uploading user', () => {
    makeUploadProgress(42, 'tok-a', 'Catbox').processing();
    expect(framesFor(42).length).toBe(1);
    expect(framesFor(7).length).toBe(0);
  });
});
