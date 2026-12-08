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
    expect([...store.memberKeys]).toEqual(['1::#ops', '1::alice']);
  });

  it('lists only the buffers this client has, under their local casing', () => {
    const store = useCategoriesStore();
    const buffers = useBuffersStore();
    buffers.ensure(1, '#ops');
    store.apply([cat(1, 'Work', ['#Ops', '#not-here'])]);
    expect(store.sections[0].buffers.map((b) => b.target)).toEqual(['#ops']);
  });

  it('files a buffer in a category once the create comes back with its id', () => {
    const store = useCategoriesStore();
    store.createAndPlace('Work', 1, '#ops');
    expect(sent()).toEqual([{ type: 'create-category', name: 'Work' }]);
    store.apply([cat(4, 'work', [])]);
    expect(sent().at(-1)).toMatchObject({
      type: 'set-buffer-category',
      networkId: 1,
      target: '#ops',
      categoryId: 4,
    });
    // Once: a later frame files nothing more.
    store.apply([cat(4, 'work', ['#ops'])]);
    expect(sent()).toHaveLength(2);
  });

  it('files nothing when the create was refused, or never sent', () => {
    const store = useCategoriesStore();
    store.createAndPlace('Work', 1, '#ops');
    store.apply([]);
    store.apply([cat(4, 'Work', [])]);
    expect(sent()).toHaveLength(1);

    vi.mocked(socketSend).mockReturnValue(false);
    expect(store.createAndPlace('Play', 1, '#ops')).toBe(false);
    vi.mocked(socketSend).mockReturnValue(true);
    store.apply([cat(5, 'Play', [])]);
    expect(sent().filter((p) => p.type === 'set-buffer-category')).toEqual([]);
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

  it('follows a buffer that closes or is renamed', () => {
    const store = useCategoriesStore();
    store.apply([cat(1, 'Work', ['#ops', 'alice']), cat(2, 'Play', ['bob'])]);
    store.dropBuffer(1, '#OPS');
    store.rekeyBuffer(1, 'Alice', 'alice_');
    expect(store.categories.map((c) => c.buffers.map((b) => b.target))).toEqual([
      ['alice_'],
      ['bob'],
    ]);
    // Renamed onto a buffer that is filed already: one row, the destination's.
    store.rekeyBuffer(1, 'alice_', 'bob');
    expect(store.categories.map((c) => c.buffers.map((b) => b.target))).toEqual([[], ['bob']]);
  });
});
