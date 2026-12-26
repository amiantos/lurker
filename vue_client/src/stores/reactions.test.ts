// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
}));

import { socketSend } from '../composables/useSocket.js';
import { useReactionsStore } from './reactions.js';
import { useHighlightsStore } from './highlights.js';
import { useBuffersStore } from './buffers.js';
import { useNetworksStore } from './networks.js';
import type { ReactionFrame } from './reactions.js';

const NET = 1;

function frame(fields: Partial<ReactionFrame>): ReactionFrame {
  return {
    networkId: NET,
    bufferId: 5,
    target: '#c',
    messageId: 10,
    nick: 'bob',
    value: '👍',
    self: false,
    remove: false,
    toSelf: false,
    time: '2026-09-25T00:00:00.000Z',
    ...fields,
  };
}

describe('reactions store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
  });

  it('groups a line’s reactions by value, first-reacted first, and marks ours', () => {
    const store = useReactionsStore();
    store.noteFromEvents(
      [
        {
          id: 10,
          reactions: [
            { nick: 'bob', value: '👍', self: false },
            { nick: 'carol', value: 'lol', self: false },
            { nick: 'me', value: '👍', self: true },
          ],
        },
      ],
      NET,
    );
    expect(store.groupsFor(10)).toEqual([
      { value: '👍', nicks: ['bob', 'me'], mine: true },
      { value: 'lol', nicks: ['carol'], mine: false },
    ]);
    expect(store.groupsFor(11)).toEqual([]);
  });

  // A bare row is how a removal made while this tab was away reaches it.
  it('clears a line when its row comes back bare, and leaves lines the page doesn’t carry', () => {
    const store = useReactionsStore();
    const reactions = [{ nick: 'bob', value: '👍', self: false }];
    store.noteFromEvents(
      [
        { id: 10, reactions },
        { id: 20, reactions },
      ],
      NET,
    );
    store.noteFromEvents([{ id: 10 }], NET);
    expect(store.groupsFor(10)).toEqual([]);
    expect(store.groupsFor(20)).toHaveLength(1);
  });

  // System-buffer ids are their own sequence and overlap message ids.
  it('ignores system-buffer rows', () => {
    const store = useReactionsStore();
    store.noteFromEvents([{ id: 10, reactions: [{ nick: 'b', value: 'x', self: false }] }], NET);
    store.noteFromEvents([{ id: 10 }], null);
    expect(store.groupsFor(10)).toHaveLength(1);
  });

  it('applies live frames, matching an unreact’s nick case-insensitively', () => {
    const store = useReactionsStore();
    store.applyFrame(frame({ nick: 'bob' }));
    store.applyFrame(frame({ nick: 'carol' }));
    // A repeat doesn't double up.
    store.applyFrame(frame({ nick: 'bob' }));
    expect(store.groupsFor(10).map((g) => [g.value, g.nicks, g.mine])).toEqual([
      ['👍', ['bob', 'carol'], false],
    ]);
    store.applyFrame(frame({ nick: 'BOB', remove: true }));
    store.applyFrame(frame({ nick: 'carol', remove: true }));
    expect(store.groupsFor(10)).toEqual([]);
  });

  it('takes a reaction back from the activity feed when it’s removed', () => {
    const store = useReactionsStore();
    const feed = useHighlightsStore();
    const base = { id: 10, networkId: NET, target: '#c', nick: 'bob' };
    feed.items = [
      // A highlight on the same line from the same nick must stay.
      { ...base, kind: 'highlight', text: 'bob: mine' },
      { ...base, kind: 'reaction', reactionId: 1, value: '👍', text: 'mine' },
    ];
    store.applyFrame(frame({ toSelf: true, remove: true, nick: 'Bob' }));
    expect(feed.items.map((i) => i.kind)).toEqual(['highlight']);
  });

  it('toggles by sending, never by rendering', () => {
    const store = useReactionsStore();
    useNetworksStore().states[NET] = {
      networkId: NET,
      channels: [],
      state: 'connected',
      canReact: true,
    };
    store.toggle(10, '👍', NET);
    expect(socketSend).toHaveBeenLastCalledWith({
      type: 'react',
      messageId: 10,
      value: '👍',
      remove: false,
    });
    expect(store.groupsFor(10)).toEqual([]);
    store.applyFrame(frame({ nick: 'me', self: true }));
    store.toggle(10, '👍', NET);
    expect(socketSend).toHaveBeenLastCalledWith({
      type: 'react',
      messageId: 10,
      value: '👍',
      remove: true,
    });
  });

  // #1101: a take-back needs canRemoveReaction, an add canAddReaction; a server
  // that predates them sends canReact for both.
  it('refuses a take-back the network denies, and still adds', () => {
    const store = useReactionsStore();
    const networks = useNetworksStore();
    const at = (fields: Record<string, unknown>) => {
      networks.states[NET] = { networkId: NET, channels: [], state: 'connected', ...fields };
    };
    store.applyFrame(frame({ nick: 'me', self: true }));
    at({ canReact: false, canAddReaction: true, canRemoveReaction: false });
    expect(store.canToggle(10, '👍', NET)).toBe(false);
    expect(store.toggle(10, '👍', NET)).toBe(false);
    expect(socketSend).not.toHaveBeenCalled();
    expect(store.canToggle(10, '🎉', NET)).toBe(true);
    store.toggle(10, '🎉', NET);
    expect(socketSend).toHaveBeenLastCalledWith({
      type: 'react',
      messageId: 10,
      value: '🎉',
      remove: false,
    });
    at({ canReact: true });
    expect(store.canToggle(10, '👍', NET)).toBe(true);
    at({ canReact: true, state: 'reconnecting' });
    expect(store.canToggle(10, '🎉', NET)).toBe(false);
    expect(store.canToggle(10, '🎉', null)).toBe(false);
  });
});

describe('resync after a resume', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
  });

  // Changes made while the socket was down reach no one, and a resume ships
  // only new rows, so the client asks about the lines it holds.
  it('asks about the newest loaded lines on networks, and trusts every id answered', () => {
    const buffers = useBuffersStore();
    buffers.buffers['1::#c'] = {
      ...buffers.buffers[Object.keys(buffers.buffers)[0]],
      key: '1::#c',
      networkId: 1,
      target: '#c',
      messages: Array.from({ length: 250 }, (_, i) => ({
        id: i + 1,
        networkId: 1,
        target: '#c',
        type: 'message',
      })),
    } as never;
    const store = useReactionsStore();
    store.resync();
    const sent = vi.mocked(socketSend).mock.calls.at(-1)![0] as { messageIds: number[] };
    expect(sent).toMatchObject({ type: 'sync-reactions' });
    // The newest 200 of that buffer; the system buffer's lines are never sent.
    expect(sent.messageIds).toHaveLength(200);
    expect(sent.messageIds[0]).toBe(250);
    expect(sent.messageIds.at(-1)).toBe(51);

    store.applyFrame(frame({ messageId: 240, nick: 'stale' }));
    store.applyFrame(frame({ messageId: 60, nick: 'keeps' }));
    store.applySync({
      messageIds: [240, 250],
      reactions: { 250: [{ nick: 'new', value: '🎉', self: false }] },
    });
    // Asked about and answered with nothing: removed while away.
    expect(store.groupsFor(240)).toEqual([]);
    expect(store.groupsFor(250).map((g) => g.value)).toEqual(['🎉']);
    // Not asked about: untouched.
    expect(store.groupsFor(60)).toHaveLength(1);
  });
});
