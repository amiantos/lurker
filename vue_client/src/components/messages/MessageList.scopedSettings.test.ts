// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The list reads its layout, avatars and event tier for the buffer it shows
// (#1768): the buffer's value, else its network's, else the user's.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import MessageList from './MessageList.vue';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useSettingsStore } from '../../stores/settings.js';
import { announced } from '../../test-utils/announceBuffers.js';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

const NET = 1;
const BUF = 9;
let wrapper: VueWrapper | null = null;

function line(id: number, type: string) {
  return {
    id,
    networkId: NET,
    bufferId: BUF,
    target: '#chan',
    type,
    nick: 'alice',
    text: `line ${id}`,
    time: new Date(Date.UTC(2026, 9, 5, 12, id)).toISOString(),
  };
}

function open() {
  const networks = useNetworksStore();
  networks.networks = [{ id: NET, name: 'testnet' }] as never;
  networks.states = { [NET]: { nick: 'me', state: 'connected', peerPresence: {} } } as never;
  const b = useBuffersStore().ensure(NET, '#chan', BUF);
  b.messages = [line(1, 'message'), line(2, 'join')] as never;
  b.joined = true;
  b.hasMoreOlder = false;
  b.lastReadId = 999;
  networks.activeKey = announced(NET, '#chan').key;
  wrapper = mount(MessageList, { attachTo: document.body });
  return wrapper;
}

const isCompact = () => wrapper!.find('.compact').exists();
const shows = (id: number) => wrapper!.find(`[data-msg-id="${id}"]`).exists();

describe('MessageList reads its settings for the buffer', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('takes the layout set for the buffer over the user’s', async () => {
    const settings = useSettingsStore();
    open();
    expect(isCompact()).toBe(false);
    settings.applyScopedRemote({ bufferId: BUF, changes: { 'look.message.layout': 'modern' } });
    await wrapper!.vm.$nextTick();
    expect(isCompact()).toBe(true);
  });

  it('takes the network’s layout, and the buffer’s over that', async () => {
    const settings = useSettingsStore();
    settings.scoped = {
      networks: { [NET]: { 'look.message.layout': 'modern' } },
      buffers: {},
    };
    open();
    expect(isCompact()).toBe(true);
    settings.applyScopedRemote({
      bufferId: BUF,
      changes: { 'look.message.layout': 'traditional' },
    });
    await wrapper!.vm.$nextTick();
    expect(isCompact()).toBe(false);
  });

  it('leaves a value set for another buffer or network alone', () => {
    useSettingsStore().scoped = {
      networks: { 2: { 'look.message.layout': 'modern' } },
      buffers: { 10: { 'look.message.layout': 'modern' } },
    };
    open();
    expect(isCompact()).toBe(false);
  });

  it('hides events in a buffer set to none, whatever the user’s tier', async () => {
    const settings = useSettingsStore();
    settings.values = { 'chat.events': 'all', 'chat.events.mobile': 'all' } as never;
    open();
    expect(shows(2)).toBe(true);
    settings.applyScopedRemote({ bufferId: BUF, changes: { 'chat.events': 'none' } });
    await wrapper!.vm.$nextTick();
    expect(shows(2)).toBe(false);
    expect(shows(1)).toBe(true);
  });
});
