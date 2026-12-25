// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Typed formatting on its way out of the composer (#1610): what
// input.auto_format, /format and /plain put on the wire. The parser has its own
// tests (shared/formatMarkup.test.ts); these are about which sends read it.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useRecentBuffersStore } from '../../stores/recentBuffers.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useConfigStore } from '../../stores/config.js';
import { socketSendWithAck } from '../../composables/useSocket.js';
import MessageInput from './MessageInput.vue';

vi.mock('../../composables/useSocket.js', () => ({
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
    members: [
      { nick: '_bob_', modes: [], away: false },
      { nick: 'alice', modes: [], away: false },
    ],
    messages: [],
  } as never;
  networks.activeKey = '7::#chan';
  useRecentBuffersStore().keys = ['7::#chan'];
  // A server that reads `markup` (#1610); without it the composer rewrites the text itself.
  useConfigStore().features.markup = true;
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

  // The text always goes as typed. What changes is what the server is asked
  // to read in it.
  it('asks for spoilers alone by default', async () => {
    expect(await send('*a* `b` $bc ||d||')).toMatchObject({
      text: '*a* `b` $bc ||d||',
      markup: 'spoiler',
    });
  });

  it('asks for what input.auto_format says', async () => {
    autoFormat('markdown');
    expect(await send('*a* $bb$b')).toMatchObject({ text: '*a* $bb$b', markup: 'markdown' });
  });

  it('asks for it on a /me too', async () => {
    autoFormat('all');
    expect(await send('/me *waves*')).toMatchObject({
      type: 'action',
      text: '*waves*',
      markup: 'all',
    });
  });

  it.each(['/format', '/f'])('%s asks for everything, whatever the setting', async (verb) => {
    expect(await send(`${verb} *a* $bb$b`)).toMatchObject({
      type: 'send',
      target: '#chan',
      text: '*a* $bb$b',
      markup: 'all',
    });
  });

  it('/plain asks for spoilers alone, whatever the setting', async () => {
    autoFormat('all');
    expect(await send('/plain *a* $bb$b')).toMatchObject({ text: '*a* $bb$b', markup: 'spoiler' });
  });

  // An older server ignores `markup` and would send `||secret||` in the clear.
  it('rewrites the text itself for a server that does not read markup', async () => {
    useConfigStore().features.markup = false;
    autoFormat('markdown');
    const frame = await send('*a* ||secret||');
    expect(frame?.text).toBe('\x1Da\x1D \x0314,14secret\x03');
    expect(frame).not.toHaveProperty('markup');
  });

  // The split gate measures what the server will send, not what was typed:
  // sixty `**a**` are 359 bytes typed, over one line's 350, and 239 once the
  // asterisks are codes.
  it('measures a line as it will go out', async () => {
    autoFormat('markdown');
    const line = Array.from({ length: 60 }, () => '**a**').join(' ');
    expect(await send(line)).toMatchObject({ text: line });
  });
});
