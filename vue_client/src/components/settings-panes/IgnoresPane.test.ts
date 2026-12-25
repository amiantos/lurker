// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Mounted because the chip handlers and startEdit are not exported, and #775 was
// the two disagreeing: a test of either half alone would pass.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => void>(),
}));

import { socketSend } from '../../composables/useSocket.js';
import { useIgnoresStore, type IgnoreEntry } from '../../stores/ignores.js';
import { useNetworksStore } from '../../stores/networks.js';
import IgnoresPane from './IgnoresPane.vue';

function chip(wrapper: VueWrapper, label: string) {
  const found = wrapper.findAll('.chip').find((c) => c.text() === label);
  if (!found) throw new Error(`no chip labelled ${label}`);
  return found;
}

function submit(wrapper: VueWrapper) {
  return wrapper.find('.modal form').trigger('submit');
}

function setMask(wrapper: VueWrapper, mask: string) {
  return wrapper.findAll('.rule-form input[type="text"]')[0].setValue(mask);
}

function sentRule(): Record<string, unknown> | null {
  const call = vi
    .mocked(socketSend)
    .mock.calls.map(([payload]) => payload)
    .findLast((p) => p.type === 'add-ignore');
  return (call?.rule as Record<string, unknown>) ?? null;
}

function seedEntry(entry: Partial<IgnoreEntry> & { levels: string[] }) {
  const store = useIgnoresStore();
  store.global = [
    {
      id: 7,
      createdAt: '2026-01-01T00:00:00.000Z',
      mask: 'bob!*@*',
      channels: null,
      pattern: null,
      patternKind: 'substr',
      isExcept: false,
      expiresAt: null,
      ...entry,
    } as IgnoreEntry,
  ];
}

