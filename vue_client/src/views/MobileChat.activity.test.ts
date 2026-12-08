// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The Activity bell in the mobile list bar (#1529): on a phone the list is the
// whole screen, and a highlighted row can be a scroll away.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { ref } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import MobileChat from './MobileChat.vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useSettingsStore } from '../stores/settings.js';

vi.mock('../composables/useSocket.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../composables/useSocket.js')>();
  return {
    ...actual,
    useSocket: () => ({ connected: ref(true) }),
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

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe('MobileChat — the Activity bell (#1529)', () => {
  it('takes the highlight class and says how many, under unread_display off too', async () => {
    setActivePinia(createPinia());
    const networks = useNetworksStore();
    networks.networks = [{ id: 1, name: 'testnet' }] as never;
    networks.states = { 1: { nick: 'me', state: 'connected', canReply: true } } as never;
    networks.loaded = true as never;
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'chat', component: MobileChat },
        { path: '/buffer/:id', name: 'buffer', component: MobileChat },
      ],
    });
    await router.push('/');
    await router.isReady();
    wrapper = mount(MobileChat, { attachTo: document.body, global: { plugins: [router] } });
    await wrapper.vm.$nextTick();

    const bell = wrapper.find('.screen.list .icon.activity');
    expect(bell.exists()).toBe(true);
    expect(bell.classes()).not.toContain('highlighted');
    expect(bell.attributes('aria-label')).toBe('Activity');

    useBuffersStore().ensure(1, '#elsewhere', 10).highlighted = 2;
    await wrapper.vm.$nextTick();
    expect(bell.classes()).toContain('highlighted');
    expect(bell.attributes('aria-label')).toBe('Activity — 2 highlights');

    // Still coloured: `off` turns down counts, and row colour stays the cue.
    useSettingsStore().values['look.buffer_list.unread_display'] = 'off';
    await wrapper.vm.$nextTick();
    expect(bell.classes()).toContain('highlighted');
  });
});
