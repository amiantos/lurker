// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Custom categories in the mounted sidebar (#1531).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../../composables/useSocket.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../composables/useSocket.js')>()),
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
}));

// Before the other stores. useSocket imports this store, and loaded after
// them, through that cycle, its socketSend is not the mock above.
import { useCategoriesStore, type Category } from '../../stores/categories.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useFavoritesStore } from '../../stores/favorites.js';
import { useNickMetadataStore } from '../../stores/nickMetadata.js';
import { useContextMenu } from '../../composables/useContextMenu.js';
import { useKeyboardShortcuts } from '../../composables/useKeyboardShortcuts.js';
import { socketSend } from '../../composables/useSocket.js';
import BufferList from './BufferList.vue';
import { announceBuffersOnTouch, announced } from '../../test-utils/announceBuffers.js';

let wrapper: VueWrapper | null = null;
let nextBufferId = 1;
const ids: Record<string, number> = {};

// Each group as "NAME: row row", top to bottom, a row's network hint included.
function rows(): string[] {
  return wrapper!.findAll('.net').map((n) => {
    const name = n.find('.net-head .name').text();
    const labels = n.findAll('.channels .label').map((l) => l.text());
    return `${name}: ${labels.join(' ')}`.trim();
  });
}

const entry = (networkId: number, target: string) => ({
  networkId,
  target,
  bufferId: ids[`${networkId}::${target}`],
});
const category = (id: number, name: string, buffers: Category['buffers'], collapsed = false) => ({
  id,
  name,
  collapsed,
  buffers,
});
const sent = () => vi.mocked(socketSend).mock.calls.map((c) => c[0]);

