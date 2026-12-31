// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Android resets every socket of a backgrounded app a few seconds after it
// leaves the screen, so a PWA returns to a dead socket after most app switches.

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
  // A real browser delivers 'close' on a later task, leaving the socket CLOSING
  // meanwhile. Set to hold the socket there until finishClose().
  deferClose = false;
  // Answers each ping, as a live server does. Off, the link is dead: sends
  // vanish and nothing comes back.
  alive = false;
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
    const frame = JSON.parse(raw) as Record<string, unknown>;
    this.sent.push(frame);
    if (this.alive && frame.type === 'ping') {
      setTimeout(() => {
        if (this.alive && this.readyState === FakeWebSocket.OPEN) this.receive({ kind: 'pong' });
      }, 50);
    }
  }
  // A browser fails a CONNECTING socket on close() and fires 'close' either way.
  close(): void {
    this.closeCalls += 1;
    if (this.readyState === FakeWebSocket.CLOSED) return;
    if (this.deferClose) {
      this.readyState = FakeWebSocket.CLOSING;
      return;
    }
    this.drop();
  }
  finishClose(): void {
    this.drop();
  }
  accept(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open', {});
  }
  receive(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }
  drop(code = 1006): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('close', { code });
  }
  private emit(type: string, ev: { data?: string; code?: number }): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

