// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Folding at the mounted sidebar (#1432).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../../composables/useSocket.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../composables/useSocket.js')>()),
  socketSend: vi.fn<() => boolean>(() => true),
}));

import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useToastsStore } from '../../stores/toasts.js';
import { useFavoritesStore } from '../../stores/favorites.js';
import { useKeyboardShortcuts } from '../../composables/useKeyboardShortcuts.js';
import { socketSend } from '../../composables/useSocket.js';
import BufferList from './BufferList.vue';
import { listEditMode } from '../../lib/listEditMode.js';
import { announceBuffersOnTouch, announced } from '../../test-utils/announceBuffers.js';

let wrapper: VueWrapper | null = null;

function rows(): string[] {
  return wrapper!.findAll('.net').map((n) => {
    const name = n.find('.net-head .name').text();
    const labels = n.findAll('.channels .label').map((l) => l.text());
    return `${name}: ${labels.join(' ')}`.trim();
  });
}

describe('BufferList folding', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    announceBuffersOnTouch();
    const networks = useNetworksStore();
    const buffers = useBuffersStore();
    networks.networks = [
      { id: 1, name: 'alpha', collapsed: false },
      { id: 2, name: 'beta', collapsed: true },
      { id: 3, name: 'gamma', collapsed: false },
    ] as never;
    networks.states = {
      1: { state: 'connected' },
      2: { state: 'connected' },
      3: { state: 'connected' },
    } as never;
    for (const [networkId, target] of [
      [1, '#a1'],
      [1, '#a2'],
      [2, '#b1'],
      [2, '#b2'],
      [3, '#c1'],
      [3, '#c2'],
    ] as [number, string][]) {
      buffers.buffers[`${networkId}::${target}`] = {
        key: `${networkId}::${target}`,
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
    networks.activeKey = announced(1, '#a2').key;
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

  const down = () =>
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ArrowDown',
        code: 'ArrowDown',
        altKey: true,
        bubbles: true,
      }),
    );

  const up = () =>
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ArrowUp',
        code: 'ArrowUp',
        altKey: true,
        bubbles: true,
      }),
    );
  const clickRow = async (label: string) => {
    const el = wrapper!.findAll('.channels li').find((l) => l.text().includes(label))!;
    await el.trigger('click');
    await nextTick();
  };
  const clickHead = async (name: string) => {
    const el = wrapper!.findAll('.net-head').find((l) => l.text().includes(name))!;
    await el.trigger('click');
    await nextTick();
  };

  it('keeps a folded network folded as you step through the list (#1533)', async () => {
    await nextTick();
    expect(rows()).toEqual(['LURKER:', 'alpha: #a1 #a2', 'beta:', 'gamma: #c1 #c2']);

    // Alt+Down from #a2 walks past beta's quiet rows.
    down();
    await nextTick();
    expect(useNetworksStore().activeKey).toBe(useBuffersStore().findByTarget(3, '#c1')!.key);
    expect(rows()[2]).toBe('beta:');
  });

  // #1629
  describe('dragging a header', () => {
    const list = () =>
      wrapper!.findAllComponents({ name: 'draggable' }).find((d) => d.classes('networks'))!;
    const drop = async (order: number[]) => {
      const rows = list().props('list') as { id: number }[];
      list().vm.$emit('start');
      rows.splice(0, rows.length, ...order.map((id) => rows.find((r) => r.id === id)!));
      list().vm.$emit('end');
      await nextTick();
      await nextTick();
    };
    const names = () => rows().map((r) => r.split(':')[0]);

    it('drags by the header only, and trades rows with no other list', () => {
      const attrs = list().vm.$attrs as Record<string, unknown>;
      expect(attrs.handle).toBe('.net-head');
      expect(attrs.group).toEqual({ name: 'networks', pull: false, put: false });
    });

    // #1658: a hold-to-drag fought with scrolling and with the long-press menu.
    it('drags for a finger only in the edit mode, and then by the grip', async () => {
      const press = (pointerType: string, target: Element) =>
        ({ type: 'pointerdown', pointerType, target }) as unknown as Event;
      const lists = () => wrapper!.findAllComponents({ name: 'draggable' });
      // Every list that drags, not the networks' alone.
      const refused = (evt: Event) =>
        lists().map((d) => (d.vm.$attrs.filter as (evt: Event) => boolean)(evt));
      const head = wrapper!.find('.networks .net-head').element;
      expect(lists().length).toBeGreaterThan(0);
      expect(refused(press('touch', head)).every(Boolean)).toBe(true);
      expect(refused(press('mouse', head)).some(Boolean)).toBe(false);
      for (const d of lists()) {
        // The press is left to scroll, tap or open the menu.
        expect(d.vm.$attrs['prevent-on-filter']).toBe(false);
      }
      expect(wrapper!.find('.head-grip').exists()).toBe(false);
      expect(wrapper!.find('.edit-bar').exists()).toBe(false);

      listEditMode.value = true;
      await nextTick();
      const grip = wrapper!.find('.net-head .head-grip').element;
      expect(refused(press('touch', grip)).some(Boolean)).toBe(false);
      expect(refused(press('touch', head)).every(Boolean)).toBe(true);
      expect(refused(press('mouse', head)).some(Boolean)).toBe(false);
      expect(list().vm.$attrs.handle).toBe('.net-head');

      await wrapper!.find('.edit-bar button').trigger('click');
      expect(listEditMode.value).toBe(false);
      expect(wrapper!.find('.head-grip').exists()).toBe(false);
      // The finger that pressed shows the way into the mode.
      expect(wrapper!.find('.net-edit').classes()).toContain('touch-seen');
    });

    it('sends the new order, and keeps it while the answer is on its way', async () => {
      const networks = useNetworksStore();
      const reorder = vi.fn<(ids: number[]) => Promise<void>>(() => new Promise(() => {}));
      networks.reorder = reorder as never;
      await drop([3, 1, 2]);
      expect(reorder.mock.calls).toEqual([[[3, 1, 2]]]);
      expect(names()).toEqual(['LURKER', 'gamma', 'alpha', 'beta']);
    });

    it('sends nothing for a header dropped where it was', async () => {
      const reorder = vi.fn<(ids: number[]) => Promise<void>>(async () => {});
      useNetworksStore().reorder = reorder as never;
      await drop([1, 2, 3]);
      expect(reorder).not.toHaveBeenCalled();
    });

    it('goes back to the store’s order when the server refuses', async () => {
      useNetworksStore().reorder = (async () => {
        throw new Error('409');
      }) as never;
      await drop([2, 1, 3]);
      expect(names()).toEqual(['LURKER', 'alpha', 'beta', 'gamma']);
      expect(useToastsStore().items.at(-1)).toMatchObject({
        kind: 'error',
        title: 'Networks not reordered',
      });
    });

    it('a header put back does not send its old order over a newer one', async () => {
      const networks = useNetworksStore();
      const reorder = vi.fn<(ids: number[]) => Promise<void>>(async () => {});
      networks.reorder = reorder as never;
      list().vm.$emit('start');
      // Mid-drag, another device reorders and adds a network.
      const [a, b, c] = networks.networks;
      networks.networks = [b, a, c, { id: 4, name: 'delta' }] as never;
      await nextTick();
      expect(names()).toEqual(['LURKER', 'alpha', 'beta', 'gamma']);
      list().vm.$emit('end');
      await nextTick();
      expect(reorder).not.toHaveBeenCalled();
      expect(names()).toEqual(['LURKER', 'beta', 'alpha', 'gamma', 'delta']);
    });

    it('holds the dropped order against the store until its answer lands', async () => {
      const networks = useNetworksStore();
      let answer!: () => void;
      networks.reorder = ((ids: number[]) =>
        new Promise<void>((resolve) => {
          answer = () => {
            networks.networks = ids.map((id) => networks.networks.find((n) => n.id === id)!);
            resolve();
          };
        })) as never;
      await drop([3, 1, 2]);
      // Something else replaces the store's list first, in the old order.
      networks.networks = [...networks.networks];
      await nextTick();
      expect(names()).toEqual(['LURKER', 'gamma', 'alpha', 'beta']);
      answer();
      await nextTick();
      await nextTick();
      expect(names()).toEqual(['LURKER', 'gamma', 'alpha', 'beta']);
    });

    it('follows the store: a network added, one gone', async () => {
      const networks = useNetworksStore();
      networks.networks = [...networks.networks.slice(1), { id: 4, name: 'delta' }] as never;
      await nextTick();
      expect(names()).toEqual(['LURKER', 'beta', 'gamma', 'delta']);
    });
  });

  // The server spells a favorite its own way; under rfc1459 the local buffer
  // can spell the same name with other brackets. One row, under FRIENDS.
  it('lists a favorite once when the server spells it another way', async () => {
    const networks = useNetworksStore();
    networks.states[1] = { state: 'connected', casemapping: 'rfc1459' } as never;
    useBuffersStore().buffers['9'] = {
      key: '9',
      id: 9,
      networkId: 1,
      target: 'nick{a}',
      members: [],
      messages: [],
      unread: 0,
      highlighted: 0,
    } as never;
    useFavoritesStore().apply([{ networkId: 1, target: 'Nick[a]', bufferId: 9 }]);
    await nextTick();
    await nextTick();
    expect(rows()).toEqual([
      'LURKER:',
      'FRIENDS: nick{a}',
      'alpha: #a1 #a2',
      'beta:',
      'gamma: #c1 #c2',
    ]);
  });

  // #1619: sorting every network's rows on each render cost 30ms a message on
  // a large list.
  it('sorts nothing when a buffer only gains unread lines, or you change buffer', async () => {
    await nextTick();
    const compare = vi.spyOn(String.prototype, 'localeCompare');
    try {
      const buffers = useBuffersStore();
      buffers.buffers['1::#a1']!.unread = 3;
      await nextTick();
      buffers.buffers['3::#c2']!.highlighted = 1;
      await nextTick();
      useNetworksStore().activeKey = announced(3, '#c1').key;
      await nextTick();
      expect(rows()).toEqual(['LURKER:', 'alpha: #a1 #a2', 'beta:', 'gamma: #c1 #c2']);
      expect(compare).not.toHaveBeenCalled();
      // A buffer opening is a change of order, and does sort.
      buffers.buffers['1::#a0'] = {
        ...buffers.buffers['1::#a1']!,
        key: '1::#a0',
        target: '#a0',
      } as never;
      await nextTick();
      expect(rows()[1]).toBe('alpha: #a0 #a1 #a2');
      expect(compare).toHaveBeenCalled();
    } finally {
      compare.mockRestore();
    }
  });

  it('lists the one buffer you go into, and nothing more', async () => {
    useBuffersStore().buffers['2::#b1']!.unread = 3;
    await nextTick();
    expect(rows()[2]).toBe('beta: #b1');

    await clickRow('#b1');
    expect(useNetworksStore().activeKey).toBe(useBuffersStore().findByTarget(2, '#b1')!.key);
    expect(rows()[2]).toBe('beta: #b1');

    // Alt+Up leaves it; read, it has nothing to list it for.
    useBuffersStore().buffers['2::#b1']!.unread = 0;
    up();
    await nextTick();
    expect(useNetworksStore().activeKey).toBe(useBuffersStore().findByTarget(1, '#a2')!.key);
    expect(rows()[2]).toBe('beta:');
  });

  it('stays folded for a click on its header', async () => {
    await clickHead('beta');
    expect(useNetworksStore().activeKey).toBe(useBuffersStore().findByTarget(2, ':server:2')!.key);
    expect(rows()[2]).toBe('beta:');
  });

  it("lists a folded network's unread channels (#1533)", async () => {
    const buffers = useBuffersStore();
    buffers.buffers['2::#b1']!.unread = 3;
    await nextTick();
    expect(rows()[2]).toBe('beta: #b1');
    // The count is on the row, not the header.
    const beta = wrapper!.findAll('.net')[2]!;
    expect(beta.find('.net-head .badge').exists()).toBe(false);
    expect(beta.find('.net-head').classes()).not.toContain('unread');
  });
});

