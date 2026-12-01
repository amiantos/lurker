// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Reconnecting when a mobile page comes back on screen. Android resets every
// socket of a backgrounded app a few seconds after it leaves the screen, so a
// PWA returns to a dead socket after almost every app switch. Measured before
// this fix: the reconnect waited 13-33s after the user came back, because each
// background kill counted as a failed attempt (the backoff climbed to its 30s
// cap) and the return path only pulled the reconnect forward after > 30s away.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { defineComponent, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('./useLinkPreview.js', () => ({
  primePreviews: vi.fn<(texts: unknown[], toggles: unknown) => void>(),
  previewRevision: { value: 0 },
}));

type Listener = (ev: { data?: string; code?: number }) => void;

const sockets: FakeWebSocket[] = [];
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  sent: Record<string, unknown>[] = [];
  closeCalls = 0;
  private listeners = new Map<string, Set<Listener>>();
  constructor(public url: string) {
    sockets.push(this);
  }
  addEventListener(type: string, fn: Listener, opts?: { signal?: AbortSignal }): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(fn);
    this.listeners.set(type, set);
    opts?.signal?.addEventListener('abort', () => set.delete(fn));
  }
  removeEventListener(): void {}
  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }
  // A browser fails a CONNECTING socket on close() and fires 'close' either way.
  close(): void {
    this.closeCalls += 1;
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.drop();
  }
  accept(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open', {});
  }
  // The connection dies under the page (the OS reset it, the server went away).
  drop(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('close', { code: 1006 });
  }
  private emit(type: string, ev: { data?: string; code?: number }): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

import { useSocket, resetPreviewToggleWiring, resetSocket } from './useSocket.js';
import { useAuthStore } from '../stores/auth.js';

const RouteView = defineComponent({
  setup() {
    useSocket();
    return () => null;
  },
});

let hidden = false;
function setHidden(value: boolean): void {
  hidden = value;
  document.dispatchEvent(new Event('visibilitychange'));
}

async function signedInSocket(): Promise<FakeWebSocket> {
  useAuthStore().user = { id: 1, username: 'lu', role: 'admin' } as never;
  mount(RouteView);
  await nextTick();
  return sockets.at(-1)!;
}

