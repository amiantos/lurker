// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { isMergeable, mergeRefusal, mergeSources, type MergeCandidate } from './mergeBuffers.js';

const b = (id: number, target: string, over: Partial<MergeCandidate> = {}): MergeCandidate => ({
  id,
  networkId: 1,
  kind: target.startsWith('#') ? 'channel' : 'dm',
  target,
  ...over,
});

describe('isMergeable', () => {
  it('takes a channel or a DM the server has an id for', () => {
    expect(isMergeable(b(1, 'bob'))).toBe(true);
    expect(isMergeable(b(2, '#chan'))).toBe(true);
    expect(isMergeable({ networkId: 1, kind: 'dm' })).toBe(false);
    expect(isMergeable({ id: 3, networkId: 1, kind: 'server' })).toBe(false);
    expect(isMergeable({ id: 4, networkId: 1, kind: 'dcc' })).toBe(false);
    expect(isMergeable({ id: 5, networkId: null, kind: 'system' })).toBe(false);
  });
});

describe('mergeSources', () => {
  const all = [
    b(1, 'bob'),
    b(2, 'bob_'),
    b(3, '#old'),
    b(4, '#new'),
    b(5, 'bob', { networkId: 2 }),
  ];

  it('offers the same kind on the same network, itself aside', () => {
    expect(mergeSources(all[0]!, all).map((x) => x.id)).toEqual([2]);
    expect(mergeSources(all[3]!, all).map((x) => x.id)).toEqual([3]);
    expect(mergeSources(all[4]!, all).map((x) => x.id)).toEqual([]);
  });
});

describe('mergeRefusal', () => {
  it('words the codes it knows and falls back for the rest', () => {
    expect(mergeRefusal('joined', 'x')).toMatch(/Part it first/);
    expect(mergeRefusal('not_found', 'x')).toBe('No such buffer.');
    expect(mergeRefusal('surprise', 'request failed')).toBe('request failed');
    expect(mergeRefusal(undefined, 'request failed')).toBe('request failed');
  });
});
