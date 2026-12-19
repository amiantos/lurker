// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { cleanMentionList, groupOf, mentionList, parseMentions } from './mentions.js';

describe('parseMentions', () => {
  it('reads a list, an empty one, and repeats', () => {
    expect(parseMentions('alice,carol')).toEqual({ nicks: ['alice', 'carol'], groups: [] });
    expect(parseMentions('')).toEqual({ nicks: [], groups: [] });
    expect(parseMentions('alice,Alice,alice')).toEqual({ nicks: ['alice'], groups: [] });
  });

  it('takes off the reserved @ suffix and ignores unknown $ entries', () => {
    expect(parseMentions('alice@3,$role:devs,bob').nicks).toEqual(['alice', 'bob']);
  });

  it('knows the three groups', () => {
    const m = parseMentions('$everyone,$HERE,$ops,alice');
    expect(m.groups).toEqual(['everyone', 'here', 'ops']);
    expect(mentionList(m)).toEqual(['alice', '$everyone', '$here', '$ops']);
    expect(groupOf('$ops')).toBe('ops');
    expect(groupOf('ops')).toBeNull();
  });
});

describe('cleanMentionList', () => {
  it('keeps only what a tag can carry', () => {
    expect(cleanMentionList(['alice', 'b ob', 'c,d', 7, 'e;f', '$here', '$nope'])).toEqual([
      'alice',
      '$here',
    ]);
    expect(cleanMentionList('alice')).toEqual([]);
  });
});
