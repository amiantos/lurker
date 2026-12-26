// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
}));

import { useCategoriesStore } from './categories.js';
import { useBuffersStore } from './buffers.js';
import { socketSend } from '../composables/useSocket.js';

const sent = () => vi.mocked(socketSend).mock.calls.map(([p]) => p);
const cat = (id: number, name: string, targets: string[], collapsed = false) => ({
  id,
  name,
  collapsed,
  buffers: targets.map((target, i) => ({ networkId: 1, target, bufferId: id * 10 + i })),
});

describe('categories store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    vi.mocked(socketSend).mockReturnValue(true);
  });

  it('replaces its state with each frame', () => {
    const store = useCategoriesStore();
    store.apply([cat(1, 'Work', ['#ops']), cat(2, 'Play', [])]);
    store.apply([cat(2, 'Play', ['#ops'])]);
    expect(store.categories.map((c) => [c.name, c.buffers.map((b) => b.target)])).toEqual([
      ['Play', ['#ops']],
    ]);
    store.apply(undefined as never);
    expect(store.categories).toEqual([]);
  });

  it('finds a category by name without case, and a buffer’s category by folded name', () => {
    const store = useCategoriesStore();
    store.apply([cat(1, 'Side Projects', ['#Ops', 'Alice'])]);
    expect(store.byName('  side projects ')?.id).toBe(1);
    expect(store.byName('side')).toBeUndefined();
    expect(store.categoryOf(1, '#ops')?.id).toBe(1);
    expect(store.categoryOf('1', 'alice')?.id).toBe(1);
    expect(store.categoryOf(2, '#ops')).toBeUndefined();
    expect(store.categoryOf(null, '#ops')).toBeUndefined();
    // memberKeys holds only the buffers this client has.
    expect([...store.memberKeys]).toEqual([]);
    useBuffersStore().ensure(1, '#ops', 10);
    expect([...store.memberKeys]).toEqual(['10']);
  });

  it('lists only the buffers this client has, under their own names', () => {
    const store = useCategoriesStore();
    const buffers = useBuffersStore();
    buffers.ensure(1, '#ops', 10);
    store.apply([cat(1, 'Work', ['#Ops', '#not-here'])]);
    expect(store.sections[0].buffers.map((b) => b.target)).toEqual(['#ops']);
  });

  it('makes a category, and one with a buffer to file in it', () => {
    const store = useCategoriesStore();
    store.create('Work');
    store.create('Play', { networkId: 1, target: '#ops' });
    expect(sent()).toEqual([
      { type: 'create-category', name: 'Work' },
      { type: 'create-category', name: 'Play', networkId: 1, target: '#ops', bufferId: undefined },
    ]);
  });

  it('folds at once, and not at all with the socket down', () => {
    const store = useCategoriesStore();
    store.apply([cat(1, 'Work', [])]);
    store.setCollapsed(1, true);
    expect(store.byId(1)?.collapsed).toBe(true);
    vi.mocked(socketSend).mockReturnValue(false);
    store.setCollapsed(1, false);
    expect(store.byId(1)?.collapsed).toBe(true);
  });

  it('takes the built-in sections’ folds from a frame that names them', () => {
    const store = useCategoriesStore();
    store.apply([], { favorites: { collapsed: true } });
    expect(store.sectionCollapsed).toEqual({ friends: false, favorites: true });
    store.apply([]);
    store.apply([], {});
    expect(store.sectionCollapsed.favorites).toBe(true);
    store.setSectionCollapsed('friends', true);
    expect(sent().at(-1)).toEqual({
      type: 'set-section-collapsed',
      section: 'friends',
      collapsed: true,
    });
    expect(store.sectionCollapsed.friends).toBe(true);
  });

  it('follows a buffer that closes, is renamed or is merged away', () => {
    const store = useCategoriesStore();
    // Buffers 10 (#ops) and 11 (alice) in Work, 20 (bob) in Play.
    store.apply([cat(1, 'Work', ['#ops', 'alice']), cat(2, 'Play', ['bob'])]);
    store.closeBuffer(10);
    store.renameBuffer(11, 'alice_');
    expect(store.categories.map((c) => c.buffers.map((b) => b.target))).toEqual([
      ['alice_'],
      ['bob'],
    ]);
    // Merged into a buffer that is filed already: one row, the survivor's.
    store.absorbBuffer(11, 20);
    expect(store.categories.map((c) => c.buffers.map((b) => b.bufferId))).toEqual([[], [20]]);
    // Merged into one that is not filed: it takes the absorbed buffer's place.
    store.absorbBuffer(20, 30);
    expect(store.categories.map((c) => c.buffers.map((b) => b.bufferId))).toEqual([[], [30]]);
  });
});
