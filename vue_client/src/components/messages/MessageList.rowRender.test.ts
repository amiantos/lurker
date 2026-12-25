// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What re-renders when the message list changes (#1639). A row is a
// component (MessageRow) so that a line arriving draws its own row: the
// list's render grew with the length of the buffer, and was paid for every
// line.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createApp, nextTick, type App } from 'vue';
import MessageList from './MessageList.vue';
import { useBuffersStore } from '../../stores/buffers.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useRelayBotsStore } from '../../stores/relayBots.js';

// A desktop: the hover bar is drawn for the row under the pointer.
vi.mock('../../composables/useViewport.js', async () => {
  const { ref } = await import('vue');
  const state = { isMobile: ref(false), canHover: ref(true) };
  return { useViewport: () => state };
});
vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

function line(id: number, nick: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    networkId: 1,
    bufferId: 9,
    target: '#chan',
    type: 'message',
    nick,
    text,
    // A minute apart: no row is the continuation of the one above it.
    time: new Date(Date.UTC(2026, 9, 8, 12, id, 0)).toISOString(),
    ...extra,
  };
}

let app: App | null = null;
let host: HTMLElement | null = null;
// The id of each message row that re-rendered since the last look, and the
// list itself by name.
let updated: (number | string)[] = [];

const settle = async () => {
  await nextTick();
  await nextTick();
  const seen = updated;
  updated = [];
  return seen;
};

