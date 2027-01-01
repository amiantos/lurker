// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// #1619: a row is a component so that a line arriving, or a change of buffer,
// re-renders its rows and not the list, whose render cost grows with length.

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
import { useNickMetadataStore } from '../../stores/nickMetadata.js';
import BufferList from './BufferList.vue';
import { announceBuffersOnTouch, announced } from '../../test-utils/announceBuffers.js';

let wrapper: VueWrapper | null = null;
// Components re-rendered since the last reset: the list by name, a row by its buffer.
let updated: string[] = [];

const TARGETS = ['#a1', '#a2', '#a3', '#a4', '#a5', 'friend'];

describe('BufferList: what a change re-renders', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    announceBuffersOnTouch();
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
        key: `2::${target}`,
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
      buffers.buffers[String(i + 1)] = {
        key: String(i + 1),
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
    usePinsStore().byNetwork = { 1: [3] };
    useFavoritesStore().apply([
      { networkId: 1, target: '#a5', bufferId: 5, kind: 'channel' },
      { networkId: 1, target: 'friend', bufferId: 6, kind: 'friend' },
    ] as never);
    networks.activeKey = announced(1, '#a1').key;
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

  // #1698: a channel under a name of the user's own. Only its row re-renders,
  // it stays where its real name sorts, and the real name is the tooltip.
  it('shows a named channel under its name, in place', async () => {
    const meta = useNickMetadataStore();
    meta.applyUpdate(1, '#A2', { 'display-name': 'Zed\x02 room' });
    expect(await settle()).toEqual(['#a2']);
    const labels = () => wrapper!.findAll('.channels li .label').map((l) => l.text());
    expect(labels()).toEqual(['friend', '#a5', '#a4', '#a3', '#a1', 'Zed room', '#b2']);
    const row = wrapper!.findAll('.channels li').find((li) => li.text().includes('Zed room'))!;
    expect(row.html()).toContain('title="#a2"');

    meta.applyUpdate(1, '#a2', null);
    await settle();
    expect(labels()).toContain('#a2');
  });

  it('re-renders one row for a line in its buffer, wherever the row is', async () => {
    const buffers = useBuffersStore();
    for (const target of TARGETS) {
      buffers.findByTarget(1, target)!.unread += 1;
      expect(await settle()).toEqual([target]);
      buffers.findByTarget(1, target)!.highlighted += 1;
      expect(await settle()).toEqual([target]);
    }
    expect(wrapper!.findAll('.channels li.unread.highlighted')).toHaveLength(TARGETS.length);
  });

  it('re-renders the row left and the row entered on a change of buffer', async () => {
    useNetworksStore().activeKey = announced(1, '#a2').key;
    expect(await settle()).toEqual(['#a1', '#a2']);
    expect(wrapper!.find('.channels li.active .label').text()).toBe('#a2');
  });

  it('re-renders the list when a buffer is added', async () => {
    useBuffersStore().buffers['9'] = {
      key: '9',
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
    const buffers = useBuffersStore();
    buffers.findByTarget(2, '#b2')!.unread += 1;
    expect(await settle()).toEqual(['#b2']);
    buffers.findByTarget(2, '#b1')!.unread = 1;
    expect((await settle()).length).toBeGreaterThan(1);
    expect(wrapper!.findAll('.channels li .label').map((l) => l.text())).toContain('#b1');
  });
});
