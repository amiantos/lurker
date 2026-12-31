// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The composer and the lines held for a socket that is down.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useToastsStore } from '../../stores/toasts.js';
import { flushOutbox, socketSendWithAck } from '../../composables/useSocket.js';
import { OUTBOX_FLUSHED, type HeldLine } from '../../lib/outbox.js';
import MessageInput from './MessageInput.vue';

type Ack = { ok: boolean; error?: string; data?: unknown };

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
  socketSendWithAck: vi.fn<(payload: Record<string, unknown>) => Promise<Ack> | null>(() => null),
  flushOutbox: vi.fn<(networkId: number) => HeldLine[]>(() => []),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

function seed() {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = { 1: { nick: 'me' } } as never;
  for (const target of ['#mango', '#apple']) {
    buffers.buffers[`1::${target}`] = {
      key: `1::${target}`,
      networkId: 1,
      target,
      members: [],
      messages: [],
    } as never;
  }
  networks.activeKey = '1::#mango';
}

let mounted: VueWrapper[] = [];
const flush = () => new Promise((r) => setTimeout(r, 0));

async function composer() {
  const wrapper = mount(MessageInput, { attachTo: document.body });
  mounted.push(wrapper);
  await flush();
  return wrapper.find('textarea').element as HTMLTextAreaElement;
}

async function submit(el: HTMLTextAreaElement, value: string) {
  el.value = value;
  el.setSelectionRange(value.length, value.length);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await flush();
  await flush();
}

const held = (target: string, text: string, mayHaveGone = false): HeldLine => ({
  id: text,
  networkId: 1,
  target,
  kind: 'message',
  text,
  at: new Date().toISOString(),
  mayHaveGone,
});

const rowsOf = (target: string) =>
  useBuffersStore().buffers[`1::${target}`]!.messages.map((m) => `${m.type}: ${m.text}`);

