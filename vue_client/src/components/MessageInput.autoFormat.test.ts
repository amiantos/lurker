// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Typed formatting on its way out of the composer (#1610): what
// input.auto_format, /format and /plain put on the wire. The parser has its own
// tests (utils/formatMarkup.test.ts); these are about which sends read it.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useSettingsStore } from '../stores/settings.js';
import { socketSendWithAck } from '../composables/useSocket.js';
import MessageInput from './MessageInput.vue';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
  socketSendWithAck: vi.fn<() => Promise<never> | null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

const B = '\x02';
const I = '\x1D';

let mounted: VueWrapper[] = [];

function seed() {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 7, name: 'testnet' }] as never;
  networks.states = { 7: { nick: 'me' } } as never;
  buffers.buffers['7::#chan'] = {
    networkId: 7,
    target: '#chan',
    members: [
      { nick: '_bob_', modes: [], away: false },
      { nick: 'alice', modes: [], away: false },
    ],
    messages: [],
  } as never;
  networks.activeKey = '7::#chan';
  useRecentBuffersStore().keys = ['7::#chan'];
}

const flush = () => new Promise((r) => setTimeout(r, 0));

// Type `line` and press Enter; what went out for the server to send.
async function send(line: string): Promise<Record<string, unknown> | undefined> {
  const wrapper = mount(MessageInput, { attachTo: document.body });
  mounted.push(wrapper);
  await flush();
  const el = wrapper.find('textarea').element as HTMLTextAreaElement;
  el.value = line;
  el.setSelectionRange(line.length, line.length);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await flush();
  return vi
    .mocked(socketSendWithAck)
    .mock.calls.map((c) => (c as unknown[])[0] as Record<string, unknown>)
    .find((f) => f.type === 'send' || f.type === 'action');
}

function autoFormat(value: string) {
  useSettingsStore().values['input.auto_format'] = value;
}

describe('typed formatting in the composer', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSendWithAck).mockClear();
    seed();
  });
  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('is off by default: a message goes out as typed, spoilers aside', async () => {
    expect((await send('*a* `b` $bc ||d||'))?.text).toBe('*a* `b` $bc \x0314,14d\x03');
  });

  it('/format reads markdown and tokens for one message', async () => {
    expect(await send('/format *a* $bb$b')).toMatchObject({
      type: 'send',
      target: '#chan',
      text: `${I}a${I} ${B}b${B}`,
    });
  });

  it('/f is /format', async () => {
    expect((await send('/f **a**'))?.text).toBe(`${B}a${B}`);
  });

  it('markdown reads markdown and leaves tokens', async () => {
    autoFormat('markdown');
    expect((await send('*a* $bb$b'))?.text).toBe(`${I}a${I} $bb$b`);
  });

  it('all reads both', async () => {
    autoFormat('all');
    expect((await send('*a* $bb$b'))?.text).toBe(`${I}a${I} ${B}b${B}`);
  });

  it('reads a /me too', async () => {
    autoFormat('markdown');
    expect(await send('/me *waves*')).toMatchObject({ type: 'action', text: `${I}waves${I}` });
  });

  it('/plain sends one as typed', async () => {
    autoFormat('all');
    expect((await send('/plain *a* $bb$b'))?.text).toBe('*a* $bb$b');
  });

  // The nick is addressed, not italicised.
  it('leaves a nick in the channel alone', async () => {
    autoFormat('markdown');
    expect((await send('_bob_: *hi*'))?.text).toBe(`_bob_: ${I}hi${I}`);
  });

  it('keeps the backslash in /shrug', async () => {
    autoFormat('all');
    expect((await send('/shrug *who knows*'))?.text).toBe(`${I}who knows${I} ¯\\_(ツ)_/¯`);
  });
});
