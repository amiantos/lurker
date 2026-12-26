// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The server names a buffer two ways: the row's spelling (`#Chan`, in the
// settings it stores) and the ircd's (`#chan`, in the channel list). State
// keyed by name was lost between them; the id names the buffer either way.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { defineComponent, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('./useLinkPreview.js', () => ({
  primePreviews: vi.fn<(texts: unknown[], toggles: unknown) => void>(),
  previewRevision: { value: 0 },
}));

const sockets: FakeWebSocket[] = [];
class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 0;
  listeners = new Map<string, Array<(ev: { data: string }) => void>>();
  constructor() {
    sockets.push(this);
  }
  addEventListener(type: string, fn: (ev: { data: string }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(): void {}
  close(): void {}
  send(): void {}
  deliver(frame: Record<string, unknown>): void {
    for (const fn of this.listeners.get('message') ?? []) fn({ data: JSON.stringify(frame) });
  }
}

import { useSocket, resetPreviewToggleWiring, resetSocket } from './useSocket.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useNetworksStore } from '../stores/networks.js';
import { useChannelNotifyStore } from '../stores/channelNotify.js';
import { useNicklistCollapseStore } from '../stores/nicklistCollapse.js';
import { usePinsStore } from '../stores/pins.js';
import { useInputHistoryStore } from '../stores/inputHistory.js';

const RouteView = defineComponent({
  setup() {
    useSocket();
    return () => null;
  },
});

const snapshot = {
  kind: 'snapshot',
  networks: [
    {
      networkId: 1,
      state: 'connected',
      channels: [{ name: '#chan', bufferId: 7, members: [], topic: null }],
      peerPresence: {},
      pinned: ['#Chan'],
      pinnedIds: [7],
      collapsedNicklists: { '#Chan': true },
      collapsedNicklistIds: { 7: true },
      channelNotify: { '#Chan': { notifyAlways: true } },
      channelNotifyBuffers: [{ bufferId: 7, target: '#Chan' }],
      ignoredMasks: [],
      nickNotes: [],
      relayBots: [],
      dccChats: [],
      dccChatOffers: [],
    },
  ],
};

async function openSocket(): Promise<FakeWebSocket> {
  mount(RouteView);
  await nextTick();
  return sockets.at(-1)!;
}

describe('per-buffer state follows the buffer id, not the name', () => {
  beforeEach(() => {
    resetSocket(); // the socket is a module-level singleton
    sockets.length = 0;
    vi.stubGlobal('WebSocket', FakeWebSocket);
    // Applying a snapshot starts fetches in other stores; left pending,
    // happy-dom aborts them at teardown and prints AbortErrors.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{}', { status: 200 }))),
    );
    setActivePinia(createPinia());
    resetPreviewToggleWiring();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetPreviewToggleWiring();
  });

  it('the snapshot gives a channel its id and the state stored under it', async () => {
    const ws = await openSocket();
    ws.deliver(snapshot);
    const buf = useBuffersStore().findByTarget(1, '#chan')!;
    expect(buf.target).toBe('#chan');
    expect(buf.id).toBe(7);
    expect(useChannelNotifyStore().notifyAlways(buf.id)).toBe(true);
    expect(useNicklistCollapseStore().override(buf.id)).toBe(true);
    expect(usePinsStore().isPinned(buf.id)).toBe(true);
  });

  it('change frames land on the buffer whatever name they carry', async () => {
    const ws = await openSocket();
    ws.deliver(snapshot);
    const { id } = useBuffersStore().findByTarget(1, '#chan')!;
    ws.deliver({
      kind: 'channel-notify-changed',
      networkId: 1,
      target: '#Chan',
      bufferId: 7,
      notifyAlways: false,
    });
    ws.deliver({
      kind: 'nicklist-collapsed-changed',
      networkId: 1,
      target: '#Chan',
      bufferId: 7,
      collapsed: false,
    });
    ws.deliver({ kind: 'pins-changed', networkId: 1, pinned: [], pinnedIds: [] });
    expect(useChannelNotifyStore().notifyAlways(id)).toBe(false);
    expect(useNicklistCollapseStore().override(id)).toBe(false);
    expect(usePinsStore().isPinned(id)).toBe(false);
  });

  it('channel-joined gives a new buffer its id at once', async () => {
    const ws = await openSocket();
    ws.deliver({ kind: 'snapshot', networks: [{ ...snapshot.networks[0], channels: [] }] });
    ws.deliver({ kind: 'irc', type: 'channel-joined', networkId: 1, target: '#new', bufferId: 9 });
    expect(useBuffersStore().findByTarget(1, '#new')?.id).toBe(9);
  });

  it('input history sent under the row’s spelling is the open buffer’s', async () => {
    const ws = await openSocket();
    ws.deliver(snapshot);
    ws.deliver({
      kind: 'backlog',
      networkId: 1,
      target: '#Chan',
      bufferId: 7,
      events: [],
      inputHistory: ['an earlier line'],
    });
    ws.deliver({
      kind: 'input-history-added',
      networkId: 1,
      target: '#Chan',
      bufferId: 7,
      text: 'from another device',
    });
    const { id } = useBuffersStore().findByTarget(1, '#chan')!;
    expect(useInputHistoryStore().forBuffer(id)).toEqual([
      'an earlier line',
      'from another device',
    ]);
  });

  // A frame names its buffer by id (CLIENT_PROTOCOL §5.2): the client holds a
  // buffer because a frame announced it, and finds it by that id from then on.
  describe('a buffer is what a frame names by id', () => {
    const line = (id: number, target: string, bufferId?: number) => ({
      kind: 'irc',
      type: 'message',
      id,
      networkId: 1,
      target,
      bufferId,
      nick: 'bob',
      text: 'hi',
      time: '2026-12-26T00:00:00.000Z',
    });
    const names = () =>
      useBuffersStore()
        .forNetwork(1)
        .map((b) => b.target);

    it('a line for a buffer not held makes it, under its id', async () => {
      const ws = await openSocket();
      ws.deliver(snapshot);
      ws.deliver(line(100, 'bob', 12));
      const buf = useBuffersStore().byId(12)!;
      expect(buf).toMatchObject({ key: '12', target: 'bob' });
      expect(buf.messages.map((m) => m.id)).toEqual([100]);
    });

    it('a frame under another spelling lands on the held buffer, and makes no second one', async () => {
      const ws = await openSocket();
      ws.deliver(snapshot);
      ws.deliver(line(100, '#Chan', 7));
      // Not a spelling the network folds onto #chan: only the id says so.
      ws.deliver(line(101, '#renamed-since', 7));
      ws.deliver({
        kind: 'irc',
        type: 'names',
        networkId: 1,
        target: '#CHAN',
        bufferId: 7,
        members: [{ nick: 'bob', modes: [] }],
      });
      expect(names()).toEqual(['#chan']);
      const buf = useBuffersStore().byId(7)!;
      expect(buf.messages.map((m) => m.id)).toEqual([100, 101]);
      expect(buf.members.map((m) => m.nick)).toEqual(['bob']);
    });

    it('a frame with no id makes no buffer', async () => {
      const ws = await openSocket();
      ws.deliver(snapshot);
      ws.deliver(line(100, 'stranger'));
      ws.deliver({ kind: 'irc', type: 'names', networkId: 1, target: '#nowhere', members: [] });
      expect(names()).toEqual(['#chan']);
    });

    it('typing and a part announce nothing', async () => {
      const ws = await openSocket();
      ws.deliver(snapshot);
      ws.deliver({
        kind: 'irc',
        type: 'typing',
        networkId: 1,
        target: 'bob',
        bufferId: 12,
        nick: 'bob',
        state: 'active',
      });
      ws.deliver({
        kind: 'irc',
        type: 'channel-parted',
        networkId: 1,
        target: '#gone',
        bufferId: 13,
      });
      expect(names()).toEqual(['#chan']);
    });

    it('a buffer this tab is waiting for takes the focus when its first frame lands', async () => {
      const ws = await openSocket();
      ws.deliver(snapshot);
      const buffers = useBuffersStore();
      buffers.activateWhenHere(1, '=bob');
      expect(buffers.findByTarget(1, '=bob')).toBeNull();
      expect(useNetworksStore().activeKey).toBeNull();
      // Another device's buffer arriving does not take it.
      ws.deliver(line(100, 'carol', 14));
      expect(useNetworksStore().activeKey).toBeNull();
      ws.deliver({ ...line(101, '=bob', 15), type: 'notice' });
      expect(useNetworksStore().activeKey).toBe('15');
      // Once only: a later line does not pull the reader back.
      buffers.activate(1, '#chan');
      ws.deliver(line(102, '=bob', 15));
      expect(useNetworksStore().activeKey).toBe('7');
    });

    // The ack for a channel still being joined has no id: its row is written
    // by the join echo.
    it('a channel opened by name is focused when the join makes its buffer', async () => {
      const ws = await openSocket();
      ws.deliver(snapshot);
      ws.readyState = FakeWebSocket.OPEN;
      expect(useBuffersStore().openBuffer(1, '#new')).toBe(true);
      ws.deliver({ kind: 'buffer-opened', networkId: 1, target: '#new' });
      expect(useNetworksStore().activeKey).toBeNull();
      ws.deliver({
        kind: 'irc',
        type: 'channel-joined',
        networkId: 1,
        target: '#new',
        bufferId: 9,
      });
      expect(useNetworksStore().activeKey).toBe('9');
    });

    it('the connect burst renames a buffer renamed while this tab was away', async () => {
      const ws = await openSocket();
      ws.deliver(snapshot);
      ws.deliver(line(100, 'bob', 12));
      useBuffersStore().activate(1, 'bob');
      // Reconnected: buffer 12 is listed under its new name.
      ws.deliver({ kind: 'backlog', networkId: 1, target: 'robert', bufferId: 12, events: [] });
      expect(useBuffersStore().byId(12)).toMatchObject({ key: '12', target: 'robert' });
      expect(useNetworksStore().activeBuffer?.target).toBe('robert');
      // The row's own spelling of a held name is not a rename.
      ws.deliver({ kind: 'backlog', networkId: 1, target: '#Chan', bufferId: 7, events: [] });
      expect(useBuffersStore().byId(7)!.target).toBe('#chan');
      // Nor is a live line that crossed a rename.
      ws.deliver(line(101, 'bob', 12));
      expect(useBuffersStore().byId(12)!.target).toBe('robert');
    });

    it('a name the server has given to another row replaces the one held', async () => {
      const ws = await openSocket();
      ws.deliver(snapshot);
      useBuffersStore().activate(1, '#chan');
      ws.deliver({ kind: 'backlog', networkId: 1, target: '#chan', bufferId: 70, events: [] });
      expect(
        useBuffersStore()
          .forNetwork(1)
          .map((b) => b.id),
      ).toEqual([70]);
      expect(useNetworksStore().activeKey).toBe('70');
    });
  });
});
