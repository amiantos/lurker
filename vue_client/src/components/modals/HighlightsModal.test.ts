// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The activity modal's ignore filter. A reaction row is judged as what it is —
// the reactor sending the reaction — not as the user's own line it sits on.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

const api = vi.fn<(url: string) => Promise<unknown>>();
vi.mock('../../api.js', () => ({ api: (url: string) => api(url) }));
vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
}));

import HighlightsModal from './HighlightsModal.vue';
import { useIgnoresStore, type IgnoreEntry } from '../../stores/ignores.js';
import { useBuffersStore } from '../../stores/buffers.js';

const NET = 1;

function rule(over: Partial<IgnoreEntry>): IgnoreEntry {
  return {
    id: 1,
    mask: null,
    channels: null,
    pattern: null,
    patternKind: 'substr',
    levels: ['ALL'],
    isExcept: false,
    expiresAt: null,
    createdAt: '',
    ...over,
  } as IgnoreEntry;
}

const reaction = (nick: string, userhost: string, value: string, reactionId: number) => ({
  kind: 'reaction',
  id: 10,
  reactionId,
  networkId: NET,
  target: '#c',
  nick,
  userhost,
  value,
  text: 'my spoiler line',
  time: '2026-09-25T12:00:00.000Z',
});

async function openWith(rules: IgnoreEntry[]) {
  useIgnoresStore().applySnapshot([{ networkId: NET, ignoredMasks: rules }], []);
  api.mockResolvedValue({
    items: [
      reaction('carol', 'carol!~c@good.host', '👍', 1),
      reaction('mallory', 'mallory!~m@evil.host', '🎉', 2),
    ],
    next: null,
  });
  const wrapper = mount(HighlightsModal, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

const shown = (wrapper: Awaited<ReturnType<typeof openWith>>) =>
  wrapper.findAll('.match-list .reaction').map((r) => r.text());

describe('activity modal ignore filter', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    api.mockReset();
  });

  it('matches a pattern ignore against the reaction, not the line it’s on', async () => {
    // The user's own line says "spoiler"; neither reaction does.
    const wrapper = await openWith([rule({ pattern: 'spoiler' })]);
    expect(shown(wrapper)).toEqual(['👍', '🎉']);
    wrapper.unmount();
  });

  it('applies a host-mask ignore to the reactor', async () => {
    const wrapper = await openWith([rule({ mask: '*!*@evil.host' })]);
    expect(shown(wrapper)).toEqual(['👍']);
    wrapper.unmount();
  });
});

describe('activity modal unread dots (#1529)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    api.mockReset();
  });

  const highlight = (id: number, target: string) => ({
    kind: 'highlight',
    id,
    networkId: NET,
    target,
    nick: 'alice',
    text: `line ${id}`,
    time: '2026-09-25T12:00:00.000Z',
  });

  it('dots a highlight past its buffer’s read marker, and clears it as the buffer is read', async () => {
    const buffers = useBuffersStore();
    // Folded: the buffer is #Chan, the feed says #chan.
    const chan = buffers.ensure(NET, '#Chan', 9);
    chan.lastReadId = 20;
    buffers.ensure(NET, '#old', 11).lastReadId = 100;
    buffers.ensure(NET, ':server:1', 12);
    api.mockResolvedValue({
      items: [
        highlight(30, '#chan'),
        highlight(20, '#chan'),
        // No buffer on this client holds its place.
        highlight(40, '#closed'),
        // Stored under the name its buffer had then; another buffer has that
        // name now, and has read past it.
        { ...highlight(45, '#old'), bufferId: 9 },
        // A status line in a server buffer counts as unread nowhere.
        highlight(60, ':server:1'),
        // The marker does not count reactions.
        { ...reaction('carol', 'carol!~c@good.host', '👍', 1), id: 50 },
      ],
      next: null,
    });
    const wrapper = mount(HighlightsModal, { attachTo: document.body });
    await flushPromises();
    const dotted = () =>
      wrapper
        .findAll('.match-list .row')
        .filter((r) => r.find('.unread-dot').exists())
        .map((r) => r.find('.body').text());
    expect(dotted().map((t) => t.match(/line \d+/)?.[0])).toEqual(['line 30', 'line 45']);
    expect(wrapper.find('.unread-dot').attributes('role')).toBe('img');

    chan.lastReadId = 45;
    await wrapper.vm.$nextTick();
    expect(dotted()).toEqual([]);
    wrapper.unmount();
  });
});
