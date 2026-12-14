// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The box that names a dropped link, and the grace that keeps it from
// flashing on every page load and app switch.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

const socket = vi.hoisted(() => ({
  connected: { value: false },
  everConnected: { value: false },
  openFailures: { value: 0 },
}));
vi.mock('../composables/useSocket.js', async () => {
  const { ref } = await import('vue');
  socket.connected = ref(false);
  socket.everConnected = ref(false);
  socket.openFailures = ref(0);
  return socket;
});

import ConnectionBanner from './ConnectionBanner.vue';
import { resetConnectionBanner } from '../composables/useConnectionBanner.js';
import { useAuthStore } from '../stores/auth.js';

let wrapper: VueWrapper | null = null;
let onLine = true;
let hidden = false;

function banner(props: { blockedOnly?: boolean } = {}): VueWrapper {
  wrapper = mount(ConnectionBanner, {
    attachTo: document.body,
    props,
  });
  return wrapper;
}
const words = (w: VueWrapper) => (w.find('.box').exists() ? w.find('.box').text() : null);

function setHidden(value: boolean): void {
  hidden = value;
  document.dispatchEvent(new Event('visibilitychange'));
}

function setOnline(value: boolean): void {
  onLine = value;
  window.dispatchEvent(new Event(value ? 'online' : 'offline'));
}

describe('ConnectionBanner', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    socket.connected.value = false;
    socket.everConnected.value = false;
    socket.openFailures.value = 0;
    onLine = true;
    hidden = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => onLine });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    setActivePinia(createPinia());
    useAuthStore().user = { id: 1, username: 'lu', role: 'user' } as never;
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    resetConnectionBanner();
    vi.useRealTimers();
  });

  it('a connect that lands inside the grace never shows it', async () => {
    const w = banner();
    await vi.advanceTimersByTimeAsync(500);
    expect(words(w)).toBeNull();
    socket.connected.value = true;
    socket.everConnected.value = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(words(w)).toBeNull();
  });

  it('says "Connecting…" when the first connection outlasts the grace', async () => {
    const w = banner();
    await vi.advanceTimersByTimeAsync(599);
    expect(words(w)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(words(w)).toBe('Connecting…');
  });

  it("the app's box names the proxy once the first connection has failed three times", async () => {
    const w = banner({ blockedOnly: true });
    socket.openFailures.value = 2;
    await vi.advanceTimersByTimeAsync(600);
    // "Connecting…" is a screen's to say.
    expect(words(w)).toBeNull();
    socket.openFailures.value = 3;
    await nextTick();
    expect(w.find('.connection-banner').classes()).toContain('app');
    expect(words(w)).toContain("The live connection won't open.");
    expect(w.find('.box').classes()).toContain('blocked');
    const link = w.find('.box a');
    expect(link.attributes('href')).toBe(
      'https://docs.lurker.chat/SELF_HOSTING#alternative-any-reverse-proxy',
    );
    expect(link.attributes('target')).toBe('_blank');
    // It opened after all.
    socket.connected.value = true;
    await nextTick();
    expect(words(w)).toBeNull();
  });

  it("a screen's banner leaves that state to the app's box", async () => {
    const w = banner();
    socket.openFailures.value = 2;
    await vi.advanceTimersByTimeAsync(600);
    expect(words(w)).toBe('Connecting…');
    socket.openFailures.value = 3;
    await nextTick();
    expect(words(w)).toBeNull();
  });

  it('a session that has connected before never gets the proxy box', async () => {
    socket.everConnected.value = true;
    socket.openFailures.value = 9;
    const app = banner({ blockedOnly: true });
    await vi.advanceTimersByTimeAsync(600);
    expect(words(app)).toBeNull();
    app.unmount();
    const w = banner();
    await nextTick();
    expect(words(w)).toBe('Reconnecting…');
  });

  it('says "Reconnecting…" after a drop, and goes at once when the link is back', async () => {
    socket.connected.value = true;
    socket.everConnected.value = true;
    const w = banner();
    socket.connected.value = false;
    await vi.advanceTimersByTimeAsync(600);
    expect(words(w)).toBe('Reconnecting…');
    socket.connected.value = true;
    await nextTick();
    expect(words(w)).toBeNull();
  });

  it('a reconnect inside the grace stays quiet, and the next drop gets a full grace', async () => {
    socket.connected.value = true;
    socket.everConnected.value = true;
    const w = banner();
    socket.connected.value = false;
    await vi.advanceTimersByTimeAsync(400);
    socket.connected.value = true;
    await vi.advanceTimersByTimeAsync(400);
    expect(words(w)).toBeNull();
    socket.connected.value = false;
    await vi.advanceTimersByTimeAsync(599);
    expect(words(w)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(words(w)).toBe('Reconnecting…');
  });

  it('says "No internet connection" while the browser is offline', async () => {
    socket.everConnected.value = true;
    const w = banner();
    setOnline(false);
    await vi.advanceTimersByTimeAsync(600);
    expect(words(w)).toBe('No internet connection');
    expect(w.find('.box').classes()).toContain('offline');
    // Back online, still no socket: reworded in place, no second grace.
    setOnline(true);
    await nextTick();
    expect(words(w)).toBe('Reconnecting…');
  });

  it('a change of words during the grace does not start it over', async () => {
    socket.everConnected.value = true;
    const w = banner();
    await vi.advanceTimersByTimeAsync(400);
    setOnline(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(words(w)).toBe('No internet connection');
  });

  it('time off screen does not count: a return gets a grace of its own', async () => {
    socket.connected.value = true;
    socket.everConnected.value = true;
    const w = banner();
    // An app switch; the OS kills the socket while the page is away.
    setHidden(true);
    socket.connected.value = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(words(w)).toBeNull();
    // Back, and the reconnect lands inside the grace: never shown.
    setHidden(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(words(w)).toBeNull();
    socket.connected.value = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(words(w)).toBeNull();
  });

  it('a return to a link that stays down shows it after the grace', async () => {
    socket.everConnected.value = true;
    const w = banner();
    await vi.advanceTimersByTimeAsync(600);
    expect(words(w)).toBe('Reconnecting…');
    setHidden(true);
    await nextTick();
    expect(words(w)).toBeNull();
    setHidden(false);
    await vi.advanceTimersByTimeAsync(599);
    expect(words(w)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(words(w)).toBe('Reconnecting…');
  });

  it('a screen opened during an outage shows it at once', async () => {
    socket.everConnected.value = true;
    const first = banner();
    await vi.advanceTimersByTimeAsync(600);
    expect(words(first)).toBe('Reconnecting…');
    // Back to the list and into another buffer: a new banner, the same outage.
    first.unmount();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(words(banner())).toBe('Reconnecting…');
  });

  it('says nothing for a signed-out session', async () => {
    socket.everConnected.value = true;
    useAuthStore().user = null;
    const w = banner();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(words(w)).toBeNull();
  });

  it('stays quiet while connected, online or not', async () => {
    socket.connected.value = true;
    socket.everConnected.value = true;
    const w = banner();
    setOnline(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(words(w)).toBeNull();
  });
});
