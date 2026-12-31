// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A message held in the network's send queue shows as a pending row (#1326).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import MessageList from './MessageList.vue';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { announced } from '../../test-utils/announceBuffers.js';
import { outboxHeld, type HeldLine } from '../../lib/outbox.js';
import { discardOutboxLine, retryOutboxLine } from '../../composables/useSocket.js';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
  retryOutboxLine: vi.fn<(id: string) => void>(),
  discardOutboxLine: vi.fn<(id: string) => null>(() => null),
}));

let wrapper: VueWrapper | null = null;

const at = (minute: number) => new Date(Date.UTC(2026, 10, 13, 9, minute)).toISOString();

function enter() {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = { 1: { nick: 'me', state: 'connected', peerPresence: {} } } as never;
  const b = buffers.ensure(1, '#chan', 9);
  b.messages = [
    {
      id: 10,
      networkId: 1,
      bufferId: 9,
      target: '#chan',
      type: 'message',
      nick: 'peer',
      text: 'said before',
      userhost: 'peer!~u@host',
      time: at(1),
    },
  ] as never;
  b.joined = true;
  b.hasMoreOlder = false;
  buffers.ensure(1, '#other', 11);
  networks.activeKey = announced(1, '#chan').key;
  wrapper = mount(MessageList, { attachTo: document.body });
  return { networks, buffers, w: wrapper };
}

const held = (id: string, target: string, text: string) => ({
  networkId: 1,
  target: ':server:',
  pending: { id, target, kind: 'privmsg', text, at: at(2) },
});

const pendingTexts = (w: VueWrapper) => w.findAll('.line.pending').map((el) => el.text());

describe('MessageList — a held message of ours', () => {
  it('is not drawn under a detached slice of older history', async () => {
    const { networks, buffers, w } = enter();
    buffers.findByTarget(1, '#chan')!.detached = true;
    networks.applySendPending(held('a', '#chan', 'held one'));
    await w.vm.$nextTick();
    expect(pendingTexts(w)).toHaveLength(0);
  });

  it('does not stand in for rows still loading', async () => {
    const { networks, buffers, w } = enter();
    const b = buffers.findByTarget(1, '#chan')!;
    b.messages = [] as never;
    b.loadingHistory = true;
    networks.applySendPending(held('a', '#chan', 'held one'));
    await w.vm.$nextTick();
    expect(w.text()).toContain('Loading messages');
  });

  beforeEach(() => {
    setActivePinia(createPinia());
    outboxHeld.value = [];
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('shows at the foot of its own buffer, dimmed, under the stored rows', async () => {
    const { networks, w } = enter();
    await w.vm.$nextTick();
    expect(w.findAll('.line.pending')).toHaveLength(0);
    // The target matches case-insensitively.
    networks.applySendPending(held('a', '#CHAN', 'held one'));
    networks.applySendPending(held('b', '#other', 'elsewhere'));
    await w.vm.$nextTick();
    const pending = w.findAll('.line.pending');
    expect(pending).toHaveLength(1);
    expect(pending[0].text()).toContain('held one');
    expect(pending[0].classes()).toContain('self');
    // No id: nothing to act on, anchor to, or count.
    expect(pending[0].attributes('data-msg-id')).toBeUndefined();
    const html = w.html();
    expect(html.indexOf('held one')).toBeGreaterThan(html.indexOf('said before'));
  });

  it('goes when the message does, leaving the stored row to say it', async () => {
    const { networks, buffers, w } = enter();
    networks.applySendPending(held('a', '#chan', 'held one'));
    await w.vm.$nextTick();
    expect(pendingTexts(w)).toHaveLength(1);
    buffers.pushMessage({
      id: 11,
      networkId: 1,
      bufferId: 9,
      target: '#chan',
      type: 'message',
      nick: 'me',
      text: 'held one',
      self: true,
      time: at(3),
    } as never);
    networks.applySendPendingDone({ networkId: 1, pendingId: 'a', sent: true });
    await w.vm.$nextTick();
    expect(pendingTexts(w)).toHaveLength(0);
    expect(w.find('[data-msg-id="11"]').text()).toContain('held one');
  });
});

// A line this tab holds for a socket that is down draws as the same row.
describe('MessageList — a line held for the socket', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    outboxHeld.value = [];
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    outboxHeld.value = [];
  });

  const unsent = (id: string, target: string, text: string, networkId = 1): HeldLine => ({
    id,
    networkId,
    target,
    kind: 'message',
    text,
    at: at(4),
    mayHaveGone: false,
  });

  it('shows in its own buffer, after a message the send queue holds, and goes when it is sent', async () => {
    const { networks, w } = enter();
    networks.applySendPending(held('a', '#chan', 'queued by the server'));
    outboxHeld.value = [
      unsent('x', '#CHAN', 'typed while down'),
      unsent('y', '#other', 'elsewhere'),
      unsent('z', '#chan', 'another network', 2),
    ];
    await w.vm.$nextTick();
    expect(pendingTexts(w)).toHaveLength(2);
    expect(pendingTexts(w)[0]).toContain('queued by the server');
    expect(pendingTexts(w)[1]).toContain('typed while down');
    outboxHeld.value = [];
    await w.vm.$nextTick();
    expect(pendingTexts(w)).toHaveLength(1);
  });

  it('a line the server would not take is not dimmed, says so, and can be sent again or dropped', async () => {
    const { w } = enter();
    outboxHeld.value = [{ ...unsent('x', '#chan', 'refused'), failed: 'not-connected' }];
    await w.vm.$nextTick();
    expect(pendingTexts(w)).toHaveLength(0);
    const note = w.find('.not-sent');
    expect(note.text()).toContain('Not sent: network offline');
    const [retry, discard] = note.findAll('button');
    await retry!.trigger('click');
    expect(retryOutboxLine).toHaveBeenCalledWith('x');
    await discard!.trigger('click');
    expect(discardOutboxLine).toHaveBeenCalledWith('x');
  });

  it('is not shown twice while the server still shows the same line', async () => {
    const { networks, w } = enter();
    networks.applySendPending({
      networkId: 1,
      target: ':server:',
      pending: { id: 'a', target: '#chan', kind: 'privmsg', text: 'as sent', key: 'key-1' },
    });
    outboxHeld.value = [unsent('key-1', '#chan', 'as typed')];
    await w.vm.$nextTick();
    expect(pendingTexts(w)).toHaveLength(1);
    expect(pendingTexts(w)[0]).toContain('as sent');
  });

  it('a line that is only waiting has no buttons', async () => {
    const { w } = enter();
    outboxHeld.value = [unsent('x', '#chan', 'waiting')];
    await w.vm.$nextTick();
    expect(w.find('.not-sent').exists()).toBe(false);
  });

  it('shows with nothing in the send queue', async () => {
    const { w } = enter();
    outboxHeld.value = [unsent('x', '#chan', 'typed while down')];
    await w.vm.$nextTick();
    expect(pendingTexts(w)).toHaveLength(1);
    expect(w.find('.line.pending').classes()).toContain('self');
  });
});
