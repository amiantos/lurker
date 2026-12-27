// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The mounted switcher's use of the network-name matching rules (#1465);
// switcherSort.test.ts covers the rules themselves.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useBufferNumbersStore } from '../stores/bufferNumbers.js';
import QuickSwitcher from './QuickSwitcher.vue';
import { announceBuffersOnTouch, announced } from '../test-utils/announceBuffers.js';

let mounted: VueWrapper[] = [];

function seedStores() {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [
    { id: 1, name: 'libera' },
    { id: 2, name: 'oftc' },
  ] as never;
  networks.states = { 1: { nick: 'me' }, 2: { nick: 'me' } } as never;
  const seed: [number, string][] = [
    [1, ':server:1'],
    [2, ':server:2'],
    [1, '#senpai'],
    [1, '#soju'],
    [2, '#libreoffice'],
    [2, '#debian'],
  ];
  for (const [networkId, target] of seed) {
    buffers.buffers[`${networkId}::${target}`] = {
      key: `${networkId}::${target}`,
      networkId,
      target,
      members: [],
      messages: [],
    } as never;
  }
  networks.activeKey = announced(2, '#debian').key;
}

async function type(text: string) {
  const wrapper = mount(QuickSwitcher, { attachTo: document.body });
  mounted.push(wrapper);
  await wrapper.find('input.filter').setValue(text);
  return wrapper
    .findAll('li.row')
    .map((n) => `${n.find('.net').text()}/${n.find('.target').text()}`);
}

describe('QuickSwitcher query matches network names', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    announceBuffersOnTouch();
    seedStores();
  });

  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('lists a network by its name, after the rows that match by their own name', async () => {
    expect(await type('lib')).toEqual([
      'oftc/#libreoffice',
      'libera/[server]',
      'libera/#senpai',
      'libera/#soju',
    ]);
  });

  it('narrows within a network with a second word', async () => {
    expect(await type('lib sen')).toEqual(['libera/#senpai']);
  });

  it('leaves the buffer you are in out of its own network listing', async () => {
    // The active buffer is always the most recent one, so it would otherwise
    // sort to row 0 and Enter would land where you already are.
    const networks = useNetworksStore();
    const recent = useRecentBuffersStore();
    recent.record(useBuffersStore().findByTarget(1, '#soju')!.key);
    recent.record(useBuffersStore().findByTarget(1, '#senpai')!.key);
    networks.activeKey = announced(1, '#senpai').key;

    expect(await type('libera')).toEqual(['libera/#soju', 'libera/[server]']);
  });

  // #1734: Cmd+K then Enter goes to a waiting highlight before the previous buffer.
  it('lists a highlighted buffer first, above the buffer you came from', async () => {
    const buffers = useBuffersStore();
    const recent = useRecentBuffersStore();
    recent.record(buffers.findByTarget(1, '#soju')!.key);
    recent.record(buffers.findByTarget(2, '#debian')!.key);
    const hl = buffers.findByTarget(1, '#senpai')!;
    hl.unread = 12;
    hl.highlighted = 2;

    const wrapper = mount(QuickSwitcher, { attachTo: document.body });
    mounted.push(wrapper);
    const rows = wrapper.findAll('li.row');
    expect(rows.slice(0, 2).map((n) => n.find('.target').text())).toEqual(['#senpai', '#soju']);
    // The badge counts the highlights, not every unread line.
    expect(rows[0]!.find('.badge.highlight').text()).toBe('2');
  });

  // The fixture's buffers carry no id; a numbered one needs it.
  function number(target: string, n: number) {
    const buf = useBuffersStore().findByTarget(1, target)!;
    buf.id = 500 + n;
    useBufferNumbersStore().apply([{ bufferId: buf.id, number: n }]);
  }

  // #1734: `/number 7` on #soju, then Cmd+K 7 Enter.
  it('leads with the buffer a typed number names, ahead of names holding the digits', async () => {
    announced(1, '#7seas');
    number('#soju', 7);
    expect(await type('7')).toEqual(['libera/#soju', 'libera/#7seas']);
    // Only the whole number: 77 is not buffer 7, and no buffer is 77.
    expect(await type('77')).toEqual([]);
  });

  it('shows a numbered buffer’s number on its row', async () => {
    number('#soju', 7);
    const wrapper = mount(QuickSwitcher, { attachTo: document.body });
    mounted.push(wrapper);
    const shown = wrapper
      .findAll('li.row')
      .filter((n) => n.find('.number').exists())
      .map((n) => `${n.find('.target').text()} ${n.find('.number').text()}`);
    expect(shown).toEqual(['#soju 7']);
  });

  it('still finds the buffer you are in by its own name', async () => {
    useNetworksStore().activeKey = announced(1, '#senpai').key;
    expect(await type('sen')).toEqual(['libera/#senpai']);
  });

  it('still finds a channel by name alone', async () => {
    expect(await type('soju')).toEqual(['libera/#soju']);
  });

  // #1634: the system buffer has no network, so the sidebar order the rows
  // come from doesn't carry it.
  it('finds the system buffer by name', async () => {
    expect(await type('system')).toEqual(['Lurker/[system]']);
  });

  it('finds the system buffer by the app name', async () => {
    expect(await type('lurk')).toEqual(['Lurker/[system]']);
  });

  it('lists the system buffer with no query, except from inside it', async () => {
    expect(await type('')).toContain('Lurker/[system]');
    useNetworksStore().activeKey = ':system:';
    expect(await type('')).not.toContain('Lurker/[system]');
  });
});

