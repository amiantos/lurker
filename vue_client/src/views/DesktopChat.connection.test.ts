// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The banner is there whether or not the buffer list, and its status light, is showing.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createRouter, createMemoryHistory } from 'vue-router';
import DesktopChat from './DesktopChat.vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useSettingsStore } from '../stores/settings.js';
import { resetConnectionBanner } from '../composables/useConnectionBanner.js';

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

  it('is there with the buffer list showing, and with it collapsed', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/buffer/:id', name: 'buffer', component: DesktopChat }],
    });
    await router.push('/buffer/9');
    wrapper = mount(DesktopChat, { attachTo: document.body, global: { plugins: [router] } });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.connection-banner').exists()).toBe(true);
    expect(wrapper.find('.connection-banner').classes()).toContain('connection-slot');

    useSettingsStore().values['look.layout.show_channel_list'] = false;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.sidebar').classes()).toContain('collapsed');
    expect(wrapper.find('.connection-banner').exists()).toBe(true);
    expect(wrapper.find('.connection-banner').classes()).toContain('connection-slot');
  });
});
