// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// A DCC chat offer toast is sticky (#270). If `dcc-chat-offer-closed` is missed
// (socket drop, server restart), Accept on the stale toast would send the peer a
// fresh offer, so the toast reconciles against each snapshot's pending offers.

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
import { useToastsStore } from '../stores/toasts.js';

const RouteView = defineComponent({
  setup() {
    useSocket();
    return () => null;
  },
});

function netSnapshot(dccChatOffers: string[]) {
  return {
    networkId: 1,
    state: 'connected',
    channels: [],
    peerPresence: {},
    pinned: [],
    collapsedNicklists: {},
    channelNotify: {},
    ignoredMasks: [],
    nickNotes: [],
    relayBots: [],
    dccChats: [],
    dccChatOffers,
  };
}

const offerFrame = {
  kind: 'irc',
  type: 'dcc-chat-offer',
  networkId: 1,
  target: ':server:1',
  from: 'bob',
  passive: false,
};

const offerToasts = () => useToastsStore().items.filter((t) => t.title === 'DCC chat from bob');

async function openSocket(): Promise<FakeWebSocket> {
  mount(RouteView);
  await nextTick();
  return sockets.at(-1)!;
}

describe('DCC chat offer toast — reconciled against every snapshot', () => {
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

  it('shows the offer as a toast', async () => {
    const ws = await openSocket();
    ws.deliver(offerFrame);
    expect(offerToasts()).toHaveLength(1);
  });

  // Secure DCC (#1157): Accept asks for what the toast showed, so the server
  // refuses a plain offer that replaced the secure one meanwhile.
  it('names a secure offer, and accepts it as secure', async () => {
    const ws = await openSocket();
    ws.deliver({ ...offerFrame, secure: true });
    const toast = useToastsStore().items.find((t) => t.title === 'Secure DCC chat from bob');
    expect(toast).toBeDefined();
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    fetchMock.mockClear();
    useToastsStore().runAction(toast!.id, 0); // Accept
    await nextTick();
    const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/api/dcc/chat'));
    expect(call).toBeDefined();
    expect(JSON.parse((call![1] as RequestInit).body as string)).toMatchObject({
      nick: 'bob',
      secure: true,
    });
  });

  it('retires the toast when a snapshot no longer lists the offer', async () => {
    const ws = await openSocket();
    ws.deliver(offerFrame);
    expect(offerToasts()).toHaveLength(1);

    ws.deliver({ kind: 'snapshot', networks: [netSnapshot([])] });
    expect(offerToasts()).toHaveLength(0);
  });

  // Otherwise every reconnect would discard an unanswered offer.
  it('keeps the toast while the snapshot still lists the offer', async () => {
    const ws = await openSocket();
    ws.deliver(offerFrame);
    ws.deliver({ kind: 'snapshot', networks: [netSnapshot(['bob'])] });
    expect(offerToasts()).toHaveLength(1);
  });

  it('matches the peer case-insensitively', async () => {
    const ws = await openSocket();
    ws.deliver(offerFrame);
    ws.deliver({ kind: 'snapshot', networks: [netSnapshot(['BOB'])] });
    expect(offerToasts()).toHaveLength(1);
  });

  // resetSession never clears the toast store, and this toast is sticky: it
  // would stay for the next user, Accept bound to the previous session (#973).
  it('is dismissed on logout, not just forgotten', async () => {
    const ws = await openSocket();
    ws.deliver(offerFrame);
    expect(offerToasts()).toHaveLength(1);
    resetSocket(); // what resetSession runs on logout
    expect(offerToasts()).toHaveLength(0);
  });
});