describe('QuickSwitcher selection', () => {
  let activated: string[] = [];

  beforeEach(() => {
    setActivePinia(createPinia());
    announceBuffersOnTouch();
    seedStores();
    activated = [];
    useBuffersStore().activate = ((networkId: number, target: string) => {
      activated.push(`${networkId}::${target}`);
    }) as never;
  });

  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
    vi.restoreAllMocks();
  });

  async function open(text: string) {
    const wrapper = mount(QuickSwitcher, { attachTo: document.body });
    mounted.push(wrapper);
    const input = wrapper.find('input.filter');
    await input.setValue(text);
    return { wrapper, input };
  }

  const selectedRow = (wrapper: VueWrapper) => wrapper.find('li.row.active .target').text();

  it('does not list the system buffer as recent when the app opened it by itself', async () => {
    // What a page load does: the system buffer opens, then the user clicks away.
    const recent = useRecentBuffersStore();
    recent.landOn(':system:');
    recent.record(':system:');
    recent.record(useBuffersStore().findByTarget(2, '#debian')!.key);
    useBuffersStore().findByTarget(1, '#soju')!.unread = 2;
    const { wrapper } = await open('');
    expect(wrapper.findAll('li.row .target').map((n) => n.text())).toEqual([
      '#soju',
      '[server]',
      '[server]',
      '[system]',
      '#libreoffice',
      '#senpai',
    ]);
  });

  it('lists the system buffer first once the user has gone back to it', async () => {
    const recent = useRecentBuffersStore();
    recent.landOn(':system:');
    recent.record(':system:');
    recent.record(useBuffersStore().findByTarget(1, '#soju')!.key);
    recent.record(':system:');
    recent.record(useBuffersStore().findByTarget(2, '#debian')!.key);
    const { wrapper } = await open('');
    expect(selectedRow(wrapper)).toBe('[system]');
  });

  it('opens the system buffer with no network id', async () => {
    const { input } = await open('system');
    await input.trigger('keydown', { key: 'Enter' });
    expect(activated).toEqual(['null:::system:']);
  });

  it('stays on the highlighted row when an unread count reorders the list', async () => {
    // 'lib' lists #libreoffice, then libera's [server], #senpai, #soju.
    const { wrapper, input } = await open('lib');
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'ArrowDown' });
    expect(selectedRow(wrapper)).toBe('#senpai');

    (useBuffersStore().findByTarget(1, '#soju')! as { unread: number }).unread = 3;
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll('li.row .target').map((n) => n.text())).toEqual([
      '#libreoffice',
      '#soju',
      '[server]',
      '#senpai',
    ]);

    expect(selectedRow(wrapper)).toBe('#senpai');
    await input.trigger('keydown', { key: 'Enter' });
    expect(activated).toEqual(['1::#senpai']);
  });

  it('keeps a valid selection when the highlighted row goes away', async () => {
    const { wrapper, input } = await open('lib');
    for (let i = 0; i < 3; i++) await input.trigger('keydown', { key: 'ArrowDown' });
    expect(selectedRow(wrapper)).toBe('#soju');

    delete useBuffersStore().buffers[useBuffersStore().findByTarget(1, '#soju')!.key];
    await wrapper.vm.$nextTick();

    expect(selectedRow(wrapper)).toBe('#senpai');
  });

  it('leaves an untouched selection on the top row when the list rebuilds', async () => {
    // No query: Cmd+K then Enter goes to whatever is first.
    const { wrapper, input } = await open('');
    expect(selectedRow(wrapper)).toBe('[server]');

    (useBuffersStore().findByTarget(1, '#soju')! as { unread: number }).unread = 3;
    await wrapper.vm.$nextTick();

    expect(selectedRow(wrapper)).toBe('#soju');
    await input.trigger('keydown', { key: 'Enter' });
    expect(activated).toEqual(['1::#soju']);
  });

  it('keeps the highlighted row through a trailing space or a change of case', async () => {
    const { wrapper, input } = await open('lib');
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'ArrowDown' });

    await input.setValue('lib ');
    expect(selectedRow(wrapper)).toBe('#senpai');
    await input.setValue('LIB ');
    expect(selectedRow(wrapper)).toBe('#senpai');
  });

  it('does not scroll the list when a rebuild moves the highlighted row', async () => {
    const { wrapper, input } = await open('lib');
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'ArrowDown' });
    await wrapper.vm.$nextTick();

    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    (useBuffersStore().findByTarget(1, '#soju')! as { unread: number }).unread = 3;
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();

    expect(selectedRow(wrapper)).toBe('#senpai');
    expect(scroll).not.toHaveBeenCalled();
  });

  it('ignores the first pointer event, then follows a real move', async () => {
    const { wrapper } = await open('lib');
    const rows = wrapper.findAll('li.row');

    await rows[2].trigger('mousemove', { clientX: 10, clientY: 50 });
    expect(selectedRow(wrapper)).toBe('#libreoffice');

    await rows[2].trigger('mousemove', { clientX: 10, clientY: 52 });
    expect(selectedRow(wrapper)).toBe('#senpai');
  });

  it('returns to the top row, scrolled into view, when the query changes', async () => {
    const { wrapper, input } = await open('lib');
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'ArrowDown' });
    await wrapper.vm.$nextTick();

    const scrolled: string[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this.querySelector('.target')?.textContent ?? '');
    });
    await input.setValue('lib s');
    await wrapper.vm.$nextTick();

    // 'lib s' leaves libera's [server], #senpai, #soju.
    expect(selectedRow(wrapper)).toBe('[server]');
    expect(scrolled).toEqual(['[server]']);
  });
});
