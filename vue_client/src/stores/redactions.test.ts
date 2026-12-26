// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useRedactionsStore } from './redactions.js';
import { useReactionsStore } from './reactions.js';
import { useHighlightsStore } from './highlights.js';
import { useDraftStore } from './drafts.js';
import { useBuffersStore } from './buffers.js';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

const t = '2026-11-05T00:00:00.000Z';

describe('redactions store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('answers from the row itself when nothing live has been heard', () => {
    const store = useRedactionsStore();
    expect(store.get({ id: 1 })).toBeUndefined();
    expect(store.get({ id: 1, redaction: { by: 'bob', time: t } })).toEqual({ by: 'bob', time: t });
    expect(store.get(null)).toBeUndefined();
  });

  it('notes a row’s deletion as it arrives, and forgets one a fresh row no longer carries', () => {
    const store = useRedactionsStore();
    store.noteFromEvents([{ id: 7, redaction: { by: 'opal', time: t } }, { id: 8 }], 1);
    expect(store.get({ id: 7 })).toEqual({ by: 'opal', time: t });
    expect(store.get({ id: 8 })).toBeUndefined();
    store.noteFromEvents([{ id: 7 }], 1);
    expect(store.get({ id: 7 })).toBeUndefined();
  });

  it('marks a line live from the frame, reactions and all', () => {
    const store = useRedactionsStore();
    const reactions = useReactionsStore();
    reactions.byMessage.set(5, [{ nick: 'carol', value: '👍', self: false }]);
    store.applyFrame({
      networkId: 1,
      bufferId: 9,
      target: '#chan',
      messageId: 5,
      by: 'bob',
      reason: 'typo',
      self: false,
      time: t,
    });
    expect(store.get({ id: 5 })).toEqual({ by: 'bob', reason: 'typo', time: t });
    expect(reactions.byMessage.has(5)).toBe(false);
  });

  it('lets go of every copy of the words: the activity feed, the picker, a pending reply', () => {
    const store = useRedactionsStore();
    const reactions = useReactionsStore();
    const feed = useHighlightsStore();
    const drafts = useDraftStore();
    feed.items = [
      { kind: 'reaction', id: 5, reactionId: 1, nick: 'carol', value: '👍', text: 'gone' },
      { kind: 'reaction', id: 6, reactionId: 2, nick: 'carol', value: '👍', text: 'stays' },
      { kind: 'highlight', id: 5, nick: 'bob', text: 'gone' },
    ] as never;
    reactions.picker = { open: true, messageId: 5, networkId: 1, nick: 'bob', text: 'gone' };
    useBuffersStore().ensure(1, '#chan', 9001);
    useBuffersStore().ensure(1, '#other', 9002);
    drafts.setReplyForKey(useBuffersStore().findByTarget(1, '#chan')!.key, {
      messageId: 5,
      nick: 'bob',
      type: 'message',
      text: 'gone',
    });
    drafts.setReplyForKey(useBuffersStore().findByTarget(1, '#other')!.key, {
      messageId: 6,
      nick: 'bob',
      type: 'message',
      text: 'stays',
    });

    store.applyFrame({
      networkId: 1,
      bufferId: 9,
      target: '#chan',
      messageId: 5,
      by: 'bob',
      self: false,
      time: t,
    });
    // The highlight item stays and draws the placeholder from the store.
    expect(feed.items.map((it) => `${it.kind}:${it.id}`)).toEqual(['reaction:6', 'highlight:5']);
    expect(reactions.picker.open).toBe(false);
    expect(drafts.replyForKey(useBuffersStore().findByTarget(1, '#chan')!.key)).toBeNull();
    expect(drafts.replyForKey(useBuffersStore().findByTarget(1, '#other')!.key)?.messageId).toBe(6);
  });

  it('keeps the words a frame carried, and which lines the reader has opened (#1593)', () => {
    const store = useRedactionsStore();
    store.applyFrame({
      networkId: 1,
      bufferId: 9,
      target: '#chan',
      messageId: 5,
      by: 'bob',
      self: false,
      time: t,
      text: 'oops',
    });
    expect(store.get({ id: 5 })).toEqual({ by: 'bob', time: t, text: 'oops' });
    expect(store.isRevealed(5)).toBe(false);
    store.toggleRevealed(5);
    expect(store.isRevealed('5')).toBe(true);
    store.toggleRevealed(5);
    expect(store.isRevealed(5)).toBe(false);
  });

  it('takes the deletions a resume sync names', () => {
    const store = useRedactionsStore();
    store.applySync({ redactions: { '7': { by: 'opal', time: t }, '8': { by: 'bob', time: t } } });
    expect(store.get({ id: 7 })).toEqual({ by: 'opal', time: t });
    expect(store.get({ id: 8 })).toEqual({ by: 'bob', time: t });
    store.applySync({});
    expect(store.get({ id: 7 })).toEqual({ by: 'opal', time: t });
  });

  it('closes the Delete prompt when its line is deleted from elsewhere', () => {
    const store = useRedactionsStore();
    store.openPrompt({ id: 5, networkId: 1, target: '#chan', nick: 'me', text: 'oops' });
    store.noteDeleted(6, { by: 'bob', time: t });
    expect(store.prompt.open).toBe(true);
    store.noteDeleted(5, { by: 'bob', time: t });
    expect(store.prompt.open).toBe(false);

    // …or arrives already deleted on a row.
    store.openPrompt({ id: 7, networkId: 1, target: '#chan', nick: 'me', text: 'oops' });
    store.noteFromEvents([{ id: 7, redaction: { by: 'bob', time: t } }], 1);
    expect(store.prompt.open).toBe(false);
  });
});
