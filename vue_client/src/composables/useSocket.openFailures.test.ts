// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// openFailures (#1681): first attempts that fail before opening, which is what
// tells ConnectionBanner the connection can't open at all.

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
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 0;
  listeners = new Map<string, Array<(ev: { code?: number }) => void>>();
  constructor() {
    sockets.push(this);
  }
  addEventListener(
    type: string,
    fn: (ev: { code?: number }) => void,
    opts?: { signal?: AbortSignal },
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
    opts?.signal?.addEventListener('abort', () => this.listeners.delete(type));
  }
  removeEventListener(): void {}
  close(): void {}
  send(): void {}
  fire(type: 'open' | 'close'): void {
    this.readyState = type === 'open' ? FakeWebSocket.OPEN : FakeWebSocket.CLOSED;
    for (const fn of this.listeners.get(type) ?? []) fn({ code: 1006 });
  }
}

import { openFailures, resetPreviewToggleWiring, resetSocket, useSocket } from './useSocket.js';
import { useAuthStore } from '../stores/auth.js';

const RouteView = defineComponent({
  setup() {
    useSocket();
    return () => null;
  },
});

let onLine = true;
let hidden = false;

// Fail the attempt in flight, then wait out the backoff for the next one.
async function failAttempt(): Promise<void> {
  sockets.at(-1)!.fire('close');
  await vi.advanceTimersByTimeAsync(31_000);
}

describe('openFailures', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    resetSocket();
    sockets.length = 0;
    onLine = true;
    hidden = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => onLine });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{}', { status: 200 }))),
    );
    setActivePinia(createPinia());
    useAuthStore().user = { id: 1, username: 'lu', role: 'user' } as never;
    resetPreviewToggleWiring();
    mount(RouteView);
    await nextTick();
  });
  afterEach(() => {
    resetSocket();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetPreviewToggleWiring();
  });

  it('counts each first attempt that closes without opening', async () => {
    expect(sockets).toHaveLength(1);
    await failAttempt();
    await failAttempt();
    await failAttempt();
    expect(openFailures.value).toBe(3);
    expect(sockets).toHaveLength(4);
  });

  it('starts over once an attempt opens, and a later drop is not counted', async () => {
    await failAttempt();
    await failAttempt();
    sockets.at(-1)!.fire('open');
    expect(openFailures.value).toBe(0);
    await failAttempt();
    await failAttempt();
    expect(openFailures.value).toBe(0);
  });

  it('does not count an attempt that fails while offline', async () => {
    onLine = false;
    await failAttempt();
    expect(openFailures.value).toBe(0);
  });

  it('does not count an attempt that fails off screen', async () => {
    hidden = true;
    await failAttempt();
    expect(openFailures.value).toBe(0);
  });

  it('a sign-out forgets them', async () => {
    await failAttempt();
    expect(openFailures.value).toBe(1);
    resetSocket();
    expect(openFailures.value).toBe(0);
  });
});
