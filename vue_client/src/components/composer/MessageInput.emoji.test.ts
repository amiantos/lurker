// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The composer's emoji panel (#1751): a pick goes into the draft at the caret.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useInputHistoryStore } from '../../stores/inputHistory.js';
import {
  dismissEmojiPanel,
  insertEmoji,
  setEmojiPanelOpen,
  useComposerOverlay,
} from '../../composables/useComposerOverlay.js';
import MessageInput from './MessageInput.vue';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => void>(),
  socketSendWithAck: vi.fn<() => Promise<unknown> | null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

let mounted: VueWrapper[] = [];

async function flush() {
  await new Promise((r) => setTimeout(r, 0));
}

async function mountComposer() {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = { 1: { nick: 'me' } } as never;
  buffers.buffers['1::#zebra'] = {
    key: '1::#zebra',
    id: 7,
    networkId: 1,
    target: '#zebra',
    members: [],
    messages: [],
  } as never;
  networks.activeKey = '1::#zebra';
  const wrapper = mount(MessageInput, { attachTo: document.body });
  mounted.push(wrapper);
  await flush();
  return wrapper.find('textarea').element as HTMLTextAreaElement;
}

async function typeAndSelect(el: HTMLTextAreaElement, value: string, start: number, end: number) {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
  el.setSelectionRange(start, end);
}

async function key(el: HTMLTextAreaElement, name: string) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  await flush();
}

beforeEach(() => {
  setActivePinia(createPinia());
});

afterEach(() => {
  for (const w of mounted) w.unmount();
  mounted = [];
  setEmojiPanelOpen(false);
});

describe('composer emoji panel', () => {
  it('puts a pick in at the caret and leaves the caret after it', async () => {
    const el = await mountComposer();
    await typeAndSelect(el, 'one two', 3, 3);
    insertEmoji('🦴');
    await flush();
    expect(el.value).toBe('one🦴 two');
    expect(el.selectionStart).toBe(3 + '🦴'.length);
    // The next pick follows it.
    insertEmoji('🔥');
    await flush();
    expect(el.value).toBe('one🦴🔥 two');
  });

  it('replaces a selection', async () => {
    const el = await mountComposer();
    await typeAndSelect(el, 'one two', 4, 7);
    insertEmoji('🦴');
    await flush();
    expect(el.value).toBe('one 🦴');
  });

  it('stays open across picks, and closes on Escape or send', async () => {
    const el = await mountComposer();
    setEmojiPanelOpen(true);
    insertEmoji('🦴');
    await flush();
    expect(useComposerOverlay().emojiPanelOpen).toBe(true);
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    el.dispatchEvent(esc);
    await flush();
    expect(useComposerOverlay().emojiPanelOpen).toBe(false);
    expect(el.value).toBe('🦴');

    setEmojiPanelOpen(true);
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    await flush();
    expect(useComposerOverlay().emojiPanelOpen).toBe(false);
  });

  it('hands the focus back to the draft when the panel is dismissed', async () => {
    const el = await mountComposer();
    el.blur();
    setEmojiPanelOpen(true);
    dismissEmojiPanel();
    expect(useComposerOverlay().emojiPanelOpen).toBe(false);
    expect(document.activeElement).toBe(el);
  });

  it('ends a history walk, so the next arrow key does not undo the pick', async () => {
    const el = await mountComposer();
    useInputHistoryStore().add(7, 'an earlier line');
    await key(el, 'ArrowUp');
    expect(el.value).toBe('an earlier line');
    insertEmoji('🔥');
    await flush();
    expect(el.value).toBe('an earlier line🔥');
    // Still walking, Down would put back the empty draft from before the walk.
    await key(el, 'ArrowDown');
    expect(el.value).toBe('an earlier line🔥');
  });

  it('/emoji in the system buffer says why nothing opened', async () => {
    const el = await mountComposer();
    const buffers = useBuffersStore();
    buffers.buffers[':system:'] = {
      key: ':system:',
      networkId: null,
      target: ':system:',
      members: [],
      messages: [],
    } as never;
    useNetworksStore().activeKey = ':system:';
    await flush();
    await typeAndSelect(el, '/emoji cat', 10, 10);
    await key(el, 'Enter');
    expect(useComposerOverlay().emojiPanelOpen).toBe(false);
    const lines = (buffers.buffers[':system:'] as unknown as { messages: { text: string }[] })
      .messages;
    expect(lines.map((m) => m.text).join('\n')).toContain('/emoji: open a channel');
  });

  it('/emoji opens the panel on its search', async () => {
    const el = await mountComposer();
    await typeAndSelect(el, '/emoji crying face', 18, 18);
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    await flush();
    expect(useComposerOverlay().emojiPanelOpen).toBe(true);
    expect(useComposerOverlay().emojiPanelQuery).toBe('crying face');
    expect(el.value).toBe('');
  });
});