describe('IgnoresPane — the ALL chip and the NOHIGHLIGHT-only rule (#775)', () => {
  let wrapper: VueWrapper;

  beforeEach(async () => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    // The modal teleports to body; stubbed, it renders in place.
    wrapper = mount(IgnoresPane, { global: { stubs: { Teleport: true } } });
    await wrapper.find('.add-row button').trigger('click');
  });

  it('offers CTCPS, which stops automatic replies (#430)', async () => {
    await setMask(wrapper, 'bob');
    await chip(wrapper, 'CTCPS').trigger('click');
    await submit(wrapper);
    expect(sentRule()?.levels).toEqual(['CTCPS']);
  });

  it('starts on ALL, which is what an unqualified /ignore means', async () => {
    await setMask(wrapper, 'bob');
    await submit(wrapper);
    expect(sentRule()?.levels).toEqual(['ALL']);
  });

  // A NOHIGHLIGHT-only rule suppresses a nick's highlights without hiding
  // anything; /ignore bob NOHIGHLIGHT makes one.
  it('builds a NOHIGHLIGHT-only rule when ALL is switched off', async () => {
    await setMask(wrapper, 'bob');
    await chip(wrapper, 'NOHIGHLIGHT').trigger('click');
    await chip(wrapper, 'ALL').trigger('click');
    await submit(wrapper);
    expect(sentRule()?.levels).toEqual(['NOHIGHLIGHT']);
  });

  it('refuses a rule with nothing selected at all, instead of quietly meaning ALL', async () => {
    await setMask(wrapper, 'bob');
    await chip(wrapper, 'ALL').trigger('click');
    await submit(wrapper);
    expect(sentRule()).toBeNull();
    expect(wrapper.find('.form-error').text()).toContain('silencing option');
  });

  it('keeps a granular selection selectable and clearable', async () => {
    await setMask(wrapper, 'bob');
    await chip(wrapper, 'JOINS').trigger('click');
    await chip(wrapper, 'PARTS').trigger('click');
    expect(chip(wrapper, 'ALL').attributes('aria-pressed')).toBe('false');
    await chip(wrapper, 'PARTS').trigger('click');
    await submit(wrapper);
    expect(sentRule()?.levels).toEqual(['JOINS']);
  });

  // The case above never clears the last chip, so it passes with a snap-back to ALL;
  // this one catches it.
  it('does not snap back to ALL when the last granular chip is cleared', async () => {
    await setMask(wrapper, 'bob');
    await chip(wrapper, 'JOINS').trigger('click');
    await chip(wrapper, 'JOINS').trigger('click');
    expect(chip(wrapper, 'ALL').attributes('aria-pressed')).toBe('false');
    await submit(wrapper);
    expect(sentRule()).toBeNull();
  });

  // A modifier-only rule with no mask, channel or pattern matches everyone on every
  // network, and the list shows it as only `*  NOHIGHLIGHT`.
  it('refuses an unscoped highlight-suppression rule', async () => {
    await chip(wrapper, 'NOHIGHLIGHT').trigger('click');
    await chip(wrapper, 'ALL').trigger('click');
    await submit(wrapper);
    expect(sentRule()).toBeNull();
    expect(wrapper.find('.form-error').text()).toContain('silence every network');
  });

  it('combines hide levels with the modifier — the pairing the fix must not lose', async () => {
    await setMask(wrapper, 'bob');
    await chip(wrapper, 'JOINS').trigger('click');
    await chip(wrapper, 'NOHIGHLIGHT').trigger('click');
    await submit(wrapper);
    expect(sentRule()?.levels).toEqual(['JOINS', 'NOHIGHLIGHT']);
  });

  // Catches startEdit lighting ALL for ['NOHIGHLIGHT']: saving would write
  // ['ALL','NOHIGHLIGHT'] and turn a highlight suppression into a full ignore.
  it('round-trips a NOHIGHLIGHT-only rule through edit without adding ALL', async () => {
    seedEntry({ levels: ['NOHIGHLIGHT'] });
    await wrapper.vm.$nextTick();
    await wrapper.find('.device .btn-bar button').trigger('click');
    expect(chip(wrapper, 'ALL').attributes('aria-pressed')).toBe('false');
    await submit(wrapper);
    expect(sentRule()?.levels).toEqual(['NOHIGHLIGHT']);
  });

  it('round-trips a mixed rule through edit', async () => {
    seedEntry({ levels: ['JOINS', 'NOHIGHLIGHT'] });
    await wrapper.vm.$nextTick();
    await wrapper.find('.device .btn-bar button').trigger('click');
    expect(chip(wrapper, 'ALL').attributes('aria-pressed')).toBe('false');
    expect(chip(wrapper, 'JOINS').attributes('aria-pressed')).toBe('true');
    await submit(wrapper);
    expect(sentRule()?.levels).toEqual(['JOINS', 'NOHIGHLIGHT']);
  });

  it('round-trips an ALL rule through edit', async () => {
    seedEntry({ levels: ['ALL'] });
    await wrapper.vm.$nextTick();
    await wrapper.find('.device .btn-bar button').trigger('click');
    expect(chip(wrapper, 'ALL').attributes('aria-pressed')).toBe('true');
    await submit(wrapper);
    expect(sentRule()?.levels).toEqual(['ALL']);
  });

  it('keeps a modifier when ALL is switched on after it', async () => {
    await setMask(wrapper, 'bob');
    await chip(wrapper, 'ALL').trigger('click');
    await chip(wrapper, 'NONOTIFY').trigger('click');
    await chip(wrapper, 'ALL').trigger('click');
    expect(chip(wrapper, 'NONOTIFY').attributes('aria-pressed')).toBe('true');
    await submit(wrapper);
    expect(sentRule()?.levels).toEqual(['ALL', 'NONOTIFY']);
  });

  it('round-trips an ALL rule that carries modifiers', async () => {
    seedEntry({ levels: ['ALL', 'NOHIGHLIGHT', 'NONOTIFY'] });
    await wrapper.vm.$nextTick();
    await wrapper.find('.device .btn-bar button').trigger('click');
    expect(chip(wrapper, 'ALL').attributes('aria-pressed')).toBe('true');
    expect(chip(wrapper, 'NONOTIFY').attributes('aria-pressed')).toBe('true');
    await submit(wrapper);
    expect(sentRule()?.levels).toEqual(['ALL', 'NOHIGHLIGHT', 'NONOTIFY']);
  });

  it('sends the modifiers in canonical order, whatever order they were clicked in', async () => {
    await setMask(wrapper, 'bob');
    await chip(wrapper, 'ALL').trigger('click');
    await chip(wrapper, 'NONOTIFY').trigger('click');
    await chip(wrapper, 'NOHIGHLIGHT').trigger('click');
    await submit(wrapper);
    expect(sentRule()?.levels).toEqual(['NOHIGHLIGHT', 'NONOTIFY']);
  });
});

