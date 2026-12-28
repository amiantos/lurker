// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import EmojiPanel from './EmojiPanel.vue';
import { setComposerOverlayHandlers } from '../../composables/useComposerOverlay.js';
import { useTopReactionsStore } from '../../stores/topReactions.js';
import { loadEmoji } from '../../utils/emojiShortcodes.js';

const inserted = vi.fn<(emoji: string) => void>();

function open(query = '') {
  return mount(EmojiPanel, { props: { query }, attachTo: document.body });
}
const row = (wrapper: ReturnType<typeof open>) =>
  wrapper.findAll('.quick-btn').map((b) => b.text());
async function type(wrapper: ReturnType<typeof open>, text: string) {
  const input = wrapper.find('input.typed');
  (input.element as HTMLInputElement).value = text;
  await input.trigger('input');
  await nextTick();
}

describe('EmojiPanel', () => {
  beforeAll(async () => {
    await loadEmoji();
  });
  beforeEach(() => {
    setActivePinia(createPinia());
    inserted.mockClear();
    setComposerOverlayHandlers({ onEmojiInsert: inserted });
  });

  it('shows the most used emoji, then the defaults, and inserts a pick', async () => {
    useTopReactionsStore().apply(['🦴']);
    const wrapper = open();
    expect(row(wrapper).slice(0, 3)).toEqual(['🦴', '👍', '❤️']);
    await wrapper.findAll('.quick-btn')[0].trigger('click');
    expect(inserted).toHaveBeenCalledExactlyOnceWith('🦴');
    wrapper.unmount();
  });

  it('searches by keyword, and Enter takes the best match and clears the field', async () => {
    const wrapper = open();
    await type(wrapper, 'crying face');
    expect(row(wrapper).slice(0, 2)).toEqual(['😢', '😭']);
    await wrapper.find('input.typed').trigger('keydown', { key: 'Enter' });
    expect(inserted).toHaveBeenCalledExactlyOnceWith('😢');
    await nextTick();
    expect((wrapper.find('input.typed').element as HTMLInputElement).value).toBe('');
    expect(row(wrapper)[0]).toBe('👍');
    wrapper.unmount();
  });

  it('does nothing on Enter with no match', async () => {
    const wrapper = open();
    await wrapper.find('input.typed').trigger('keydown', { key: 'Enter' });
    await type(wrapper, 'zzzznotreal');
    await wrapper.find('input.typed').trigger('keydown', { key: 'Enter' });
    expect(inserted).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('leaves Enter and Escape to an IME that is composing', async () => {
    const wrapper = open();
    await type(wrapper, 'crying face');
    const input = wrapper.find('input.typed');
    for (const key of ['Enter', 'Escape']) {
      const e = new KeyboardEvent('keydown', { key, isComposing: true, cancelable: true });
      input.element.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(false);
    }
    expect(inserted).not.toHaveBeenCalled();
    expect(wrapper.emitted('close')).toBeUndefined();
    wrapper.unmount();
  });

  it('opens on the search /emoji gave it, focused', async () => {
    const wrapper = open('skull');
    await nextTick();
    expect(row(wrapper)).toContain('💀');
    expect(document.activeElement).toBe(wrapper.find('input.typed').element);
    wrapper.unmount();
  });

  it('closes on Escape, and on its own button where there is no Escape', async () => {
    const wrapper = open();
    await wrapper.find('input.typed').trigger('keydown', { key: 'Escape' });
    expect(wrapper.emitted('close')).toHaveLength(1);
    await wrapper.find('button.close').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(2);
    wrapper.unmount();
  });
});