describe('MessageList: what a change re-renders', () => {
  beforeEach(async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const networks = useNetworksStore();
    networks.networks = [{ id: 1, name: 'testnet' }] as never;
    networks.states = { 1: { nick: 'me', state: 'connected', peerPresence: {} } } as never;
    useRelayBotsStore().applyUpdate(1, 'bridge', true, '');
    const b = useBuffersStore().ensure(1, '#chan', 9);
    b.messages = [
      line(1, 'alice', 'one'),
      line(2, 'bob', 'two'),
      // A relayed line and a reply: both are drawn from a copy of the row.
      line(3, 'bridge', '[irc] <carol> three'),
      line(4, 'bob', 'alice: four', {
        replyTo: {
          msgid: 'parent',
          parent: {
            id: 1,
            nick: 'alice',
            type: 'message',
            text: 'one',
            userhost: null,
            self: false,
          },
        },
      }),
      line(5, 'alice', 'five'),
    ] as never;
    b.members = [
      { nick: 'alice', modes: [], away: false },
      { nick: 'bob', modes: [], away: false },
    ] as never;
    b.joined = true;
    b.hasMoreOlder = false;
    b.lastReadId = 999;
    networks.activeKey = '1::#chan';
    // Mounted by Vue itself: under @vue/test-utils a component given a slot
    // draws again whenever its parent does, which is the thing counted here.
    host = document.createElement('div');
    document.body.appendChild(host);
    app = createApp(MessageList);
    app.use(pinia);
    app.mixin({
      updated(this: { $options: { __name?: string }; $props: { row?: { m?: { id?: number } } } }) {
        const name = this.$options.__name;
        if (name === 'MessageRow') updated.push(this.$props.row?.m?.id ?? '?');
        else if (name === 'MessageList') updated.push('list');
      },
    });
    app.mount(host);
    await settle();
  });
  afterEach(() => {
    app?.unmount();
    host?.remove();
    app = null;
  });

  const rowText = (id: number) => host!.querySelector(`[data-msg-id="${id}"]`)!.textContent;

  it('draws a line that arrives and none of the rows above it', async () => {
    useBuffersStore().pushMessage(line(6, 'carol', 'six') as never);
    const seen = await settle();
    expect(rowText(6)).toContain('six');
    expect(seen.filter((id) => id !== 'list')).toEqual([]);
  });

  it('draws again only the row whose message changed', async () => {
    const b = useBuffersStore().byKey('1::#chan')!;
    b.messages[1].text = 'two, edited';
    const seen = await settle();
    expect(rowText(2)).toContain('two, edited');
    expect(seen.filter((id) => id !== 'list')).toEqual([2]);
  });

  it('draws every row again when a setting they read changes', async () => {
    const before = host!.querySelector('[data-msg-id="1"] .time')!.textContent;
    useSettingsStore().values['look.buffer.time_format'] = '%H:%M:%S';
    const seen = await settle();
    expect(host!.querySelector('[data-msg-id="1"] .time')!.textContent).not.toBe(before);
    expect(seen.filter((id) => id !== 'list').toSorted()).toEqual([1, 2, 3, 4, 5]);
  });

  it('draws a row again when a member it names changes rank', async () => {
    useSettingsStore().values['look.nick.show_mode_prefix'] = true;
    await settle();
    const b = useBuffersStore().byKey('1::#chan')!;
    (b.members as { nick: string; modes: string[] }[])[1].modes = ['o'];
    const seen = await settle();
    expect(seen).toContain(2);
    expect(seen).not.toContain(1);
  });

  // The hover bar (#1639): one, on the row in use, where every row had one.
  const bars = () =>
    [...host!.querySelectorAll('.row-actions')].map((bar) =>
      Number((bar.closest('[data-msg-id]') as HTMLElement).dataset.msgId),
    );
  const pointAt = (id: number) =>
    host!
      .querySelector(`[data-msg-id="${id}"]`)!
      .dispatchEvent(new Event('pointermove', { bubbles: true }));

  it('draws a hover bar for the row under the pointer and no other', async () => {
    expect(bars()).toEqual([]);
    pointAt(2);
    expect(await settle()).toEqual([2]);
    expect(bars()).toEqual([2]);

    // On to another row: those two rows draw, and nothing else does.
    pointAt(4);
    expect((await settle()).toSorted()).toEqual([2, 4]);
    expect(bars()).toEqual([4]);

    host!.querySelector('.message-list')!.dispatchEvent(new Event('pointerleave'));
    expect(await settle()).toEqual([4]);
    expect(bars()).toEqual([]);
  });

  it('keeps the bar while the keyboard goes from the row into it', async () => {
    useBuffersStore().pushMessage(line(6, 'carol', 'see https://example.com/page') as never);
    await settle();
    const link = host!.querySelector('[data-msg-id="6"] a') as HTMLElement;
    vi.spyOn(link, 'matches').mockImplementation((sel) => sel === ':focus-visible');
    link.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await settle();
    expect(bars()).toEqual([6]);

    // Tab: the focus leaves the link for the bar's first button.
    const button = host!.querySelector('[data-msg-id="6"] .row-actions button')!;
    link.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: button }));
    await settle();
    expect(bars()).toEqual([6]);

    // And out of the row altogether.
    button.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    await settle();
    expect(bars()).toEqual([]);
  });

  it('keeps a bar whose button is held down, wherever the pointer strays', async () => {
    pointAt(2);
    await settle();
    const button = host!.querySelector('[data-msg-id="2"] .row-actions button')!;
    button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    pointAt(4);
    await settle();
    expect(bars()).toEqual([2]);
    expect(host!.querySelector('[data-msg-id="2"] .row-actions button')).toBe(button);

    window.dispatchEvent(new Event('pointerup'));
    pointAt(4);
    await settle();
    expect(bars()).toEqual([4]);
  });

  it('starts over in another buffer', async () => {
    pointAt(2);
    await settle();
    expect(bars()).toEqual([2]);
    const buffers = useBuffersStore();
    const other = buffers.ensure(1, '#other', 10);
    other.messages = [
      { ...line(2, 'bob', 'same id, another place'), bufferId: 10, target: '#other' },
    ] as never;
    useNetworksStore().activeKey = '1::#other';
    await settle();
    expect(bars()).toEqual([]);
  });

  it('draws no hover bar with the setting off', async () => {
    useSettingsStore().values['look.message.hover_actions'] = false;
    await settle();
    pointAt(2);
    await settle();
    expect(bars()).toEqual([]);
  });
});