// The notification menus write rules with no mask, a channel or network scope,
// and only silencing options.
describe('IgnoresPane — silencing-only rules and scope', () => {
  let wrapper: VueWrapper;

  const sentAdd = () =>
    vi
      .mocked(socketSend)
      .mock.calls.map(([payload]) => payload)
      .findLast((p) => p.type === 'add-ignore') ?? null;

  const networkRule = (levels: string[]): IgnoreEntry =>
    ({
      id: 8,
      createdAt: '2026-01-01T00:00:00.000Z',
      mask: null,
      channels: null,
      pattern: null,
      patternKind: 'substr',
      levels,
      isExcept: false,
      expiresAt: null,
    }) as IgnoreEntry;

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    useNetworksStore().networks = [{ id: 1, name: 'libera' }] as never;
    wrapper = mount(IgnoresPane, { global: { stubs: { Teleport: true } } });
  });

  const openAdd = () => wrapper.find('.add-row button').trigger('click');
  const openFirstRule = async () => {
    await wrapper.vm.$nextTick();
    await wrapper.find('.device .btn-bar button').trigger('click');
  };

  it('refuses a mute of every network', async () => {
    await openAdd();
    await chip(wrapper, 'ALL').trigger('click');
    await chip(wrapper, 'NOUNREAD').trigger('click');
    await chip(wrapper, 'NONOTIFY').trigger('click');
    await submit(wrapper);
    expect(sentAdd()).toBeNull();
    expect(wrapper.find('.form-error').text()).toContain('silence every network');
  });

  it("opens and saves one network's Suppress Highlights rule", async () => {
    useIgnoresStore().byNetwork = { 1: [networkRule(['NOHIGHLIGHT'])] };
    await openFirstRule();
    await submit(wrapper);
    expect(sentAdd()).toMatchObject({
      networkId: 1,
      rule: { mask: null, levels: ['NOHIGHLIGHT'] },
    });
  });

  it("opens and saves one network's mute", async () => {
    useIgnoresStore().byNetwork = { 1: [networkRule(['NOUNREAD', 'NONOTIFY'])] };
    await openFirstRule();
    await submit(wrapper);
    expect(sentAdd()).toMatchObject({ networkId: 1, rule: { levels: ['NOUNREAD', 'NONOTIFY'] } });
  });

  it('goes back to the global scope for the next add', async () => {
    useIgnoresStore().byNetwork = { 1: [networkRule(['NOUNREAD', 'NONOTIFY'])] };
    await openFirstRule();
    await submit(wrapper);

    await openAdd();
    await setMask(wrapper, 'bob');
    await submit(wrapper);
    expect(sentAdd()).toMatchObject({ networkId: null, rule: { mask: 'bob', levels: ['ALL'] } });
  });

  it('refuses NOUNREAD on a rule about one sender, where it would do nothing', async () => {
    await openAdd();
    await setMask(wrapper, 'bob');
    await chip(wrapper, 'ALL').trigger('click');
    await chip(wrapper, 'NOUNREAD').trigger('click');
    await submit(wrapper);
    expect(sentAdd()).toBeNull();
    expect(wrapper.find('.form-error').text()).toContain('NOUNREAD mutes a whole');
  });
});
