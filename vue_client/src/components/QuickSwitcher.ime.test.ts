// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Call-site check that the switcher's filter uses the IME-safe binding (#622).
// Reintroducing v-model here fails it.

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import QuickSwitcher from './QuickSwitcher.vue';
import { announceBuffersOnTouch, announced } from '../test-utils/announceBuffers.js';

const CHANNELS = ['#apple', '#mango', '#zebra'];

function seedStores() {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = { 1: { nick: 'me' } } as never;
  for (const target of [...CHANNELS, ':server:1']) {
    buffers.buffers[`1::${target}`] = {
      key: `1::${target}`,
      networkId: 1,
      target,
      members: [],
      messages: [],
    } as never;
  }
  networks.activeKey = announced(1, '#apple').key;
  buffersActivated = [];
  buffers.activate = ((networkId: number, target: string) => {
    buffersActivated.push(`${networkId}::${target}`);
  }) as never;
}

let mounted: VueWrapper[] = [];
let buffersActivated: string[] = [];

async function mountSwitcher() {
  const wrapper = mount(QuickSwitcher, { attachTo: document.body });
  mounted.push(wrapper);
  await nextFrame();
  const input = wrapper.find('input.filter');
  expect(input.exists()).toBe(true);
  return { wrapper, el: input.element as HTMLInputElement };
}

async function nextFrame() {
  await new Promise((r) => setTimeout(r, 0));
}

// A soft keyboard delivering one word: the DOM value updates per keystroke
// inside a composing run that never ends.
async function composeWord(el: HTMLInputElement, word: string) {
  el.dispatchEvent(new Event('compositionstart', { bubbles: true }));
  for (let i = 1; i <= word.length; i++) {
    el.value = word.slice(0, i);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  await nextFrame();
}

function labels(wrapper: VueWrapper) {
  return wrapper.findAll('li.row .target').map((n) => n.text());
}

describe('QuickSwitcher filter under IME composition', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    announceBuffersOnTouch();
    seedStores();
  });

  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('narrows the list while the word is still composing', async () => {
    const { wrapper, el } = await mountSwitcher();
    // With no query this is the alt-tab view: the active buffer (#apple) is
    // dropped, and the server and system rows come from flattenBufferOrder.
    expect(labels(wrapper)).toEqual(['[server]', '[system]', '#mango', '#zebra']);

    await composeWord(el, 'zeb');

    expect(labels(wrapper)).toEqual(['#zebra']);
  });

  it('ignores the Enter that confirms an IME candidate', async () => {
    // With a live model, onKeydown's Enter branch would pick the selected row.
    const { wrapper, el } = await mountSwitcher();
    await composeWord(el, 'zeb');

    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }),
    );
    await nextFrame();

    expect(wrapper.emitted('close')).toBeUndefined();
    expect(buffersActivated).toEqual([]);
  });

  it('keeps narrowing as the composed word grows', async () => {
    // A frozen model filters on what it held when the composition opened, so
    // it still narrows, to the wrong set.
    const { wrapper, el } = await mountSwitcher();

    await composeWord(el, 'ma');
    expect(labels(wrapper)).toEqual(['#mango']);

    await composeWord(el, 'mangoes');
    expect(labels(wrapper)).toEqual([]);
    expect(wrapper.find('p.empty').exists()).toBe(true);
  });
});
