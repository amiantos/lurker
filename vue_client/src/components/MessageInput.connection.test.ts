// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The input bar shows a dropped link to the lurker service. On mobile the
// sidebar's status dot is a screen away while a buffer is open, so coming back
// to the app inside a channel gave no sign that it was still reconnecting.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useSettingsStore } from '../stores/settings.js';
import { useViewport } from '../composables/useViewport.js';
import { useConnectionPhase, resetConnectionPhase } from '../composables/useConnectionPhase.js';
import type { ConnectionPhase } from '../composables/useConnectionPhase.js';
import MessageInput from './MessageInput.vue';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
  socketSendWithAck: vi.fn<() => Promise<never> | null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

let mounted: VueWrapper[] = [];
const flush = () => new Promise((r) => setTimeout(r, 0));

function seed(key: string) {
  const networks = useNetworksStore();
  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = { 1: { nick: 'me' } } as never;
  for (const target of ['#mango', ':server:1']) {
    useBuffersStore().buffers[`1::${target}`] = {
      networkId: 1,
      target,
      members: [],
      messages: [],
    } as never;
  }
  networks.activeKey = key;
}

async function composer(connection?: ConnectionPhase) {
  const wrapper = mount(MessageInput, {
    attachTo: document.body,
    props: connection ? { connection } : {},
  });
  mounted.push(wrapper);
  await flush();
  return wrapper;
}

const placeholderOf = (w: VueWrapper) =>
  (w.find('textarea').element as HTMLTextAreaElement).placeholder;

describe('the input bar while the link is down', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    seed('1::#mango');
    const settings = useSettingsStore();
    settings.loaded = true;
    settings.values = { 'hints.commands_seen': true };
  });
  afterEach(() => {
    for (const w of mounted) w.unmount();
    mounted = [];
    useViewport().isMobile.value = false;
  });

  it('says nothing extra when connected (and when no phase is given)', async () => {
    for (const w of [await composer(), await composer('connected')]) {
      expect(placeholderOf(w)).toBe('');
      expect(w.find('form').classes()).not.toContain('offline');
    }
  });

  it('says "Reconnecting…" in a channel on mobile, in place of the nick', async () => {
    useViewport().isMobile.value = true;
    const w = await composer('reconnecting');
    expect(placeholderOf(w)).toBe('Reconnecting…');
    expect(w.find('form').classes()).toContain('offline');
    await w.setProps({ connection: 'connected' });
    expect(placeholderOf(w)).not.toBe('Reconnecting…');
    expect(placeholderOf(w)).toContain('me');
    expect(w.find('form').classes()).not.toContain('offline');
  });

  it('says "Connecting…" before the first connection', async () => {
    expect(placeholderOf(await composer('connecting'))).toBe('Connecting…');
  });

  it('shows in the server buffer too', async () => {
    useNetworksStore().activeKey = '1:::server:1';
    expect(placeholderOf(await composer('reconnecting'))).toBe('Reconnecting…');
  });

  it('keeps the outline when a draft hides the placeholder, and typing still works', async () => {
    const w = await composer('reconnecting');
    const el = w.find('textarea').element as HTMLTextAreaElement;
    expect(el.disabled).toBe(false);
    el.value = 'half a thought';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    expect(w.find('form').classes()).toContain('offline');
  });

  it('a paused account still reads as paused', async () => {
    const { useAuthStore } = await import('../stores/auth.js');
    useAuthStore().user = { id: 1, username: 'me', role: 'user', is_paused: true } as never;
    expect(placeholderOf(await composer('reconnecting'))).toBe('Account paused — read only');
  });
});

describe('useConnectionPhase', () => {
  beforeEach(() => resetConnectionPhase());

  it('is "connecting" until the first connection, then "reconnecting" on a drop', async () => {
    const connected = ref(false);
    const phase = useConnectionPhase(connected);
    expect(phase.value).toBe('connecting');
    connected.value = true;
    await nextTick();
    expect(phase.value).toBe('connected');
    connected.value = false;
    await nextTick();
    expect(phase.value).toBe('reconnecting');
  });

  it('a view created during an outage still knows it is a reconnect', async () => {
    const connected = ref(true);
    useConnectionPhase(connected);
    connected.value = false;
    await nextTick();
    expect(useConnectionPhase(connected).value).toBe('reconnecting');
  });
});
