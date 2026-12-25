// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// /category through the real composer (#1531). The parser has its own tests
// (lib/commands/category.test.ts); this is what the command sends and says.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useCategoriesStore } from '../../stores/categories.js';
import { useRecentBuffersStore } from '../../stores/recentBuffers.js';
import { socketSend } from '../../composables/useSocket.js';
import MessageInput from './MessageInput.vue';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
  socketSendWithAck: vi.fn<() => Promise<never> | null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

let mounted: VueWrapper[] = [];
const flush = () => new Promise((r) => setTimeout(r, 0));

async function run(command: string) {
  const wrapper = mount(MessageInput, { attachTo: document.body });
  mounted.push(wrapper);
  await flush();
  const el = wrapper.find('textarea').element as HTMLTextAreaElement;
  el.value = command;
  el.setSelectionRange(command.length, command.length);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await flush();
  return el;
}

// What went to the server, the input-history frames every line makes aside.
const sent = () =>
  vi
    .mocked(socketSend)
    .mock.calls.map(([payload]) => payload as Record<string, unknown>)
    .filter((p) => p.type !== 'input-history-add');
// What the command said, in the buffer it was typed in.
const said = (key = '7::#chan') =>
  (useBuffersStore().buffers[key]?.messages ?? []).map(
    (m) => (m as unknown as { text: string }).text,
  );

describe('/category', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    vi.mocked(socketSend).mockReturnValue(true);
    const networks = useNetworksStore();
    const buffers = useBuffersStore();
    networks.networks = [{ id: 7, name: 'testnet' }] as never;
    networks.states = { 7: { nick: 'me' } } as never;
    for (const target of ['#chan', '&ops', 'alice', ':server:7']) {
      buffers.buffers[`7::${target}`] = {
        networkId: 7,
        target,
        members: [],
        messages: [],
      } as never;
    }
    networks.activeKey = '7::#chan';
    useRecentBuffersStore().keys = ['7::#chan'];
    useCategoriesStore().apply([
      {
        id: 1,
        name: 'Work',
        collapsed: false,
        buffers: [{ networkId: 7, target: '&ops', bufferId: 11 }],
      },
      { id: 2, name: 'Side Projects', collapsed: true, buffers: [] },
      { id: 3, name: 'Play', collapsed: false, buffers: [] },
    ]);
  });
  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('lists the categories and what is in them', async () => {
    await run('/category');
    expect(said()).toEqual([
      'categories (3):',
      '  Work  — &ops',
      '  Side Projects (folded)',
      '  Play',
    ]);
    expect(sent()).toEqual([]);
  });

  it('adds one, and refuses a name that is taken in any case', async () => {
    await run('/category add Night Shift');
    expect(sent()).toEqual([{ type: 'create-category', name: 'Night Shift' }]);
    const el = await run('/cat add WORK');
    expect(sent()).toHaveLength(1);
    expect(said().at(-1)).toBe('/category: there is already a category named "Work".');
    // Said, so the line is done with.
    expect(el.value).toBe('');
  });

  it('renames one, to its own name in another case too', async () => {
    await run('/category rename "side projects" Evenings');
    await run('/category rename work WORK');
    await run('/category rename work play');
    await run('/category rename nope x');
    expect(sent()).toEqual([
      { type: 'rename-category', id: 2, name: 'Evenings' },
      { type: 'rename-category', id: 1, name: 'WORK' },
    ]);
    expect(said().slice(-2)).toEqual([
      '/category: there is already a category named "Play".',
      '/category: no category named "nope". /category list',
    ]);
  });

  it('removes one, saying where its buffers went', async () => {
    await run('/category remove work');
    expect(sent()).toEqual([{ type: 'delete-category', id: 1 }]);
    expect(said().at(-1)).toBe('removed category Work. Its buffer is back under its network.');
  });

  it('orders one by position, past the end meaning last', async () => {
    await run('/category order play 1');
    await run('/category order Work 99');
    expect(sent()).toEqual([
      { type: 'reorder-categories', ids: [3, 1, 2] },
      { type: 'reorder-categories', ids: [2, 3, 1] },
    ]);
    expect(said().at(-1)).toBe('moved Work to position 3.');
  });

  it('files this buffer, or a named one, in a category', async () => {
    await run('/category move side projects');
    await run('/category move ALICE Play');
    expect(sent()).toMatchObject([
      { type: 'set-buffer-category', networkId: 7, target: '#chan', categoryId: 2 },
      { type: 'set-buffer-category', networkId: 7, target: 'alice', categoryId: 3 },
    ]);
    await run('/category move &ops Work');
    await run('/category move #nope Work');
    await run('/category move Nowhere');
    expect(sent()).toHaveLength(2);
    expect(said().slice(-3)).toEqual([
      '/category: &ops is already in Work.',
      '/category: no open buffer named #nope on this network.',
      '/category: no category named "Nowhere". /category add Nowhere',
    ]);
  });

  it('takes a buffer out of its category', async () => {
    await run('/category unmove &ops');
    expect(sent()).toMatchObject([
      { type: 'set-buffer-category', networkId: 7, target: '&ops', categoryId: null },
    ]);
    await run('/category unmove');
    expect(said().at(-1)).toBe('/category: #chan is not in a category.');
  });

  it('leaves a server buffer with its network', async () => {
    useNetworksStore().activeKey = '7:::server:7';
    await run('/category move Work');
    expect(sent()).toEqual([]);
    expect(said('7:::server:7').at(-1)).toMatch(/a server buffer stays with its network/);
  });

  it('keeps the line when the socket is down', async () => {
    vi.mocked(socketSend).mockReturnValue(false);
    const el = await run('/category add Night');
    expect(said().at(-1)).toBe('/category: not connected to the server, nothing changed.');
    expect(el.value).toBe('/category add Night');
  });
});
