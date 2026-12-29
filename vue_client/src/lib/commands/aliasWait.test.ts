// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { holdAlias, stopAliasWait, waitSeconds } from './aliasWait.js';

const run = { name: 'hi', networkId: 7, target: '#chan', left: 2 };

describe('waitSeconds', () => {
  it('reads whole and decimal seconds', () => {
    expect(waitSeconds('2')).toBe(2);
    expect(waitSeconds('0.5')).toBe(0.5);
    expect(waitSeconds('.25')).toBe(0.25);
    expect(waitSeconds('0')).toBe(0);
  });

  it('refuses what is not a count of seconds', () => {
    for (const arg of [undefined, '', 'soon', '-1', '2s', '1e3', '0x10', 'Infinity', '1.2.3']) {
      expect(waitSeconds(arg)).toBeNull();
    }
  });
});

describe('holdAlias', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    stopAliasWait();
    vi.useRealTimers();
  });

  it('resumes after the seconds, and then holds nothing', () => {
    const resume = vi.fn<() => void>();
    holdAlias(run, 1.5, resume);
    vi.advanceTimersByTime(1499);
    expect(resume).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(stopAliasWait()).toBeNull();
  });

  it('gives back the run it stopped, which then never resumes', () => {
    const resume = vi.fn<() => void>();
    holdAlias(run, 5, resume);
    expect(stopAliasWait()).toEqual(run);
    vi.advanceTimersByTime(10_000);
    expect(resume).not.toHaveBeenCalled();
  });

  it('holds one run: a second takes the place of the first', () => {
    const first = vi.fn<() => void>();
    const second = vi.fn<() => void>();
    holdAlias(run, 1, first);
    holdAlias({ ...run, name: 'other' }, 1, second);
    vi.advanceTimersByTime(1000);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('waits out a pause longer than one timer can count', () => {
    // 30 days: past the 24.8 a timer holds, where it would fire at once.
    const resume = vi.fn<() => void>();
    const seconds = 30 * 24 * 60 * 60;
    holdAlias(run, seconds, resume);
    vi.advanceTimersByTime(seconds * 1000 - 1);
    expect(resume).not.toHaveBeenCalled();
    expect(stopAliasWait()).toEqual(run);
    vi.advanceTimersByTime(10);
    expect(resume).not.toHaveBeenCalled();
  });
});
