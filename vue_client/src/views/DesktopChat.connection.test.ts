// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Where the desktop shell carries the connection banner: while the buffer list
// is collapsed, since collapsing takes the LURKER row's status light, and for
// the one state the light can't explain.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createRouter, createMemoryHistory } from 'vue-router';
import DesktopChat from './DesktopChat.vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useSettingsStore } from '../stores/settings.js';
import {
  resetConnectionBanner,
  BLOCKED_AFTER_FAILURES,
  CONNECTION_GRACE_MS,
} from '../composables/useConnectionBanner.js';
import { openFailures } from '../composables/useSocket.js';
import { useAuthStore } from '../stores/auth.js';

vi.mock('../composables/useSocket.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../composables/useSocket.js')>();
  return {
    ...actual,
    useSocket: vi.fn<() => void>(),
    socketSend: vi.fn<() => boolean>(() => true),
    socketSendWithAck: vi.fn<() => null>(() => null),
    onSocketOpen: vi.fn<() => () => void>(() => () => {}),
  };
});
vi.mock('../composables/useChatBootstrap.js', () => ({
  useChatBootstrap: vi.fn<() => void>(),
  consumeColdStartJump: vi.fn<() => null>(() => null),
}));

let wrapper: VueWrapper | null = null;

describe('DesktopChat — connection banner', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    const networks = useNetworksStore();
    networks.networks = [{ id: 1, name: 'testnet' }] as never;
    networks.states = { 1: { nick: 'me', state: 'connected', canReply: true } } as never;
    networks.loaded = true as never;
    useBuffersStore().ensure(1, '#chan', 9).joined = true;
    networks.activeKey = '1::#chan';
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    resetConnectionBanner();
  });

  it('is there only while the buffer list is collapsed', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/buffer/:id', name: 'buffer', component: DesktopChat }],
    });
    await router.push('/buffer/9');
    wrapper = mount(DesktopChat, { attachTo: document.body, global: { plugins: [router] } });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.connection-banner').exists()).toBe(false);

    useSettingsStore().values['look.layout.show_channel_list'] = false;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.sidebar').classes()).toContain('collapsed');
    expect(wrapper.find('.connection-banner').exists()).toBe(true);
    expect(wrapper.find('.connection-banner').classes()).toContain('connection-slot');
  });

  // #1681: the list's status light can't say why, so this one box shows with
  // the list open, which is where a fresh install lands.
  it("is there with the list open once the connection can't open at all", async () => {
    vi.useFakeTimers();
    try {
      useAuthStore().user = { id: 1, username: 'lu', role: 'user' } as never;
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/buffer/:id', name: 'buffer', component: DesktopChat }],
      });
      await router.push('/buffer/9');
      wrapper = mount(DesktopChat, { attachTo: document.body, global: { plugins: [router] } });
      await vi.advanceTimersByTimeAsync(CONNECTION_GRACE_MS);
      expect(wrapper.find('.connection-banner').exists()).toBe(false);

      openFailures.value = BLOCKED_AFTER_FAILURES;
      await vi.advanceTimersByTimeAsync(0);
      expect(wrapper.find('.sidebar').classes()).not.toContain('collapsed');
      expect(wrapper.find('.connection-banner .box').text()).toContain("won't open");

      openFailures.value = 0;
      await vi.advanceTimersByTimeAsync(0);
      expect(wrapper.find('.connection-banner').exists()).toBe(false);
    } finally {
      openFailures.value = 0;
      vi.useRealTimers();
    }
  });
});
