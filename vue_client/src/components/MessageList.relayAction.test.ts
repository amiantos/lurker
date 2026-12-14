// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A /me relayed by a marked bot (#1684) is drawn as the speaker's action,
// whether the bot sent a real action with its envelope inside or spelled it
// out in a message (`[source] * nick waves`).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import MessageList from './MessageList.vue';
import { useBuffersStore } from '../stores/buffers.js';
import { useNetworksStore } from '../stores/networks.js';
import { useRelayBotsStore } from '../stores/relayBots.js';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

function line(id: number, nick: string, text: string, type = 'message') {
  return {
    id,
    networkId: 1,
    bufferId: 9,
    target: '#chan',
    type,
    nick,
    text,
    self: false,
    time: new Date(Date.UTC(2026, 9, 8, 12, id, 0)).toISOString(),
  };
}

let wrapper: VueWrapper | null = null;

describe('MessageList: a relayed /me', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    const networks = useNetworksStore();
    networks.networks = [{ id: 1, name: 'testnet' }] as never;
    networks.states = { 1: { nick: 'me', state: 'connected', peerPresence: {} } } as never;
    useRelayBotsStore().applyUpdate(1, 'bridge', true, '');
    const b = useBuffersStore().ensure(1, '#chan', 9);
    b.messages = [
      line(1, 'bridge', '[rizon] * alice waves'),
      line(2, 'bridge', '[discord] <bob> shrugs', 'action'),
      line(3, 'bridge', '* carol@oftc nods'),
      line(4, 'bridge', 'reconnects', 'action'),
      line(5, 'bridge', '[rizon] <alice> * not an action'),
    ] as never;
    b.members = [{ nick: 'bridge', modes: [], away: false }] as never;
    b.joined = true;
    b.hasMoreOlder = false;
    b.lastReadId = 999;
    networks.activeKey = '1::#chan';
    wrapper = mount(MessageList, { attachTo: document.body });
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  const row = (id: number) => {
    const el = wrapper!.find(`[data-msg-id="${id}"]`).element;
    return {
      prefix: el.querySelector('.prefix')?.textContent?.trim(),
      source: el.querySelector('.relay-via')?.textContent?.trim() ?? null,
      body: el.querySelector('.body')?.textContent?.replace(/\s+/g, ' ').trim(),
    };
  };

  it('draws a spelled-out /me as the speaker’s action', () => {
    expect(row(1)).toEqual({ prefix: '*', source: '[rizon]', body: '[rizon]alice waves' });
    expect(row(3)).toEqual({ prefix: '*', source: null, body: 'carol@oftc nods' });
  });

  it('draws a real action with the envelope inside as the speaker’s', () => {
    expect(row(2)).toEqual({ prefix: '*', source: '[discord]', body: '[discord]bob shrugs' });
  });

  it('leaves the bot’s own action, and speech that opens with a star, as they are', () => {
    expect(row(4)).toEqual({ prefix: '*', source: null, body: 'bridge reconnects' });
    expect(row(5)).toMatchObject({ prefix: 'alice', source: '[rizon]' });
    expect(row(5).body).toContain('* not an action');
  });
});
