// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// A read pointer held back by the pacer (#1721) when the session ends: it is
// the leaving account's, so it goes on that socket and never on the next.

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
  sent: Record<string, unknown>[] = [];
  constructor() {
    sockets.push(this);
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {
    this.readyState = 3;
  }
  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }
}

import { useSocket, resetPreviewToggleWiring, resetSocket } from './useSocket.js';
import { MARK_READ_INTERVAL_MS, markRead } from '../lib/markReadQueue.js';

const RouteView = defineComponent({
  setup() {
    useSocket();
    return () => null;
  },
});

async function openSocket(): Promise<FakeWebSocket> {
  mount(RouteView);
  await nextTick();
  const ws = sockets.at(-1)!;
  ws.readyState = FakeWebSocket.OPEN;
  return ws;
}

const marks = (ws: FakeWebSocket) =>
  ws.sent.filter((f) => f.type === 'mark-read').map((f) => f.messageId);
const read = (messageId: number) =>
  markRead('10', { bufferId: 10, networkId: 1, target: '#chan', messageId });

describe('a held read pointer when the session ends', () => {
  beforeEach(() => {
    resetSocket();
    sockets.length = 0;
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{}', { status: 200 }))),
    );
    setActivePinia(createPinia());
    resetPreviewToggleWiring();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetPreviewToggleWiring();
  });

  it('goes on the socket being closed, and not on the next account’s', async () => {
    const first = await openSocket();
    vi.useFakeTimers();
    read(1);
    read(2);
    expect(marks(first)).toEqual([1]);

    resetSocket();
    expect(marks(first)).toEqual([1, 2]);

    const next = await openSocket();
    vi.advanceTimersByTime(MARK_READ_INTERVAL_MS * 2);
    expect(marks(next)).toEqual([]);
  });

  it('is dropped with the session when the socket was already down', async () => {
    const first = await openSocket();
    vi.useFakeTimers();
    read(1);
    first.readyState = 3;
    read(2);

    resetSocket();
    const next = await openSocket();
    vi.advanceTimersByTime(MARK_READ_INTERVAL_MS * 2);
    expect(marks(first)).toEqual([1]);
    expect(marks(next)).toEqual([]);
  });
});
