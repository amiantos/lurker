// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The capsule that names a dropped link, and the grace that keeps it from
// flashing on every page load and app switch.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';

const socket = vi.hoisted(() => ({
  connected: { value: false },
  everConnected: { value: false },
}));
vi.mock('../composables/useSocket.js', async () => {
  const { ref } = await import('vue');
  socket.connected = ref(false);
  socket.everConnected = ref(false);
  return socket;
});

import ConnectionBanner from './ConnectionBanner.vue';

let wrapper: VueWrapper | null = null;
let onLine = true;

function banner(): VueWrapper {
  wrapper = mount(ConnectionBanner, {
    attachTo: document.body,
  });
  return wrapper;
}
const words = (w: VueWrapper) => (w.find('.capsule').exists() ? w.find('.capsule').text() : null);

function setOnline(value: boolean): void {
  onLine = value;
  window.dispatchEvent(new Event(value ? 'online' : 'offline'));
}

describe('ConnectionBanner', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    socket.connected.value = false;
    socket.everConnected.value = false;
    onLine = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => onLine });
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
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
    expect(w.find('.capsule').classes()).toContain('offline');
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

  it('stays quiet while connected, online or not', async () => {
    socket.connected.value = true;
    socket.everConnected.value = true;
    const w = banner();
    setOnline(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(words(w)).toBeNull();
  });
});
