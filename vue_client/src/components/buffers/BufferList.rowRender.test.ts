// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// What re-renders when one buffer changes (#1619). A row is a component so
// that a line arriving, or a change of buffer, re-renders the rows it
// concerns and not the list: the list's render cost grows with its length,
// and was paid for every message.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../../composables/useSocket.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../composables/useSocket.js')>()),
  socketSend: vi.fn<() => boolean>(() => true),
}));

import { useCategoriesStore } from '../../stores/categories.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useFavoritesStore } from '../../stores/favorites.js';
import { usePinsStore } from '../../stores/pins.js';
import BufferList from './BufferList.vue';

let wrapper: VueWrapper | null = null;
// Each component that re-rendered since the last reset: the list by name, a
// row by its buffer.
let updated: string[] = [];

const TARGETS = ['#a1', '#a2', '#a3', '#a4', '#a5', 'friend'];

describe('BufferList: what a change re-renders', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    useCategoriesStore().apply([
      {
        id: 1,
        name: 'Work',
        collapsed: false,
        buffers: [{ networkId: 1, target: '#a4', bufferId: 4 }],
      },
    ]);
    const networks = useNetworksStore();
    const buffers = useBuffersStore();
    // beta is folded, and hides its muted channels: both decide what to list
    // from unread counts and the buffer you are in.
    networks.networks = [
      { id: 1, name: 'alpha', collapsed: false },
      { id: 2, name: 'beta', collapsed: true, hide_muted: true },
    ] as never;
    networks.states = { 1: { state: 'connected' }, 2: { state: 'connected' } } as never;
    for (const [i, target] of ['#b1', '#b2'].entries()) {
      buffers.buffers[`2::${target}`] = {
        id: 20 + i,
        networkId: 2,
        target,
        members: [],
        messages: [],
        unread: i,
        highlighted: 0,
        joined: true,
      } as never;
    }
    TARGETS.forEach((target, i) => {
      buffers.buffers[`1::${target}`] = {
        id: i + 1,
        networkId: 1,
        target,
        members: [],
        messages: [],
        unread: 0,
        highlighted: 0,
        joined: true,
      } as never;
    });
    usePinsStore().byNetwork = { 1: ['#a3'] } as never;
    useFavoritesStore().apply([
      { networkId: 1, target: '#a5', bufferId: 5, kind: 'channel' },
      { networkId: 1, target: 'friend', bufferId: 6, kind: 'friend' },
    ] as never);
    networks.activeKey = '1::#a1';
    wrapper = mount(BufferList, {
      attachTo: document.body,
      global: {
        mixins: [
          {
            updated(this: {
              $options: { __name?: string; name?: string };
              $props: { buf?: { target: string } };
            }) {
              updated.push(
                this.$props.buf?.target ?? this.$options.__name ?? this.$options.name ?? '?',
              );
            },
          },
        ],
      },
    });
    await nextTick();
    await nextTick();
    updated = [];
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  const settle = async () => {
    await nextTick();
    const seen = updated.toSorted();
    updated = [];
    return seen;
  };

  it('draws every kind of row', () => {
    expect(wrapper!.findAll('.channels li .label').map((l) => l.text())).toEqual([
      'friend',
      '#a5',
      '#a4',
      '#a3',
      '#a1',
      '#a2',
      '#b2',
    ]);
  });

  it('re-renders one row for a line in its buffer, wherever the row is', async () => {
    const { buffers } = useBuffersStore();
    for (const target of TARGETS) {
      buffers[`1::${target}`]!.unread += 1;
      expect(await settle()).toEqual([target]);
      buffers[`1::${target}`]!.highlighted += 1;
      expect(await settle()).toEqual([target]);
    }
    expect(wrapper!.findAll('.channels li.unread.highlighted')).toHaveLength(TARGETS.length);
  });

  it('re-renders the row left and the row entered on a change of buffer', async () => {
    useNetworksStore().activeKey = '1::#a2';
    expect(await settle()).toEqual(['#a1', '#a2']);
    expect(wrapper!.find('.channels li.active .label').text()).toBe('#a2');
  });

  // The other side: a change to what the list holds is the list's to draw.
  it('re-renders the list when a buffer is added', async () => {
    useBuffersStore().buffers['1::#a0'] = {
      id: 9,
      networkId: 1,
      target: '#a0',
      members: [],
      messages: [],
      unread: 0,
      highlighted: 0,
      joined: true,
    } as never;
    const seen = await settle();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((name) => TARGETS.includes(name))).toEqual([]);
    expect(wrapper!.findAll('.channels li .label').map((l) => l.text())).toContain('#a0');
  });

  it('re-renders the list when a folded network gains a row to show, not when one it shows gains a line', async () => {
    const { buffers } = useBuffersStore();
    buffers['2::#b2']!.unread += 1;
    expect(await settle()).toEqual(['#b2']);
    buffers['2::#b1']!.unread = 1;
    expect((await settle()).length).toBeGreaterThan(1);
    expect(wrapper!.findAll('.channels li .label').map((l) => l.text())).toContain('#b1');
  });
});
