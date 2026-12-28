// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
}));

import { socketSend } from '../../composables/useSocket.js';
import ReactModal from './ReactModal.vue';
import { useReactionsStore } from '../../stores/reactions.js';
import { useTopReactionsStore } from '../../stores/topReactions.js';
import { useNetworksStore } from '../../stores/networks.js';
import { loadEmoji } from '../../utils/emojiShortcodes.js';

const NET = 1;

function open() {
  useNetworksStore().states[NET] = {
    networkId: NET,
    channels: [],
    state: 'connected',
    canReact: true,
  };
  useReactionsStore().openPicker({ id: 10, networkId: NET, nick: 'bob', text: 'hi' });
  return mount(ReactModal, { attachTo: document.body });
}

async function type(wrapper: ReturnType<typeof open>, text: string) {
  const input = wrapper.find('input.typed');
  (input.element as HTMLInputElement).value = text;
  await input.trigger('input');
  await nextTick();
}

const row = (wrapper: ReturnType<typeof open>) =>
  wrapper.findAll('.quick .quick-btn').map((b) => b.text());
const QUICK = ['👍', '❤️', '😂', '🎉', '😮', '😢', '👀', '🙏'];

describe('ReactModal', () => {
  beforeAll(async () => {
    await loadEmoji();
  });
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
  });

  it('swaps the quick row for matches — a bare word or a :shortcode alike', async () => {
    const wrapper = open();
    expect(row(wrapper)).toEqual(QUICK);
    await type(wrapper, 'skul');
    expect(row(wrapper)).toContain('💀');
    expect(row(wrapper)).not.toContain('👍');
    await type(wrapper, ':skul');
    expect(row(wrapper)).toContain('💀');
    // One character is too little to search on.
    await type(wrapper, 's');
    expect(row(wrapper)).toEqual(QUICK);
    expect(wrapper.find('.suggestions').exists()).toBe(false);
    wrapper.unmount();
  });

  it('leads the quick row with the most used emoji (#1659)', async () => {
    useTopReactionsStore().apply(['🦴', 'lol', '🎉']);
    const wrapper = open();
    expect(row(wrapper)).toEqual(['🦴', '🎉', '👍', '❤️', '😂', '😮', '😢', '👀']);
    // A search still takes the row over, and clearing it brings the picks back.
    await type(wrapper, 'skul');
    expect(row(wrapper)).not.toContain('🦴');
    await type(wrapper, '');
    expect(row(wrapper)[0]).toBe('🦴');
    wrapper.unmount();
  });

  it('searches descriptions and keywords, spaces included (#1660)', async () => {
    const wrapper = open();
    await type(wrapper, 'laugh');
    expect(row(wrapper)).toContain('😂');
    await type(wrapper, 'crying face');
    expect(row(wrapper).slice(0, 2)).toEqual(['😢', '😭']);
    await type(wrapper, 'thanks');
    expect(row(wrapper)).toContain('🙏');
    await type(wrapper, 'flag: canada');
    expect(row(wrapper)[0]).toBe('🇨🇦');
    wrapper.unmount();
  });

  it('fills the row with as many picks as its width holds', async () => {
    // happy-dom lays nothing out: give the row a width and each button one.
    const observe = vi.fn<() => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = observe;
        disconnect() {}
      },
    );
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 34 } as DOMRect);
    useTopReactionsStore().apply(['🦴', '🔥', '🌮', '🚀', '🐝', '🍕']);
    const wrapper = open();
    await nextTick();
    // 400 wide, 34 a button, no gap in happy-dom: eleven fit.
    expect(observe).toHaveBeenCalled();
    expect(row(wrapper)).toEqual([
      '🦴',
      '🔥',
      '🌮',
      '🚀',
      '🐝',
      '🍕',
      '👍',
      '❤️',
      '😂',
      '🎉',
      '😮',
    ]);
    await type(wrapper, 'face');
    expect(row(wrapper)).toHaveLength(11);
    wrapper.unmount();
    width.mockRestore();
    rect.mockRestore();
    vi.unstubAllGlobals();
  });

  it('never shows more matches than the quick row holds', async () => {
    const wrapper = open();
    // `face` matches dozens.
    await type(wrapper, 'face');
    expect(row(wrapper).length).toBe(QUICK.length);
    // One button per glyph, even where aliases share one (`bee` / `honeybee`).
    await type(wrapper, 'bee');
    expect(row(wrapper).filter((e) => e === '🐝')).toHaveLength(1);
    expect(new Set(row(wrapper)).size).toBe(row(wrapper).length);
    wrapper.unmount();
  });

  it('still sends what was typed on Enter, so text reactions work', async () => {
    const wrapper = open();
    await type(wrapper, 'lol');
    await wrapper.find('form').trigger('submit');
    expect(socketSend).toHaveBeenLastCalledWith({
      type: 'react',
      messageId: 10,
      value: 'lol',
      remove: false,
    });
    wrapper.unmount();
  });

  // #1101: where +draft/unreact is denied, every other pick still reacts.
  it('leaves our own value alone where the network denies unreact', async () => {
    useReactionsStore().noteFromEvents(
      [{ id: 10, reactions: [{ nick: 'me', value: '👍', self: true }] }],
      NET,
    );
    const wrapper = open();
    useNetworksStore().states[NET] = {
      ...useNetworksStore().states[NET],
      canAddReaction: true,
      canRemoveReaction: false,
    };
    await nextTick();
    const button = (v: string) => wrapper.findAll('.quick .quick-btn').find((b) => b.text() === v)!;
    expect(button('👍').attributes('disabled')).toBeDefined();
    expect(wrapper.find('.standing-row').attributes('disabled')).toBeDefined();
    await button('👍').trigger('click');
    expect(socketSend).not.toHaveBeenCalled();
    // Typing it is the same take-back.
    await type(wrapper, '👍');
    expect(wrapper.find('button[type=submit]').attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain("This network can't take a reaction back.");
    await wrapper.find('form').trigger('submit');
    expect(socketSend).not.toHaveBeenCalled();
    await button('🎉').trigger('click');
    expect(socketSend).toHaveBeenLastCalledWith({
      type: 'react',
      messageId: 10,
      value: '🎉',
      remove: false,
    });
    wrapper.unmount();
  });

  it('sends a picked suggestion', async () => {
    const wrapper = open();
    await type(wrapper, 'skul');
    const skull = wrapper.findAll('.quick .quick-btn').find((b) => b.text() === '💀')!;
    await skull.trigger('click');
    expect(socketSend).toHaveBeenLastCalledWith({
      type: 'react',
      messageId: 10,
      value: '💀',
      remove: false,
    });
    wrapper.unmount();
  });
});
