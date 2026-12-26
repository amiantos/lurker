// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// /number and /go through the real composer (#1734).

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useBufferNumbersStore } from '../../stores/bufferNumbers.js';
import { useRecentBuffersStore } from '../../stores/recentBuffers.js';
import { socketSend } from '../../composables/useSocket.js';
import MessageInput from './MessageInput.vue';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
  socketSendWithAck: vi.fn<() => Promise<never> | null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

let mounted: VueWrapper[] = [];
const flush = () => new Promise((r) => setTimeout(r, 0));

async function run(command: string) {
  const wrapper = mount(MessageInput, { attachTo: document.body });
  mounted.push(wrapper);
  await flush();
  const el = wrapper.find('textarea').element as HTMLTextAreaElement;
  el.value = command;
  el.setSelectionRange(command.length, command.length);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await flush();
  return el;
}

// Every submitted line also sends an input-history-add frame.
const sent = () =>
  vi
    .mocked(socketSend)
    .mock.calls.map(([payload]) => payload as Record<string, unknown>)
    .filter((p) => p.type !== 'input-history-add');
// A buffer is held under its id.
const said = (key = '10') =>
  (useBuffersStore().buffers[key]?.messages ?? []).map(
    (m) => (m as unknown as { text: string }).text,
  );

const IDS: Record<string, number> = { '#chan': 10, '&ops': 11, alice: 12, ':server:7': 13 };

describe('/number and /go', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    vi.mocked(socketSend).mockReturnValue(true);
    const networks = useNetworksStore();
    const buffers = useBuffersStore();
    networks.networks = [{ id: 7, name: 'testnet' }] as never;
    networks.states = { 7: { nick: 'me' } } as never;
    for (const [target, id] of Object.entries(IDS)) {
      buffers.buffers[String(id)] = {
        key: String(id),
        id,
        networkId: 7,
        target,
        members: [],
        messages: [],
      } as never;
    }
    networks.activeKey = '10';
    useRecentBuffersStore().keys = ['10'];
    useBufferNumbersStore().apply([
      { bufferId: IDS['&ops'], number: 1 },
      { bufferId: IDS[':server:7'], number: 4 },
    ]);
  });
  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('numbers the buffer it is typed in', async () => {
    const el = await run('/number 3');
    expect(sent()).toEqual([{ type: 'set-buffer-number', bufferId: 10, number: 3 }]);
    expect(said()).toEqual(['this buffer is now number 3.']);
    expect(el.value).toBe('');
  });

  it('says whose number it took', async () => {
    await run('/number 1');
    expect(sent()).toEqual([{ type: 'set-buffer-number', bufferId: 10, number: 1 }]);
    expect(said()).toEqual(['this buffer is now number 1, taken from testnet/&ops.']);
  });

  it('with no argument takes the number away, when there is one', async () => {
    await run('/number');
    expect(sent()).toEqual([]);
    expect(said()).toEqual([
      'this buffer has no number. /number <n> gives it one, /go <n> jumps to it.',
    ]);
    useBufferNumbersStore().apply([{ bufferId: 10, number: 6 }]);
    await run('/number');
    expect(sent()).toEqual([{ type: 'set-buffer-number', bufferId: 10, number: null }]);
    expect(said().at(-1)).toBe('this buffer is no longer number 6.');
  });

  it('sends nothing for the number the buffer already has, or for a bad one', async () => {
    useBufferNumbersStore().apply([{ bufferId: 10, number: 6 }]);
    await run('/number 6');
    await run('/number six');
    expect(sent()).toEqual([]);
    expect(said()).toEqual([
      'this buffer is already number 6.',
      'usage: /number <n> · /number (no number: take it away) · /number list',
    ]);
  });

  it('says so when the socket is down', async () => {
    vi.mocked(socketSend).mockReturnValue(false);
    await run('/number 3');
    expect(said()).toEqual(['/number: not connected to the server, nothing changed.']);
  });

  it('lists the numbered buffers as the quick switcher names them', async () => {
    await run('/number list');
    expect(said()).toEqual(['numbered buffers (2):', '  1  testnet/&ops', '  4  testnet/[server]']);
  });

  it('/go jumps to the numbered buffer', async () => {
    const activate = vi.spyOn(useBuffersStore(), 'activate').mockReturnValue(true);
    await run('/go 1');
    expect(activate).toHaveBeenCalledWith(7, '&ops');
    expect(said()).toEqual([]);
    expect(sent()).toEqual([]);
  });

  it('/go says when no buffer has the number, and what it takes', async () => {
    const activate = vi.spyOn(useBuffersStore(), 'activate').mockReturnValue(true);
    await run('/go 9');
    await run('/go');
    await run('/go &ops');
    expect(activate).not.toHaveBeenCalled();
    expect(said()).toEqual([
      '/go: no buffer is number 9. /number list',
      'usage: /go <n> (a number given with /number)',
      'usage: /go <n> (a number given with /number)',
    ]);
  });
});
