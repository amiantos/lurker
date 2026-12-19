// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import {
  armMention,
  emptyMentionState,
  mentionPills,
  mentionRuns,
  mentionWords,
  mentionsToSend,
  pruneMentions,
  toggleMention,
} from './composerMentions.js';

const fold = (s: string) => s.toLowerCase();
const members = new Map([
  ['alice', 'Alice'],
  ['may', 'may'],
  ['bob_', 'bob_'],
]);
const memberNick = (w: string) => members.get(fold(w)) ?? null;
const words = (text: string) => mentionWords(text, memberNick, fold);

describe('composer mentions', () => {
  it('finds members as whole words, in the channel’s spelling', () => {
    expect(words('alice: i may ask bob_ or bobby').map((w) => w.name)).toEqual([
      'Alice',
      'may',
      'bob_',
    ]);
    expect(words('@alice hi')[0]).toMatchObject({ name: 'Alice', start: 0, end: 6 });
  });

  it('pings only what was armed, and a typed name is offered off', () => {
    const text = 'alice: i may be late';
    const state = armMention(emptyMentionState(), 'alice');
    const pills = mentionPills(words(text), state, null);
    expect(pills.map((p) => [p.label, p.on])).toEqual([
      ['Alice', true],
      ['may', false],
    ]);
    expect(mentionsToSend(pills)).toEqual(['Alice']);
    expect(mentionRuns(text, words(text), pills)).toEqual([
      { text: 'alice', on: true },
      { text: ': i may be late', on: false },
    ]);
  });

  it('turns a name off without touching the text, and forgets one that was deleted', () => {
    let state = armMention(emptyMentionState(), 'alice');
    state = toggleMention(state, 'alice', false);
    expect(mentionsToSend(mentionPills(words('alice: hi'), state, null))).toEqual([]);
    state = armMention(emptyMentionState(), 'alice');
    expect(pruneMentions(state, words('hi there')).armed).toEqual([]);
  });

  it('pings a reply’s author with no word, until turned off', () => {
    const reply = { nick: 'Alice', key: 'alice' };
    let state = emptyMentionState();
    expect(mentionsToSend(mentionPills(words('sounds good'), state, reply))).toEqual(['Alice']);
    state = toggleMention(state, 'alice', false);
    expect(mentionsToSend(mentionPills(words('sounds good'), state, reply))).toEqual([]);
    // Still off when the reply put `Alice: ` in the draft.
    expect(mentionsToSend(mentionPills(words('Alice: sounds good'), state, reply))).toEqual([]);
  });

  it('counts a group only once picked', () => {
    const typed = mentionPills(words('@everyone lunch'), emptyMentionState(), null);
    expect(typed).toEqual([]);
    const picked = mentionPills(
      words('@everyone lunch'),
      armMention(emptyMentionState(), '$everyone'),
      null,
    );
    expect(mentionsToSend(picked)).toEqual(['$everyone']);
  });
});
