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
import { socketSend, socketSendWithAck, type AckResult } from '../../composables/useSocket.js';
import MessageInput from './MessageInput.vue';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
  socketSendWithAck: vi.fn<(payload: Record<string, unknown>) => Promise<unknown> | null>(
    () => null,
  ),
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

// What `/number` asked the server, and what the server will answer next.
// Drafts are sent with an ACK too; they go unanswered here.
const asked = () =>
  vi
    .mocked(socketSendWithAck)
    .mock.calls.map(([payload]) => payload)
    .filter((p) => p.type === 'set-buffer-number');
const answer = (result: AckResult) =>
  vi
    .mocked(socketSendWithAck)
    .mockImplementation((payload) =>
      payload.type === 'set-buffer-number' ? Promise.resolve(result) : null,
    );

const IDS: Record<string, number> = { '#chan': 10, '&ops': 11, alice: 12, ':server:7': 13 };

describe('/number and /go', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    vi.mocked(socketSend).mockReturnValue(true);
    vi.mocked(socketSendWithAck).mockReset();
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

  it('numbers the buffer it is typed in, and says so once the server has', async () => {
    answer({ ok: true, data: { number: 3, had: null, takenFrom: null } });
    const el = await run('/number 3');
    expect(asked()).toEqual([{ type: 'set-buffer-number', bufferId: 10, number: 3 }]);
    expect(said()).toEqual(['this buffer is now number 3.']);
    expect(el.value).toBe('');
  });

  it('says whose number it took, as the server tells it', async () => {
    // The store here still holds &ops as 1; the server says alice had it.
    answer({ ok: true, data: { number: 1, had: 6, takenFrom: IDS.alice } });
    await run('/number 1');
    expect(said()).toEqual(['this buffer is now number 1, taken from testnet/alice.']);
  });

  it('with no argument takes the number away, when the server held one', async () => {
    answer({ ok: true, data: { number: null, had: null } });
    await run('/number');
    answer({ ok: true, data: { number: null, had: 6 } });
    await run('/number');
    // Asked both times: what this store holds may be behind.
    expect(asked()).toEqual([
      { type: 'set-buffer-number', bufferId: 10, number: null },
      { type: 'set-buffer-number', bufferId: 10, number: null },
    ]);
    expect(said()).toEqual([
      'this buffer has no number. /number <n> gives it one, /go <n> jumps to it.',
      'this buffer is no longer number 6.',
    ]);
  });

  it('asks even for the number the store says the buffer has', async () => {
    useBufferNumbersStore().apply([{ bufferId: 10, number: 6 }]);
    answer({ ok: true, data: { number: 6, had: 6, takenFrom: null } });
    await run('/number 6');
    expect(asked()).toHaveLength(1);
    expect(said()).toEqual(['this buffer is already number 6.']);
  });

  it('asks nothing for what is not a number', async () => {
    await run('/number six');
    expect(asked()).toEqual([]);
    expect(said()).toEqual([
      'usage: /number <n> · /number (no number: take it away) · /number list',
    ]);
  });

  it('says so when the server refuses or does not answer', async () => {
    answer({ ok: false, error: 'buffer-closed' });
    await run('/number 3');
    answer({ ok: false, error: 'timeout' });
    await run('/number 3');
    answer({ ok: false, error: 'unknown-buffer' });
    await run('/number 3');
    expect(said()).toEqual([
      '/number: this buffer is closed, so it takes no number.',
      '/number: no answer from the server. /number list shows what it kept.',
      '/number: the server refused (unknown-buffer).',
    ]);
  });

  it('keeps the line when the socket is down', async () => {
    vi.mocked(socketSendWithAck).mockReturnValue(null);
    const el = await run('/number 3');
    expect(said()).toEqual(['/number: not connected to the server, nothing changed.']);
    expect(el.value).toBe('/number 3');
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