describe('BufferList custom categories', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    announceBuffersOnTouch();
    vi.mocked(socketSend).mockClear();
    vi.mocked(socketSend).mockReturnValue(true);
    useContextMenu().close();
    const networks = useNetworksStore();
    const buffers = useBuffersStore();
    networks.networks = [
      { id: 1, name: 'alpha', collapsed: false },
      { id: 2, name: 'beta', collapsed: false },
    ] as never;
    networks.states = { 1: { state: 'connected' }, 2: { state: 'connected' } } as never;
    for (const [networkId, target] of [
      [1, '#ops'],
      [1, '#dev'],
      [1, 'alice'],
      [2, '#ops'],
      [2, '#meta'],
    ] as [number, string][]) {
      const key = `${networkId}::${target}`;
      ids[key] = nextBufferId++;
      // A buffer is stored under its id.
      buffers.buffers[String(ids[key])] = {
        key: String(ids[key]),
        id: ids[key],
        networkId,
        target,
        members: [],
        messages: [],
        unread: 0,
        highlighted: 0,
        joined: true,
      } as never;
    }
    buffers.activate = ((networkId: number, target: string) => {
      networks.activeKey = announced(networkId, target).key;
    }) as never;
    networks.activeKey = announced(1, '#dev').key;
    useCategoriesStore().apply([
      category(7, 'Work', [entry(1, '#ops'), entry(1, 'alice'), entry(2, '#meta')]),
      category(8, 'Empty', []),
    ]);
    wrapper = mount(
      defineComponent({
        setup() {
          useKeyboardShortcuts();
          return () => h(BufferList);
        },
      }),
      { attachTo: document.body },
    );
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  const down = async () => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ArrowDown',
        code: 'ArrowDown',
        altKey: true,
        bubbles: true,
      }),
    );
    await nextTick();
    // The buffer landed in, as network::name.
    const at = useNetworksStore().activeBuffer;
    return at && `${at.networkId}::${at.target}`;
  };

  it('shows a filed buffer under its category and not its network', () => {
    expect(rows()).toEqual([
      'LURKER:',
      'Work: #ops alice #meta',
      // An empty category keeps its header.
      'Empty:',
      'alpha: #dev',
      'beta: #ops',
    ]);
  });

  it('follows the store: a buffer filed, taken out, a category gone', async () => {
    const categories = useCategoriesStore();
    categories.apply([
      category(7, 'Work', [entry(2, '#meta'), entry(1, '#ops')]),
      category(9, 'Play', [entry(1, '#dev')]),
    ]);
    await nextTick();
    expect(rows()).toEqual([
      'LURKER:',
      'Work: #meta #ops',
      'Play: #dev',
      'alpha: alice',
      'beta: #ops',
    ]);
    categories.apply([]);
    await nextTick();
    expect(rows()).toEqual(['LURKER:', 'alpha: #dev #ops alice', 'beta: #meta #ops']);
  });

  it('names the network on rows that share a name across the sections', async () => {
    // Favoriting beta's #ops puts two #ops rows above the networks.
    useFavoritesStore().apply([entry(2, '#ops')]);
    await nextTick();
    expect(rows()).toEqual([
      'LURKER:',
      'FAVORITES: #opsb',
      'Work: #opsa alice #meta',
      'Empty:',
      'alpha: #dev',
      'beta:',
    ]);
  });

  // #1698: the hint follows what the rows print, not their targets.
  it('drops the network once one of the two is named apart, and adds it for two named alike', async () => {
    useFavoritesStore().apply([entry(2, '#ops')]);
    const meta = useNickMetadataStore();
    meta.applyUpdate(2, '#ops', { 'display-name': 'Pager' });
    await nextTick();
    expect(rows().slice(1, 3)).toEqual(['FAVORITES: Pager', 'Work: #ops alice #meta']);

    meta.applyUpdate(1, '#ops', { 'display-name': 'pager' });
    await nextTick();
    expect(rows().slice(1, 3)).toEqual(['FAVORITES: Pagerb', 'Work: pagera alice #meta']);
  });

  it('folds from its header, and folded lists only what a folded network would', async () => {
    const buffers = useBuffersStore();
    await wrapper!.findAll('.category-head')[0].trigger('click');
    expect(sent()).toEqual([{ type: 'set-category-collapsed', id: 7, collapsed: true }]);
    await nextTick();
    expect(rows()[1]).toBe('Work:');
    expect(wrapper!.find('.category-head .net-fold').attributes('aria-expanded')).toBe('false');

    buffers.findByTarget(1, 'alice')!.unread = 2;
    buffers.findByTarget(2, '#meta')!.highlighted = 1;
    await nextTick();
    expect(rows()[1]).toBe('Work: alice #meta');
    // The active buffer stays listed, read or not.
    useNetworksStore().activeKey = announced(1, '#ops').key;
    buffers.findByTarget(1, 'alice')!.unread = 0;
    await nextTick();
    expect(rows()[1]).toBe('Work: #ops #meta');

    await wrapper!.find('.category-head .net-fold').trigger('click');
    expect(sent().at(-1)).toEqual({ type: 'set-category-collapsed', id: 7, collapsed: false });
    await nextTick();
    expect(rows()[1]).toBe('Work: #ops alice #meta');
  });

  it('walks the categories before the networks, past a folded one’s quiet rows', async () => {
    useNetworksStore().activeKey = announced(1, '#ops').key;
    expect(await down()).toBe('1::alice');
    expect(await down()).toBe('2::#meta');
    expect(await down()).toBe('1::#dev');

    useCategoriesStore().setCollapsed(7, true);
    useBuffersStore().findByTarget(2, '#meta')!.unread = 1;
    useNetworksStore().activeKey = announced(1, '#ops').key;
    await nextTick();
    expect(await down()).toBe('2::#meta');
  });

  it('folds FAVORITES and FRIENDS the same way', async () => {
    useFavoritesStore().apply([entry(2, '#ops'), entry(1, '#dev'), entry(1, 'alice')]);
    useCategoriesStore().apply([]);
    await nextTick();
    expect(rows().slice(1, 3)).toEqual(['FRIENDS: alice', 'FAVORITES: #ops #dev']);

    const head = (name: string) =>
      wrapper!.findAll('.section-head').find((h) => h.find('.name').text() === name)!;
    await head('FAVORITES').trigger('click');
    expect(sent()).toEqual([
      { type: 'set-section-collapsed', section: 'favorites', collapsed: true },
    ]);
    await nextTick();
    // #dev is the active buffer, so it stays listed.
    expect(rows().slice(1, 3)).toEqual(['FRIENDS: alice', 'FAVORITES: #dev']);

    // Stepping down from alice walks past both folded rows, to alpha's #ops.
    useNetworksStore().activeKey = announced(1, 'alice').key;
    await nextTick();
    expect(rows()[2]).toBe('FAVORITES:');
    expect(await down()).toBe('1::#ops');

    await head('FRIENDS').find('.net-fold').trigger('click');
    await nextTick();
    expect(rows()[1]).toBe('FRIENDS:');
    expect(head('FRIENDS').find('.net-fold').attributes('aria-expanded')).toBe('false');
  });

  it('opens Rename and Delete from the header’s menu button', async () => {
    await wrapper!.findAll('.category-menu')[0].trigger('click');
    const items = useContextMenu().state.items;
    expect(items.map((i) => i.label ?? (i.divider ? '—' : ''))).toEqual([
      'Rename Category…',
      '—',
      'Delete Category',
    ]);
    items[0].onClick?.();
    expect(useCategoriesStore().editor).toMatchObject({ open: true, renameId: 7 });
    items[2].onClick?.();
    expect(sent().at(-1)).toEqual({ type: 'delete-category', id: 7 });
  });
});
