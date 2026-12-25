// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The composer's formatting codes (#1609): the six toggle styles, from the
// shortcuts and from the picker's style row. What lands in the textarea is the
// byte that goes on the wire, so the tests read the value.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import {
  applyStyle,
  setColorPickerOpen,
  useComposerOverlay,
  type FormatStyle,
} from '../../composables/useComposerOverlay.js';
import MessageInput from './MessageInput.vue';
import MircColorPicker from '../pickers/MircColorPicker.vue';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => void>(),
  socketSendWithAck: vi.fn<() => Promise<unknown> | null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

const CODES: Record<FormatStyle, string> = {
  bold: '\x02',
  italic: '\x1d',
  underline: '\x1f',
  strike: '\x1e',
  monospace: '\x11',
  reverse: '\x16',
};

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

// Type `value` and select [start, end) of it.
async function typeAndSelect(el: HTMLTextAreaElement, value: string, start: number, end: number) {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
  el.setSelectionRange(start, end);
}

async function key(el: HTMLTextAreaElement, init: KeyboardEventInit) {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  await flush();
  return e;
}

beforeEach(() => {
  setActivePinia(createPinia());
});

afterEach(() => {
  for (const w of mounted) w.unmount();
  mounted = [];
  setColorPickerOpen(false);
});

describe('composer formatting — shortcuts', () => {
  it.each([
    ['b', false, 'bold'],
    ['i', false, 'italic'],
    ['u', false, 'underline'],
    ['e', false, 'monospace'],
    // Shift makes the key arrive upper-cased.
    ['X', true, 'strike'],
  ] as const)('Cmd+%s (shift %s) wraps the selection as %s', async (k, shiftKey, style) => {
    const el = await mountComposer();
    await typeAndSelect(el, 'one two', 4, 7);
    const e = await key(el, { key: k, metaKey: true, shiftKey });
    expect(e.defaultPrevented).toBe(true);
    const c = CODES[style];
    expect(el.value).toBe(`one ${c}two${c}`);
    // The wrapped words stay selected, so a second style stacks on them.
    expect([el.selectionStart, el.selectionEnd]).toEqual([5, 8]);
  });

  it('inserts one code at the caret when nothing is selected', async () => {
    const el = await mountComposer();
    await typeAndSelect(el, 'one ', 4, 4);
    await key(el, { key: 'X', metaKey: true, shiftKey: true });
    expect(el.value).toBe('one \x1e');
  });

  it('leaves the shifted and unshifted neighbours alone', async () => {
    const el = await mountComposer();
    await typeAndSelect(el, 'one', 0, 3);
    // Cmd+X is cut, Cmd+Shift+E and Cmd+Shift+B are nothing of ours.
    for (const init of [
      { key: 'x', metaKey: true },
      { key: 'E', metaKey: true, shiftKey: true },
      { key: 'B', metaKey: true, shiftKey: true },
      { key: 'e', metaKey: true, altKey: true },
    ]) {
      const e = await key(el, init);
      expect(e.defaultPrevented).toBe(false);
    }
    expect(el.value).toBe('one');
  });
});

describe('composer formatting — the picker row', () => {
  it.each(Object.keys(CODES) as FormatStyle[])('%s wraps the selection', async (style) => {
    const el = await mountComposer();
    await typeAndSelect(el, 'one two', 0, 3);
    applyStyle(style);
    await flush();
    const c = CODES[style];
    expect(el.value).toBe(`${c}one${c} two`);
  });

  it('leaves the picker open, so styles and a colour stack', async () => {
    const el = await mountComposer();
    await typeAndSelect(el, 'one', 0, 3);
    setColorPickerOpen(true);
    applyStyle('bold');
    await flush(); // a tap apart: the selection is put back in a microtask
    applyStyle('reverse');
    await flush();
    expect(useComposerOverlay().colorPickerOpen).toBe(true);
    expect(el.value).toBe('\x02\x16one\x16\x02');
  });

  // The row stays open, so a keyboard user pressing Enter on one style and
  // then the next must still be in the picker: back in the textarea, the
  // second Enter would send the message.
  it('keeps the focus on a style button worked from the keyboard', async () => {
    const el = await mountComposer();
    await typeAndSelect(el, 'one', 0, 3);
    const picker = mount(MircColorPicker, { props: { open: true }, attachTo: document.body });
    mounted.push(picker);
    const reverse = picker.find('.style.reverse').element as HTMLElement;
    reverse.focus();
    applyStyle('reverse');
    await flush();
    expect(el.value).toBe('\x16one\x16');
    expect(document.activeElement).toBe(reverse);
    // The wrapped word is still the selection for the next style.
    expect([el.selectionStart, el.selectionEnd]).toEqual([1, 4]);
  });

  it('puts the focus in the text for a press that never took it', async () => {
    const el = await mountComposer();
    await typeAndSelect(el, 'one', 0, 3);
    el.blur();
    applyStyle('bold');
    await flush();
    expect(document.activeElement).toBe(el);
  });

  it('has a button for each of the six, and each emits its style', async () => {
    const picker = mount(MircColorPicker, { props: { open: true } });
    mounted.push(picker);
    const buttons = picker.findAll('.styles .style');
    expect(buttons.map((b) => b.text())).toEqual(['B', 'I', 'U', 'S', 'M', 'R']);
    for (const b of buttons) await b.trigger('click');
    expect(picker.emitted('style')).toEqual(Object.keys(CODES).map((s) => [s]));
  });
});
