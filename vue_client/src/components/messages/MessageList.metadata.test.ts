// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Author's clock in the timestamp tooltip (#1450), colour fitted to the palette
// (#1452), user overrides over both (#1449).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import MessageList from './MessageList.vue';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useNickMetadataStore } from '../../stores/nickMetadata.js';
import { announced } from '../../test-utils/announceBuffers.js';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

let wrapper: VueWrapper | null = null;
const PALETTE = ['#e02020', '#20e020', '#2020e0'];

function message(id: number, nick: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    networkId: 1,
    bufferId: 9,
    target: '#chan',
    type: 'message',
    nick,
    text: `line ${id}`,
    // A Wednesday; 14:00 in Berlin (summer time).
    time: '2026-07-01T12:00:00.000Z',
    ...extra,
  };
}

function mountChat(userMetadata: Record<string, unknown>) {
  useSettingsStore().values = { 'look.nick.colors': PALETTE } as never;
  const networks = useNetworksStore();
  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = {
    1: { nick: 'me', state: 'connected', peerPresence: {}, userMetadata },
  } as never;
  const b = useBuffersStore().ensure(1, '#chan', 9);
  b.members = [];
  b.messages = [message(1, 'bob'), message(2, 'carol'), message(3, 'me', { self: true })] as never;
  b.joined = true;
  b.hasMoreOlder = false;
  b.lastReadId = 999;
  networks.activeKey = announced(1, '#chan').key;
  wrapper = mount(MessageList, { attachTo: document.body });
}

const row = (id: number) => wrapper!.find(`[data-msg-id="${id}"]`);
const timeTitle = (id: number) => row(id).find('.time').attributes('title');
// The tooltip's second line: the author's own time, under the line's date.
const theirLine = (id: number) => timeTitle(id)?.split('\n')[1];
const nickColour = (id: number) =>
  (row(id).find('.prefix .nick-ref').element as HTMLElement).style.color;

describe('MessageList — author metadata', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it("puts the line's time on its author's clock in the tooltip, where a zone is known", () => {
    mountChat({ bob: { tz: 'Europe/Berlin' }, me: { tz: 'Asia/Tokyo' } });
    expect(theirLine(1)).toMatch(/^bob's time: Wed.*14:00 \(Europe\/Berlin\)$/);
    expect(theirLine(2)).toBeUndefined();
    // Own lines get no such line, zone known or not.
    expect(theirLine(3)).toBeUndefined();
  });

  it("leads every timestamp's tooltip with the line's date, in the user's format (#1709)", async () => {
    mountChat({ bob: { tz: 'Europe/Berlin' } });
    // Noon UTC on the 1st is the 30th to the 2nd, by the runner's zone.
    for (const id of [1, 2, 3]) {
      expect(timeTitle(id)?.split('\n')[0]).toMatch(/^2026-0[67]-\d\d \d/);
    }
    const settings = useSettingsStore();
    settings.values = { ...settings.values, 'look.buffer.date_format': 'DD/MM/YYYY' } as never;
    await nextTick();
    expect(timeTitle(2)?.split('\n')[0]).toMatch(/^\d\d\/0[67]\/2026 \d/);
  });

  it('reads a time with no zone as the row does, so the two agree', async () => {
    mountChat({});
    const b = useBuffersStore().ensure(1, '#chan', 9);
    b.messages.push(message(5, 'carol', { time: '2026-07-01T00:30:00' }) as never);
    b.messages.push(message(6, 'carol', { time: 'not a time' }) as never);
    await nextTick();
    // Local half past midnight on the 1st, whatever the runner's zone.
    expect(timeTitle(5)).toBe('2026-07-01 00:30');
    expect(timeTitle(6)).toBeUndefined();
  });

  it('takes a zone the user set on someone, on a network with no metadata', async () => {
    mountChat({});
    expect(theirLine(2)).toBeUndefined();
    useNickMetadataStore().applyUpdate(1, 'carol', { timezone: 'America/New_York' });
    await nextTick();
    expect(theirLine(2)).toMatch(/^carol's time: Wed.*08:00 \(America\/New_York\)$/);
  });

  it('paints a published colour fitted to the palette, and a picked slot over it', async () => {
    mountChat({ bob: { color: '#00ff10' } });
    const shown = nickColour(1);
    expect(shown).toMatch(/^#[0-9a-f]{6}$/);
    expect(shown).not.toBe('#00ff10');
    useNickMetadataStore().applyUpdate(1, 'bob', { color: '2' });
    await nextTick();
    expect(nickColour(1)).toBe(PALETTE[2]);
  });

  // A relayed author is someone on another network (#996).
  it("gives a relayed author neither the local nick's zone nor its colour", async () => {
    mountChat({ carol: { tz: 'Asia/Tokyo', color: '#00ff10' } });
    const b = useBuffersStore().findByTarget(1, '#chan')!;
    b.messages.push(message(4, 'carol', { relayBot: 'bridge', relaySource: 'discord' }) as never);
    await nextTick();
    expect(theirLine(2)).toMatch(/^carol's time/);
    expect(theirLine(4)).toBeUndefined();
    expect(nickColour(4)).not.toBe(nickColour(2));
  });
});