describe('reconnect on return to the page', () => {
  beforeEach(() => {
    resetSocket();
    sockets.length = 0;
    hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{}', { status: 200 }))),
    );
    setActivePinia(createPinia());
    resetPreviewToggleWiring();
    vi.useFakeTimers();
  });
  afterEach(() => {
    resetSocket();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetPreviewToggleWiring();
  });

  it('a socket the OS killed in the background does not escalate the backoff', async () => {
    // Several app switches in a row, each well under RECONNECT_STABLE_MS.
    for (let round = 0; round < 6; round++) {
      const ws = round === 0 ? await signedInSocket() : sockets.at(-1)!;
      ws.accept();
      await vi.advanceTimersByTimeAsync(5_000);
      setHidden(true);
      ws.drop(); // Android resets the socket ~6s after the app leaves the screen
      setHidden(false);
      // Back on screen: the replacement goes out at once, not after a backoff.
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(round + 2);
    }
  });

  it('a close delivered while still hidden waits the base delay, then reconnects at once on return', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    ws.drop();
    // Still off screen: the ordinary (base) delay, ~1s with jitter, applies.
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(1);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
  });

  it('a close delivered just after the return reconnects at once', async () => {
    const ws = await signedInSocket();
    ws.accept();
    await vi.advanceTimersByTimeAsync(5_000);
    setHidden(true);
    // The page is frozen: the reset reaches it only once it is back on screen.
    await vi.advanceTimersByTimeAsync(20_000);
    setHidden(false);
    expect(sockets).toHaveLength(1);
    ws.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
  });

  it('a socket that survived a trip away still backs off when it drops later', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    setHidden(false);
    // Back on screen for a while (but under RECONNECT_STABLE_MS): the drop is
    // not the background's doing, so it is a failed attempt like any other.
    await vi.advanceTimersByTimeAsync(20_000);
    ws.drop();
    await vi.advanceTimersByTimeAsync(1_400);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(sockets).toHaveLength(2);
  });

  it('a return during a server outage keeps the backoff it has built up', async () => {
    await signedInSocket();
    // The tab was hidden once, long before the server started dropping.
    sockets.at(-1)!.accept();
    setHidden(true);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(20_000);
    for (let i = 0; i < 3; i++) {
      const ws = sockets.at(-1)!;
      if (ws.readyState !== FakeWebSocket.OPEN) ws.accept();
      ws.drop();
      await vi.advanceTimersByTimeAsync(11_000); // past the 2s, 4s and 8s retries
      expect(sockets).toHaveLength(i + 2);
    }
    // Three failures in. A trip away pulls the next retry forward...
    sockets.at(-1)!.accept();
    sockets.at(-1)!.drop();
    setHidden(true);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(5);
    // ...but the one after it is still backed off: 32s capped to 30s, ±25%.
    sockets.at(-1)!.drop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockets).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(sockets).toHaveLength(6);
  });

  it('a short trip away pulls a pending reconnect forward (it used to need > 30s hidden)', async () => {
    const ws = await signedInSocket();
    ws.accept();
    // The server drops a young socket while the user is looking: a real
    // failure, so a backed-off retry is scheduled.
    ws.drop();
    expect(sockets).toHaveLength(1);
    setHidden(true);
    await vi.advanceTimersByTimeAsync(200); // gone for well under 30s
    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
  });

  it('an attempt stuck in CONNECTING since the background is abandoned on return', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    ws.drop();
    await vi.advanceTimersByTimeAsync(2_000); // base-delay retry fires off screen
    const stuck = sockets.at(-1)!;
    expect(sockets).toHaveLength(2);
    expect(stuck.readyState).toBe(FakeWebSocket.CONNECTING);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(stuck.closeCalls).toBe(1);
    expect(sockets).toHaveLength(3);
    // The abandoned attempt's close did not schedule a second reconnect (well
    // inside the replacement's own connect timeout).
    await vi.advanceTimersByTimeAsync(9_000);
    expect(sockets).toHaveLength(3);
  });

  it('an attempt started on screen is left alone on return', async () => {
    const ws = await signedInSocket();
    setHidden(true);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.closeCalls).toBe(0);
    expect(sockets).toHaveLength(1);
  });

  it('a connection attempt that never completes is failed after the connect timeout', async () => {
    const ws = await signedInSocket();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(ws.closeCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.closeCalls).toBe(1);
    // ...and counts as a failed attempt: a backed-off retry, not an instant one.
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(sockets).toHaveLength(2);
  });

  it('a server-side drop while visible still backs off', async () => {
    const delays: number[] = [];
    await signedInSocket();
    for (let i = 0; i < 4; i++) {
      const ws = sockets.at(-1)!;
      ws.accept();
      ws.drop();
      const before = sockets.length;
      let waited = 0;
      while (sockets.length === before) {
        await vi.advanceTimersByTimeAsync(100);
        waited += 100;
      }
      delays.push(waited);
    }
    // A young drop is a failed attempt: 2s, 4s, 8s, 16s with ±25% jitter.
    expect(delays[0]).toBeGreaterThanOrEqual(1_500);
    expect(delays[0]).toBeLessThanOrEqual(2_600);
    expect(delays[3]).toBeGreaterThanOrEqual(12_000);
  });

  it('coming back online reconnects at once', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.drop();
    expect(sockets).toHaveLength(1);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
  });

  it('a signed-out session is not revived by a return to the page', async () => {
    await signedInSocket();
    resetSocket();
    useAuthStore().user = null;
    setHidden(true);
    setHidden(false);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });
});