import {
  useSocket,
  resetPreviewToggleWiring,
  resetSocket,
  everConnected,
  socketSend,
  socketSendWithAck,
  connected,
} from './useSocket.js';
import { useAuthStore } from '../stores/auth.js';
import { announceBuffersOnTouch, announced } from '../test-utils/announceBuffers.js';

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
    announceBuffersOnTouch();
    resetPreviewToggleWiring();
    vi.useFakeTimers();
  });
  afterEach(() => {
    resetSocket();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetPreviewToggleWiring();
  });

  it('keeps the place of a reader scrolled back past the ring, and not a jump', async () => {
    const ws = await signedInSocket();
    const slice = (target: string, pagedAway: boolean) => {
      const b = announced(1, target);
      b.messages = [
        { id: 5, networkId: 1, target, type: 'message', nick: 'a', text: 'x' },
      ] as never;
      b.detached = true;
      b.hasMoreNewer = true;
      b.pagedAway = pagedAway;
      return b;
    };
    const paged = slice('#paged', true);
    const jumped = slice('#jumped', false);
    ws.accept();
    expect(paged.messages).toHaveLength(1);
    expect(paged.detached).toBe(true);
    expect(jumped.messages).toHaveLength(0);
    expect(jumped.detached).toBe(false);
  });

  it('a socket the OS killed in the background does not escalate the backoff', async () => {
    // Several app switches in a row, each well under RECONNECT_STABLE_MS.
    for (let round = 0; round < 6; round++) {
      const ws = round === 0 ? await signedInSocket() : sockets.at(-1)!;
      ws.accept();
      await vi.advanceTimersByTimeAsync(5_000);
      setHidden(true);
      ws.drop();
      setHidden(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(round + 2);
    }
  });

  it('a close delivered while still hidden waits the base delay, then reconnects at once on return', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    ws.drop();
    // Still off screen: the base delay applies, ~1s with jitter.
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
    // It answers the ping the return sends: this socket is alive.
    ws.receive({ kind: 'pong' });
    // Under RECONNECT_STABLE_MS, but too long after the return to blame the
    // background: an ordinary failed attempt.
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
    sockets.at(-1)!.receive({ kind: 'pong' });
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
    // A young socket dropped on screen is a real failure: the retry is backed off.
    ws.drop();
    expect(sockets).toHaveLength(1);
    setHidden(true);
    await vi.advanceTimersByTimeAsync(200);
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
    // The abandoned attempt's close schedules no second reconnect. 9s stays
    // inside the replacement's own connect timeout.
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
    // A failed attempt: the retry is backed off, not instant.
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

  async function untilNextSocket(): Promise<number> {
    const before = sockets.length;
    let waited = 0;
    while (sockets.length === before && waited < 60_000) {
      await vi.advanceTimersByTimeAsync(100);
      waited += 100;
    }
    return waited;
  }

  it('a background kill clears a built-up backoff while the page is still hidden', async () => {
    await signedInSocket();
    // Three young drops in front of the user: the next retry would be ~8s.
    for (let i = 0; i < 3; i++) {
      sockets.at(-1)!.accept();
      sockets.at(-1)!.drop();
      await untilNextSocket();
    }
    const ws = sockets.at(-1)!;
    ws.accept();
    setHidden(true);
    ws.drop();
    // No return to pull it forward: the base delay, ~1s with jitter.
    expect(await untilNextSocket()).toBeLessThanOrEqual(1_300);
  });

  it('a socket that opened in the background and dropped there still escalates', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    ws.drop();
    await untilNextSocket();
    const delays: number[] = [];
    // The backpressure reaper's loop: accept, then drop, all off screen.
    for (let i = 0; i < 3; i++) {
      sockets.at(-1)!.accept();
      sockets.at(-1)!.drop();
      delays.push(await untilNextSocket());
    }
    expect(delays[0]).toBeGreaterThanOrEqual(1_500);
    expect(delays[2]).toBeGreaterThanOrEqual(6_000);
  });

  it('an attempt that fails on screen ends the background excuse', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    ws.drop();
    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    // The server is down too: three attempts refused in front of the user.
    for (let i = 0; i < 3; i++) {
      sockets.at(-1)!.drop();
      await untilNextSocket();
    }
    // A trip away pulls the pending retry forward, but keeps the count...
    sockets.at(-1)!.drop();
    setHidden(true);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(6);
    // ...so the retry after it is still backed off: 32s capped to 30s, ±25%.
    sockets.at(-1)!.drop();
    expect(await untilNextSocket()).toBeGreaterThanOrEqual(22_000);
  });

  it('an attempt already closing when the page returns is abandoned too', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    ws.drop();
    await vi.advanceTimersByTimeAsync(2_000);
    const stuck = sockets.at(-1)!;
    expect(stuck.readyState).toBe(FakeWebSocket.CONNECTING);
    // The connect timer fires before the page learns it is visible, and the
    // close has not been delivered yet.
    stuck.deferClose = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stuck.readyState).toBe(FakeWebSocket.CLOSING);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(3);
    // Its late close neither clobbers the replacement nor schedules another.
    stuck.finishClose();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(sockets).toHaveLength(3);
  });

  it('a socket the liveness probe finds dead is replaced without waiting for its closing handshake', async () => {
    const ws = await signedInSocket();
    ws.accept();
    // A history fetch is a request with a guaranteed reply, so it arms the probe.
    socketSend({ type: 'history' });
    // The link is dead: nothing comes back, and the browser's closing handshake
    // never answers, so the socket sits in CLOSING.
    ws.deferClose = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.readyState).toBe(FakeWebSocket.CLOSING);
    // The replacement goes out after the first backoff, not after the handshake.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sockets).toHaveLength(2);
  });

  // #1519: a return after less than 30s did not test the socket at all.
  it('a short trip away pings the socket, and replaces one that does not answer', async () => {
    const ws = await signedInSocket();
    ws.accept();
    await vi.advanceTimersByTimeAsync(5_000);
    setHidden(true);
    await vi.advanceTimersByTimeAsync(12_000);
    setHidden(false);
    expect(ws.sent).toEqual([{ type: 'ping' }]);
    // The OS reset it in the background without telling the page. Found dead
    // just after a return, it is replaced at once.
    await vi.advanceTimersByTimeAsync(10_000);
    // A zero delay set from inside a timer lands a millisecond on.
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
  });

  it('a request made while the ping is unanswered does not put the verdict off', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    await vi.advanceTimersByTimeAsync(12_000);
    setHidden(false);
    // The user taps a buffer: a history fetch, which arms the probe too.
    await vi.advanceTimersByTimeAsync(8_000);
    socketSend({ type: 'history' });
    // Still 10s from the return, inside the grace that blames the background:
    // replaced at once, not 18s on and after a backoff.
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
  });

  it('a probe that comes due while the page is frozen gives no verdict; the return asks again', async () => {
    const ws = await signedInSocket();
    ws.accept();
    // A history fetch, then away before its reply is handed over.
    socketSend({ type: 'history' });
    setHidden(true);
    // The probe's timer runs on thaw, before the page is told it is visible.
    await vi.advanceTimersByTimeAsync(12_000);
    expect(sockets).toHaveLength(1);
    setHidden(false);
    expect(ws.sent.at(-1)).toEqual({ type: 'ping' });
    // What was queued for the page lands now: the socket was alive all along.
    ws.receive({ kind: 'pong' });
    ws.alive = true;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sockets).toHaveLength(1);
    expect(connected.value).toBe(true);
  });

  it('a short trip away leaves a socket that answers the ping alone', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    await vi.advanceTimersByTimeAsync(12_000);
    ws.alive = true;
    setHidden(false);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sockets).toHaveLength(1);
    expect(connected.value).toBe(true);
  });

  // #1801: a wifi change under a visible tab left every send timing out until
  // a reload.
  it('a socket that dies under a page on screen is replaced with nothing sent', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.alive = true;
    await vi.advanceTimersByTimeAsync(121_000);
    expect(sockets).toHaveLength(1);
    ws.alive = false;
    // The next ping within 15s. A stall of under 20s is ridden out.
    await vi.advanceTimersByTimeAsync(14_000 + 19_000);
    expect(connected.value).toBe(true);
    // Then the verdict, and the base backoff.
    await vi.advanceTimersByTimeAsync(1_000 + 1_300);
    expect(sockets).toHaveLength(2);
  });

  it('a hidden page is not pinged', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ws.sent).toEqual([]);
    expect(sockets).toHaveLength(1);
  });

  it('the pings stop with the socket', async () => {
    const ws = await signedInSocket();
    ws.accept();
    const running = vi.getTimerCount();
    resetSocket();
    expect(vi.getTimerCount()).toBe(running - 1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ws.sent).toEqual([]);
  });

  it('a send into a dead socket times out, and the socket is replaced 10s after the send', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.alive = true;
    await vi.advanceTimersByTimeAsync(121_000);
    ws.alive = false;
    const result = socketSendWithAck({ type: 'set-topic' });
    expect(ws.sent.at(-1)).toEqual({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await result).toEqual({ ok: false, error: 'timeout' });
    expect(connected.value).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(connected.value).toBe(false);
    await vi.advanceTimersByTimeAsync(1_300);
    expect(sockets).toHaveLength(2);
  });

  it('a send while the heartbeat ping is out is not kept waiting on it, and sends no second ping', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.alive = true;
    await vi.advanceTimersByTimeAsync(121_000);
    ws.alive = false;
    // The heartbeat pings at 135s and would wait until 155s.
    await vi.advanceTimersByTimeAsync(15_000);
    const frames = ws.sent.length;
    void socketSendWithAck({ type: 'set-topic' });
    expect(ws.sent).toHaveLength(frames + 1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(connected.value).toBe(false);
  });

  it('a send late in the heartbeat ping’s wait does not put its verdict off', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.alive = true;
    await vi.advanceTimersByTimeAsync(121_000);
    ws.alive = false;
    // The heartbeat pings at 135s: dead at 155s. The send comes at 149s.
    await vi.advanceTimersByTimeAsync(28_000);
    void socketSendWithAck({ type: 'set-topic' });
    await vi.advanceTimersByTimeAsync(5_900);
    expect(connected.value).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(connected.value).toBe(false);
  });

  it('a send whose ping was answered pings again when its ack times out', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.alive = true;
    void socketSendWithAck({ type: 'set-topic' });
    await vi.advanceTimersByTimeAsync(1_000);
    // The link dies with the ack still owed.
    ws.alive = false;
    await vi.advanceTimersByTimeAsync(7_000);
    expect(ws.sent.at(-1)).toEqual({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(connected.value).toBe(false);
  });

  it('a burst of requests sends one ping', async () => {
    const ws = await signedInSocket();
    ws.accept();
    for (let i = 0; i < 5; i++) void socketSendWithAck({ type: 'set-topic' });
    expect(ws.sent.filter((frame) => frame.type === 'ping')).toHaveLength(1);
  });

  it('a send that times out on a socket that answers the ping leaves it alone', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.alive = true;
    const result = socketSendWithAck({ type: 'set-topic' });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await result).toEqual({ ok: false, error: 'timeout' });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sockets).toHaveLength(1);
    expect(connected.value).toBe(true);
  });

  it('a dead socket fails a request with a long wait when the ping goes unanswered', async () => {
    const ws = await signedInSocket();
    ws.accept();
    const result = socketSendWithAck({ type: 'get-mode-list' }, { timeoutMs: 35_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toEqual({ ok: false, error: 'disconnected' });
    expect(connected.value).toBe(false);
  });

  it('coming back online pings a socket that still claims to be open, and replaces one that does not answer', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.alive = true;
    await vi.advanceTimersByTimeAsync(121_000);
    ws.alive = false;
    const pings = ws.sent.length;
    window.dispatchEvent(new Event('online'));
    expect(ws.sent).toHaveLength(pings + 1);
    // 10s from the event, ahead of the next heartbeat's verdict.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(connected.value).toBe(false);
  });

  it('coming back online leaves a socket that answers the ping alone', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.alive = true;
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sockets).toHaveLength(1);
    expect(connected.value).toBe(true);
  });

  it('coming back online just after a return does not put the verdict off', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    await vi.advanceTimersByTimeAsync(12_000);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(6_000);
    window.dispatchEvent(new Event('online'));
    // Still 10s from the return, so the loss is the background's: replaced at once.
    await vi.advanceTimersByTimeAsync(4_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
  });

  it('coming back online off screen sends nothing', async () => {
    const ws = await signedInSocket();
    ws.accept();
    setHidden(true);
    window.dispatchEvent(new Event('online'));
    expect(ws.sent).toEqual([]);
  });

  // #1519: open() took a CLOSING socket for none and overwrote it with its
  // listeners still attached, so its late close dropped the replacement and
  // asked for a third.
  it('a route change while a socket is closing replaces it once, and its late close changes nothing', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.deferClose = true;
    ws.close();
    // Opening Settings or Admin mounts a view, and each one opens the socket.
    mount(RouteView);
    await nextTick();
    expect(sockets).toHaveLength(2);
    sockets[1]!.accept();
    sockets[1]!.alive = true;
    ws.finishClose();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sockets).toHaveLength(2);
    expect(connected.value).toBe(true);
  });

  it('a socket already closing when the page returns reconnects at once on its close', async () => {
    const ws = await signedInSocket();
    ws.accept();
    await vi.advanceTimersByTimeAsync(5_000);
    setHidden(true);
    ws.deferClose = true;
    ws.close();
    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    ws.finishClose();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
  });

  it('a session revoked after a reconnect is not revived by a return to the page', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.drop();
    await untilNextSocket();
    expect(sockets).toHaveLength(2);
    // The recovering tab is the one the revocation leaves where it is.
    window.history.pushState({}, '', '/recover/token');
    sockets.at(-1)!.accept();
    sockets.at(-1)!.drop(4001);
    setHidden(true);
    setHidden(false);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(2);
    window.history.pushState({}, '', '/');
  });

  it('remembers the session has been connected, until it is reset', async () => {
    const ws = await signedInSocket();
    expect(everConnected.value).toBe(false);
    ws.accept();
    ws.drop();
    expect(everConnected.value).toBe(true);
    resetSocket();
    expect(everConnected.value).toBe(false);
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
