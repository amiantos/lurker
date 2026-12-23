// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The dispatcher's edges, through the real composer (#533): it reads its verbs
// from the command table now, so a word the table doesn't know still has to go
// to the server as typed, and a known one in any case still has to run.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useRelayBotsStore } from '../stores/relayBots.js';
import { socketSend } from '../composables/useSocket.js';
import MessageInput from './MessageInput.vue';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
  socketSendWithAck: vi.fn<() => Promise<never> | null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

let mounted: VueWrapper[] = [];

function seed() {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 7, name: 'testnet' }] as never;
  networks.states = { 7: { nick: 'me' } } as never;
  buffers.buffers['7::#chan'] = {
    networkId: 7,
    target: '#chan',
    members: [],
    messages: [],
  } as never;
  networks.activeKey = '7::#chan';
  useRecentBuffersStore().keys = ['7::#chan'];
}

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
  return el.value;
}

const messages = () => useBuffersStore().buffers['7::#chan'].messages.map((m) => m.text);

const sent = () =>
  vi
    .mocked(socketSend)
    .mock.calls.map(([payload]) => payload as Record<string, unknown>)
    .filter((p) => p.type === 'raw');

describe('command dispatch', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    seed();
  });
  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('sends a verb Lurker has no command for as a raw line', async () => {
    await run('/frobnicate one two');
    expect(sent()).toEqual([
      { type: 'raw', networkId: 7, issuingTarget: '#chan', line: 'frobnicate one two' },
    ]);
  });

  it('runs a known verb however it is capitalised, aliases too', async () => {
    await run('/QUOTE PING x');
    expect(sent()).toEqual([{ type: 'raw', networkId: 7, issuingTarget: '#chan', line: 'PING x' }]);
  });

  describe('/relay', () => {
    const mark = { type: 'set-relay-bot', networkId: 7, nick: 'bridge', marked: true };

    it('sends the source and pattern without resetting the threshold on add', async () => {
      await run('/relay add bridge -source WEB <{nick}> {message}');
      expect(socketSend).toHaveBeenCalledWith({
        ...mark,
        source: 'WEB',
        pattern: '<{nick}> {message}',
      });
    });

    it.each([
      ['', 320, '320 bytes'],
      [' 240', 240, '240 bytes'],
      [' off', 0, 'off'],
    ] as const)(
      'changes only the threshold for /relay continue bridge%s',
      async (arg, bytes, label) => {
        useRelayBotsStore().applyUpdate(7, 'bridge', true, '<{nick}> {message}', 'WEB', 200);
        await run(`/relay continue bridge${arg}`);
        expect(socketSend).toHaveBeenCalledWith({ ...mark, continuationBytes: bytes });
        expect(messages().at(-1)).toBe(`bridge continuations: ${label}.`);
      },
    );

    it('requires a mark on the current network before enabling continuations', async () => {
      useRelayBotsStore().applyUpdate(8, 'bridge', true, '');
      await run('/relay continue bridge');
      expect(socketSend).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'set-relay-bot' }),
      );
      expect(messages().at(-1)).toBe('/relay: mark bridge with /relay add first.');
    });

    it.each(['/relay continue bridge', '/relay add bridge'])(
      'keeps %s in the composer if the socket is closed',
      async (command) => {
        useRelayBotsStore().applyUpdate(7, 'bridge', true, '');
        vi.mocked(socketSend).mockReturnValueOnce(false);
        expect(await run(command)).toBe(command);
        expect(messages().at(-1)).toBe('/relay: not connected to the server, nothing changed.');
      },
    );

    it('lists the threshold alongside the source and pattern only when enabled', async () => {
      const relays = useRelayBotsStore();
      relays.applyUpdate(7, 'bridge', true, '<{nick}> {message}', 'WEB', 240);
      relays.applyUpdate(7, 'other', true, '');
      await run('/relay list');
      expect(messages().slice(-2)).toEqual([
        '  bridge  — source: WEB  ·  <{nick}> {message}  ·  continue: 240 bytes',
        '  other',
      ]);
    });
  });
});