describe('the composer and the outbox', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSendWithAck).mockReset().mockReturnValue(null);
    vi.mocked(flushOutbox).mockReset().mockReturnValue([]);
    seed();
  });
  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('/flushq with the socket down drops the held lines, marks each in its buffer and gives the count', async () => {
    vi.mocked(flushOutbox).mockReturnValue([held('#mango', 'one'), held('#apple', 'two')]);
    const el = await composer();
    await submit(el, '/flushq');
    expect(flushOutbox).toHaveBeenCalledWith(1);
    expect(rowsOf('#apple')).toEqual(['error: not sent (send queue cleared): two']);
    expect(rowsOf('#mango')).toEqual([
      'error: not sent (send queue cleared): one',
      'motd: dropped 2 waiting messages',
    ]);
    expect(useToastsStore().items).toEqual([]);
  });

  it('/flushq does not say a line was not sent when the server may have taken it', async () => {
    vi.mocked(flushOutbox).mockReturnValue([held('#mango', 'one', true)]);
    const el = await composer();
    await submit(el, '/flushq');
    expect(rowsOf('#mango')[0]).toBe(
      'error: not sent again, it may already have gone (send queue cleared): one',
    );
  });

  it('/flushq with the socket up adds the held lines to the server’s count', async () => {
    vi.mocked(flushOutbox).mockReturnValue([held('#mango', 'one')]);
    vi.mocked(socketSendWithAck).mockReturnValue(
      Promise.resolve({ ok: true, data: { ok: true, dropped: 2 } }),
    );
    const el = await composer();
    await submit(el, '/flushq');
    expect(rowsOf('#mango').at(-1)).toBe('motd: dropped 3 waiting messages');
  });

  // Each dropped line is already marked right there.
  it('/flushq gives no count when every dropped line is in the buffer it was run from', async () => {
    vi.mocked(flushOutbox).mockReturnValue([held('#mango', 'one'), held('#MANGO', 'two')]);
    const el = await composer();
    await submit(el, '/flushq');
    expect(rowsOf('#mango')).toEqual([
      'error: not sent (send queue cleared): one',
      'error: not sent (send queue cleared): two',
    ]);
  });

  it('nor when the ones the server held were all in it too', async () => {
    useNetworksStore().applySendPending({
      networkId: 1,
      pending: { id: 'p', target: '#mango', kind: 'privmsg', text: 'paced' },
    });
    vi.mocked(flushOutbox).mockReturnValue([held('#mango', 'one')]);
    vi.mocked(socketSendWithAck).mockReturnValue(
      Promise.resolve({ ok: true, data: { ok: true, dropped: 1 } }),
    );
    const el = await composer();
    await submit(el, '/flushq');
    expect(rowsOf('#mango')).toEqual(['error: not sent (send queue cleared): one']);
  });

  it('/flushq gives the count when the server held one in another buffer', async () => {
    useNetworksStore().applySendPending({
      networkId: 1,
      pending: { id: 'p', target: '#apple', kind: 'privmsg', text: 'paced' },
    });
    vi.mocked(socketSendWithAck).mockReturnValue(
      Promise.resolve({ ok: true, data: { ok: true, dropped: 1 } }),
    );
    const el = await composer();
    await submit(el, '/flushq');
    expect(rowsOf('#mango')).toEqual(['motd: dropped 1 waiting message']);
  });

  it('/flushq marks a line for a nick with no buffer where the command was run', async () => {
    vi.mocked(flushOutbox).mockReturnValue([held('newnick', 'hello')]);
    const el = await composer();
    await submit(el, '/flushq');
    expect(rowsOf('#mango')).toEqual(['error: not sent (send queue cleared): newnick: hello']);
  });

  it('/flushq with nothing waiting still says so', async () => {
    vi.mocked(socketSendWithAck).mockReturnValue(
      Promise.resolve({ ok: true, data: { ok: true, dropped: 0 } }),
    );
    const el = await composer();
    await submit(el, '/flushq');
    expect(rowsOf('#mango')).toEqual(['motd: nothing of yours is waiting to be sent']);
  });

  it('/flushq with the socket down and nothing held still says it is disconnected', async () => {
    const el = await composer();
    await submit(el, '/flushq');
    expect(useToastsStore().items).toHaveLength(1);
    expect(rowsOf('#mango')).toEqual([]);
  });

  it('a line dropped by /flushq is not reported as a failure, and is not handed back', async () => {
    vi.mocked(socketSendWithAck).mockReturnValue(
      Promise.resolve({ ok: false, error: OUTBOX_FLUSHED, quiet: true }),
    );
    const el = await composer();
    await submit(el, 'never mind');
    expect(useToastsStore().items).toEqual([]);
    expect(el.value).toBe('');
  });

  it('a line that failed and stays in its buffer is not reported or handed back either', async () => {
    vi.mocked(socketSendWithAck).mockReturnValue(
      Promise.resolve({ ok: false, error: 'not-connected', quiet: true }),
    );
    const el = await composer();
    await submit(el, 'kept in its row');
    expect(useToastsStore().items).toEqual([]);
    expect(el.value).toBe('');
  });

  it('a line that failed with no row to show it is reported and handed back', async () => {
    vi.mocked(socketSendWithAck).mockReturnValue(
      Promise.resolve({ ok: false, error: 'not-connected' }),
    );
    const el = await composer();
    await submit(el, 'nowhere to show');
    expect(useToastsStore().items).toHaveLength(1);
    expect(el.value).toBe('nowhere to show');
  });

  it('nor is one sent by a command', async () => {
    vi.mocked(socketSendWithAck).mockReturnValue(
      Promise.resolve({ ok: false, error: OUTBOX_FLUSHED, quiet: true }),
    );
    const el = await composer();
    await submit(el, '/me waves');
    expect(socketSendWithAck).toHaveBeenCalled();
    expect(useToastsStore().items).toEqual([]);
    expect(el.value).toBe('');
  });

  describe('a network that is down', () => {
    beforeEach(() => {
      useNetworksStore().states = { 1: { nick: 'me', state: 'disconnected' } } as never;
    });

    it('takes no line: nothing is sent or held, and the text stays in the input', async () => {
      const el = await composer();
      await submit(el, 'hello');
      expect(socketSendWithAck).not.toHaveBeenCalled();
      expect(useToastsStore().items.map((toast) => toast.title)).toEqual([
        'Network offline — message not sent',
      ]);
      expect(el.value).toBe('hello');
    });

    it('takes no line from a command either', async () => {
      const el = await composer();
      await submit(el, '/me waves');
      expect(socketSendWithAck).not.toHaveBeenCalled();
      expect(el.value).toBe('/me waves');
    });

    it('still takes a line for a DCC chat, which outlives it', async () => {
      const networks = useNetworksStore();
      useBuffersStore().buffers['1::=bob'] = {
        key: '1::=bob',
        networkId: 1,
        target: '=bob',
        members: [],
        messages: [],
      } as never;
      networks.activeKey = '1::=bob';
      vi.mocked(socketSendWithAck).mockReturnValue(Promise.resolve({ ok: true }));
      const el = await composer();
      await submit(el, 'over dcc');
      expect(socketSendWithAck).toHaveBeenCalled();
    });

    it('still runs a command that is not a chat line', async () => {
      vi.mocked(flushOutbox).mockReturnValue([held('#mango', 'one')]);
      const el = await composer();
      await submit(el, '/flushq');
      expect(flushOutbox).toHaveBeenCalledWith(1);
    });
  });

  it('a line that failed for another reason still is', async () => {
    vi.mocked(socketSendWithAck).mockReturnValue(
      Promise.resolve({ ok: false, error: 'not-connected' }),
    );
    const el = await composer();
    await submit(el, 'hello');
    expect(useToastsStore().items).toHaveLength(1);
    expect(el.value).toBe('hello');
  });
});
