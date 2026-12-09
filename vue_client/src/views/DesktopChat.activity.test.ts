// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The desktop shell's Activity bell (#1529): it takes the highlight colour
// while a highlight waits in a buffer other than the one on screen.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter, type Router } from 'vue-router';
import DesktopChat from './DesktopChat.vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';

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
let router: Router;

function seed() {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = { 1: { nick: 'me', state: 'connected', canReply: true } } as never;
  networks.loaded = true as never;
  const b = buffers.ensure(1, '#chan', 9);
  b.joined = true;
  b.members = [{ nick: 'alice', modes: [], away: false }];
  b.messages = [
    {
      id: 1,
      networkId: 1,
      bufferId: 9,
      target: '#chan',
      type: 'message',
      nick: 'alice',
      text: 'hello',
      msgid: 'm1',
      time: new Date().toISOString(),
    },
  ] as never;
  networks.activeKey = '1::#chan';
}

async function mountAt(path: string) {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'chat', component: DesktopChat },
      { path: '/system', name: 'system', component: DesktopChat },
      { path: '/buffer/:id', name: 'buffer', component: DesktopChat },
      { path: '/buffer/:id/members', name: 'buffer-members', component: DesktopChat },
    ],
  });
  await router.push(path);
  wrapper = mount(DesktopChat, { attachTo: document.body, global: { plugins: [router] } });
  await wrapper.vm.$nextTick();
  return wrapper;
}

describe('DesktopChat — the Activity bell', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    seed();
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('colours the Activity bell while a highlight waits in another buffer (#1529)', async () => {
    const w = await mountAt('/buffer/9');
    const bell = w.find('.sidebar .link.activity');
    expect(bell.exists()).toBe(true);
    expect(bell.classes()).not.toContain('highlighted');
    expect(bell.attributes('title')).toBe('Activity');

    // An unread DM is not a row in the feed.
    useBuffersStore().ensure(1, 'bob', 11).highlighted = 3;
    await w.vm.$nextTick();
    expect(bell.classes()).not.toContain('highlighted');

    useBuffersStore().ensure(1, '#elsewhere', 10).highlighted = 2;
    await w.vm.$nextTick();
    expect(bell.classes()).toContain('highlighted');
    expect(bell.attributes('title')).toBe('Activity — 2 highlights');
  });
});
