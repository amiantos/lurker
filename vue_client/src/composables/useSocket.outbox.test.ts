// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// A chat line is held across a lost socket and sent again on the next one.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { defineComponent, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { useBuffersStore } from '../stores/buffers.js';
import { useToastsStore } from '../stores/toasts.js';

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
  socketSendWithAck,
  connected,
  discardOutboxLine,
  flushOutbox,
  retryOutboxLine,
} from './useSocket.js';
import { outboxHeld } from '../lib/outbox.js';
import { WS_CLOSE_SESSION_REVOKED } from '../../../shared/wsCloseCodes.js';
import { useAuthStore } from '../stores/auth.js';
import { useNetworksStore } from '../stores/networks.js';
import { announceBuffersOnTouch } from '../test-utils/announceBuffers.js';

const RouteView = defineComponent({
  setup() {
    useSocket();
    return () => null;
  },
});

let hidden = false;

async function signedInSocket(): Promise<FakeWebSocket> {
  useAuthStore().user = { id: 1, username: 'lu', role: 'admin' } as never;
  mount(RouteView);
  await nextTick();
  return sockets.at(-1)!;
}

describe('chat lines across a lost socket', () => {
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

  const line = (text: string) => ({ type: 'send', networkId: 1, target: '#chan', text });
  const lines = (ws: FakeWebSocket) => ws.sent.filter((frame) => frame.type === 'send');
  function track(promise: Promise<unknown> | null): { result: unknown } {
    const box: { result: unknown } = { result: null };
    void promise!.then((result) => (box.result = result));
    return box;
  }
  // The snapshot is what says the network is up, and held lines wait for it.
  function snapshot(ws: FakeWebSocket, state = 'connected'): void {
    ws.receive({ kind: 'snapshot', networks: [{ networkId: 1, state, channels: [] }] });
  }
  async function nextSocket(): Promise<FakeWebSocket> {
    const before = sockets.length;
    for (let waited = 0; sockets.length === before && waited < 60_000; waited += 100) {
      await vi.advanceTimersByTimeAsync(100);
    }
    return sockets.at(-1)!;
  }

  it('a line sent into a dead socket is held, and goes once on the next socket under the same clientId', async () => {
    const ws = await signedInSocket();
    ws.accept();
    snapshot(ws);
    const a = track(socketSendWithAck(line('hello')));
    expect(lines(ws)[0]!.idempotencyKey).toBe(lines(ws)[0]!.clientId);
    // No ack and no pong: the socket is replaced 10s after the send.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(connected.value).toBe(false);
    expect(a.result).toBeNull();
    expect(outboxHeld.value.map((held) => held.text)).toEqual(['hello']);
    const next = await nextSocket();
    next.accept();
    next.alive = true;
    // Not on open: the networks' states are still the last socket's.
    expect(lines(next)).toHaveLength(0);
    snapshot(next);
    expect(lines(next)).toHaveLength(1);
    expect(lines(next)[0]!.idempotencyKey).toBe(lines(ws)[0]!.idempotencyKey);
    next.receive({ kind: 'send-result', clientId: lines(next)[0]!.clientId, ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toMatchObject({ ok: true });
    expect(outboxHeld.value).toEqual([]);
  });

  it('a line typed while the socket is down is taken, and goes when it is back', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.drop();
    const a = socketSendWithAck(line('typed while down'));
    expect(a).not.toBeNull();
    expect(outboxHeld.value).toMatchObject([
      { networkId: 1, target: '#chan', kind: 'message', text: 'typed while down' },
    ]);
    const next = await nextSocket();
    next.accept();
    snapshot(next);
    expect(lines(next).map((frame) => frame.text)).toEqual(['typed while down']);
  });

  // A server just restarted is back before its IRC connections are.
  it('a held line waits for its network to connect, then goes', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.drop();
    void socketSendWithAck(line('after the restart'));
    const next = await nextSocket();
    next.accept();
    snapshot(next, 'connecting');
    expect(lines(next)).toHaveLength(0);
    expect(outboxHeld.value).toHaveLength(1);
    useNetworksStore().states[1]!.state = 'connected';
    next.receive({ kind: 'pong' });
    expect(lines(next).map((frame) => frame.text)).toEqual(['after the restart']);
  });

  it('a caller that asks not to be held is refused with the socket down', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.drop();
    expect(socketSendWithAck(line('part of an alias'), { hold: false })).toBeNull();
    expect(outboxHeld.value).toEqual([]);
  });

  it('a request that is not a chat line is still refused with the socket down', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.drop();
    expect(socketSendWithAck({ type: 'flush-send-queue', networkId: 1 })).toBeNull();
  });

  it('a slow ack on a socket that answers its ping fails the line, and the socket stays', async () => {
    const ws = await signedInSocket();
    ws.accept();
    snapshot(ws);
    ws.alive = true;
    const a = track(socketSendWithAck(line('slow')));
    await vi.advanceTimersByTimeAsync(8_300);
    expect(a.result).toEqual({ ok: false, error: 'timeout' });
    expect(connected.value).toBe(true);
    expect(outboxHeld.value).toEqual([]);
  });

  // #1744: other traffic on a slow link is not the server passing the line over.
  it('a slow ack is waited for while the ping sent after the line is unanswered', async () => {
    const ws = await signedInSocket();
    ws.accept();
    snapshot(ws);
    const a = track(socketSendWithAck(line('slow link')));
    await vi.advanceTimersByTimeAsync(8_100);
    ws.receive({ kind: 'pong' });
    ws.receive({ kind: 'names', networkId: 1, target: '#chan', names: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a.result).toBeNull();
    ws.receive({ kind: 'send-result', clientId: lines(ws)[0]!.clientId, ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: true });
    expect(lines(ws)).toHaveLength(1);
  });

  it('a line shows from the keypress, and a refused one stays to be sent again or dropped', async () => {
    const ws = await signedInSocket();
    ws.accept();
    snapshot(ws);
    useBuffersStore().ensure(1, '#chan', 9);
    const a = track(socketSendWithAck(line('refused')));
    expect(outboxHeld.value.map((held) => held.text)).toEqual(['refused']);
    ws.receive({
      kind: 'send-result',
      clientId: lines(ws)[0]!.clientId,
      ok: false,
      error: 'not-connected',
    });
    await vi.advanceTimersByTimeAsync(0);
    // Its row answers for it: nothing for the composer to report or hand back.
    expect(a.result).toEqual({ ok: false, error: 'not-connected', quiet: true });
    expect(outboxHeld.value.map((held) => held.failed)).toEqual(['not-connected']);
    retryOutboxLine(outboxHeld.value[0]!.id);
    expect(lines(ws)).toHaveLength(2);
    expect(lines(ws)[1]!.idempotencyKey).toBe(lines(ws)[0]!.idempotencyKey);
    ws.receive({ kind: 'send-result', clientId: lines(ws)[1]!.clientId, ok: false, error: 'x' });
    expect(discardOutboxLine(outboxHeld.value[0]!.id)?.text).toBe('refused');
    expect(outboxHeld.value).toEqual([]);
  });

  it('a line that fails is toasted unless its buffer is the one on screen', async () => {
    const ws = await signedInSocket();
    ws.accept();
    snapshot(ws);
    const buffer = useBuffersStore().ensure(1, '#chan', 9);
    const refuse = (n: number) =>
      ws.receive({
        kind: 'send-result',
        clientId: lines(ws)[n]!.clientId,
        ok: false,
        error: 'not-connected',
      });
    void socketSendWithAck(line('elsewhere'));
    refuse(0);
    expect(useToastsStore().items.map((toast) => toast.body)).toEqual(['elsewhere']);
    useNetworksStore().activeKey = buffer.key;
    void socketSendWithAck(line('in view'));
    refuse(1);
    expect(useToastsStore().items).toHaveLength(1);
  });

  it('a line the server announces as pending is no longer shown from here', async () => {
    const ws = await signedInSocket();
    ws.accept();
    snapshot(ws);
    void socketSendWithAck(line('taken'));
    expect(outboxHeld.value).toHaveLength(1);
    ws.receive({
      kind: 'irc',
      type: 'send-pending',
      networkId: 1,
      target: ':server:1',
      pending: {
        id: 'p1',
        target: '#chan',
        kind: 'privmsg',
        text: 'taken',
        key: lines(ws)[0]!.idempotencyKey,
      },
    });
    expect(outboxHeld.value).toEqual([]);
  });

  it('/flushq drops a held line, which then never goes', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.drop();
    const a = track(socketSendWithAck(line('never mind')));
    expect(flushOutbox(1).map((held) => held.text)).toEqual(['never mind']);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: false, error: 'flushed', quiet: true });
    const next = await nextSocket();
    next.accept();
    snapshot(next);
    expect(lines(next)).toEqual([]);
  });

  it('the browser is asked to confirm leaving the page while a line is held, and not otherwise', async () => {
    const leave = () => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const ws = await signedInSocket();
    ws.accept();
    expect(leave()).toBe(false);
    ws.drop();
    void socketSendWithAck(line('not gone yet'));
    expect(leave()).toBe(true);
    flushOutbox(1);
    expect(leave()).toBe(false);
  });

  it('signing out fails a held line', async () => {
    const ws = await signedInSocket();
    ws.accept();
    ws.drop();
    const a = track(socketSendWithAck(line('bye')));
    resetSocket();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: false, error: 'disconnected', quiet: true });
    expect(outboxHeld.value).toEqual([]);
  });

  it('a line sent into a dead socket from a page then hidden is held, not failed', async () => {
    const ws = await signedInSocket();
    ws.accept();
    snapshot(ws);
    const a = track(socketSendWithAck(line('then switched tabs')));
    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    // The probe comes due hidden and gives no verdict.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.result).toBeNull();
    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(connected.value).toBe(false);
    expect(a.result).toBeNull();
    expect(outboxHeld.value).toHaveLength(1);
  });

  it('a session revoked with a line held fails it', async () => {
    const ws = await signedInSocket();
    ws.accept();
    snapshot(ws);
    const a = track(socketSendWithAck(line('revoked')));
    vi.stubGlobal('location', { pathname: '/recover/x', assign: vi.fn<() => void>() });
    ws.drop(WS_CLOSE_SESSION_REVOKED);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: false, error: 'disconnected', quiet: true });
  });
});
