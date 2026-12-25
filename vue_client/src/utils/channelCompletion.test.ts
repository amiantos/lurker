// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { buildChannelCandidates } from './channelCompletion.js';

const bufs = (...targets: string[]) => targets.map((target) => ({ target }));

// Stands in for the recentBuffers store's `rank` getter composed with
// bufferKey(): 0 = most recent, Infinity = unvisited this session.
const rank =
  (...recent: string[]) =>
  (target: string) => {
    const i = recent.indexOf(target);
    return i === -1 ? Infinity : i;
  };

const unvisited = rank();

describe('buildChannelCandidates', () => {
  it('returns joined channels matching the prefix', () => {
    expect(buildChannelCandidates(bufs('#zebra', '#apple', '#mango'), '#', unvisited)).toEqual([
      '#apple',
      '#mango',
      '#zebra',
    ]);
  });

  it('filters case-insensitively on the prefix (# included)', () => {
    expect(buildChannelCandidates(bufs('#Test', '#testing', '#other'), '#te', unvisited)).toEqual([
      '#Test',
      '#testing',
    ]);
  });

  it('excludes DM buffers and non-matching channels', () => {
    expect(
      buildChannelCandidates(bufs('#chan', 'alice', ':server:1', '#chat'), '#cha', unvisited),
    ).toEqual(['#chan', '#chat']);
  });

  it('offers the channel you are in first — it is always rank 0', () => {
    // recentBuffers moves to front on every activation, so the current buffer
    // is rank 0. #zebra would sort last alphabetically.
    expect(buildChannelCandidates(bufs('#apple', '#mango', '#zebra'), '#', rank('#zebra'))).toEqual(
      ['#zebra', '#apple', '#mango'],
    );
  });

  it('orders by recency, then alphabetically for never-visited channels', () => {
    expect(
      buildChannelCandidates(
        bufs('#apple', '#anchor', '#mango', '#zebra'),
        '#',
        rank('#zebra', '#mango'),
      ),
    ).toEqual(['#zebra', '#mango', '#anchor', '#apple']);
  });

  it('sorts an all-unvisited list alphabetically without NaN-corrupting', () => {
    // Every rank is Infinity, and Infinity - Infinity is NaN: a comparator that
    // only subtracts returns an engine-defined order.
    expect(
      buildChannelCandidates(bufs('#delta', '#bravo', '#charlie', '#alpha'), '#', unvisited),
    ).toEqual(['#alpha', '#bravo', '#charlie', '#delta']);
  });

  it('ignores recency for channels that do not match the prefix', () => {
    expect(buildChannelCandidates(bufs('#apple', '#anchor'), '#a', rank('#zebra'))).toEqual([
      '#anchor',
      '#apple',
    ]);
  });

  it('is unaffected by a recently-visited DM', () => {
    expect(buildChannelCandidates(bufs('#apple', '#mango'), '#', rank('alice'))).toEqual([
      '#apple',
      '#mango',
    ]);
  });

  it('ranks the target verbatim, as stored on the buffer', () => {
    // Rank and activeKey both use the stored target, unfolded. Folding case on
    // one side only would rank the active channel Infinity.
    expect(buildChannelCandidates(bufs('#Apple', '#mango'), '#', rank('#Apple'))).toEqual([
      '#Apple',
      '#mango',
    ]);
  });
});