describe('BufferList folding by the chevron (#1527)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    announceBuffersOnTouch();
    const networks = useNetworksStore();
    const buffers = useBuffersStore();
    networks.networks = [
      { id: 1, name: 'alpha', collapsed: false },
      { id: 2, name: 'beta', collapsed: true },
    ] as never;
    networks.states = { 1: { state: 'connected' }, 2: { state: 'connected' } } as never;
    for (const [networkId, target, highlighted] of [
      [1, '#a1', 0],
      [2, '#b1', 0],
      [2, '#b2', 1],
    ] as [number, string, number][]) {
      buffers.buffers[`${networkId}::${target}`] = {
        key: `${networkId}::${target}`,
        networkId,
        target,
        members: [],
        messages: [],
        unread: highlighted,
        highlighted,
        joined: true,
      } as never;
    }
    buffers.activate = ((networkId: number, target: string) => {
      networks.activeKey = announced(networkId, target).key;
    }) as never;
    wrapper = mount(BufferList, { attachTo: document.body });
  });
  afterEach(() => {
    vi.mocked(socketSend).mockReturnValue(true);
    wrapper?.unmount();
    wrapper = null;
  });

  const chevron = (name: string) =>
    wrapper!
      .findAll('.net')
      .find((n) => n.find('.net-head .name').text() === name)!
      .find('.net-fold');

  it('shows a folded network folded, down to its highlighted rows', () => {
    expect(rows()).toEqual(['LURKER:', 'alpha: #a1', 'beta: #b2']);
  });

  it('opens and folds by the chevron alone, without opening a buffer', async () => {
    const networks = useNetworksStore();
    await chevron('beta').trigger('click');
    expect(rows()[2]).toBe('beta: #b1 #b2');
    expect(networks.networkById(2)!.collapsed).toBe(false);
    await chevron('alpha').trigger('click');
    expect(rows()[1]).toBe('alpha:');
    expect(networks.activeKey).toBeNull();
  });

  it('still opens a folded network with the socket down', async () => {
    vi.mocked(socketSend).mockReturnValue(false);
    await chevron('beta').trigger('click');
    expect(rows()[2]).toBe('beta: #b1 #b2');
    expect(useNetworksStore().networkById(2)!.collapsed).toBe(true);
  });
});
