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
});
