// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// `/set -buffer`, `/set -network` and `/unset` through the real composer (#1768).

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { api } from '../../api.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useConfigStore } from '../../stores/config.js';
import { useSettingsStore } from '../../stores/settings.js';
import { announced } from '../../test-utils/announceBuffers.js';
import MessageInput from './MessageInput.vue';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
  socketSendWithAck: vi.fn<() => Promise<never> | null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));
vi.mock('../../api.js', () => ({
  api: vi.fn<(path: string, opts?: unknown) => Promise<unknown>>(),
}));

const NET = 1;
const BUF = 9;
let mounted: VueWrapper[] = [];
const flush = () => new Promise((r) => setTimeout(r, 0));

function seed() {
  setActivePinia(createPinia());
  useConfigStore().features = { linkPreviews: true, bouncer: false, dcc: false, markup: false };
  const networks = useNetworksStore();
  networks.networks = [{ id: NET, name: 'testnet' }] as never;
  networks.states = { [NET]: { nick: 'me' } } as never;
  useBuffersStore().ensure(NET, '#mango', BUF);
  networks.activeKey = announced(NET, '#mango').key;
  useSettingsStore().loaded = true;
}

async function composer() {
  const wrapper = mount(MessageInput, { attachTo: document.body });
  mounted.push(wrapper);
  await flush();
  return wrapper.find('textarea').element as HTMLTextAreaElement;
}

async function type(el: HTMLTextAreaElement, value: string) {
  el.value = value;
  el.setSelectionRange(value.length, value.length);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
}

async function run(el: HTMLTextAreaElement, line: string) {
  // The trailing space closes the completion menu, so Enter sends.
  await type(el, line);
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flush();
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await flush();
  await flush();
}

const rows = () =>
  [...document.querySelectorAll('.vertical-popover .row')]
    .map((r) => r.textContent?.replace(/\s+/g, ' ').trim() ?? '')
    .toReversed();
const said = () =>
  (useBuffersStore().findByTarget(NET, '#mango')?.messages ?? []).map((m) => m.text);
const writes = () =>
  vi
    .mocked(api)
    .mock.calls.filter(([path]) => path === '/api/settings/scoped')
    .map(([, opts]) => (opts as { body: unknown }).body);

describe('/set for one buffer or one network', () => {
  beforeEach(() => {
    seed();
    vi.mocked(api).mockReset();
    vi.mocked(api).mockResolvedValue({ scoped: { networks: {}, buffers: {} }, values: {} });
  });
  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('offers only the keys that can be set there, then the key’s values', async () => {
    const el = await composer();
    await type(el, '/set -buffer chat.');
    const offered = rows().map((r) => r.split(/(?=true|false|all|smart|none)/)[0]);
    expect(offered).toContain('chat.send_typing_notifications');
    expect(offered).not.toContain('chat.notice_buffer');
    expect(offered).not.toContain('chat.quit_message');
    await type(el, '/set -network chat.notice');
    expect(rows().some((r) => r.startsWith('chat.notice_buffer'))).toBe(true);
    await type(el, '/set -buffer chat.send_typing_notifications ');
    expect(rows()).toEqual(['on', 'off']);
  });

  it('writes for the buffer the command is typed in', async () => {
    const el = await composer();
    await run(el, '/set -buffer chat.send_typing_notifications off');
    expect(writes()).toEqual([
      { bufferId: BUF, changes: { 'chat.send_typing_notifications': false }, resets: [] },
    ]);
    expect(said()).toContain('set chat.send_typing_notifications = false for this buffer');
  });

  it('writes for the network, and /unset clears', async () => {
    const el = await composer();
    await run(el, '/set -network chat.events none');
    await run(el, '/unset -network chat.events');
    expect(writes()).toEqual([
      { networkId: NET, changes: { 'chat.events': 'none' }, resets: [] },
      { networkId: NET, changes: {}, resets: ['chat.events'] },
    ]);
    expect(said()).toContain('set chat.events = none (Hide all) for the network testnet');
  });

  it('refuses a key with one value everywhere, and a network-only key on a buffer', async () => {
    const el = await composer();
    await run(el, '/set -buffer look.font.size 16');
    await run(el, '/set -buffer chat.notice_buffer server');
    expect(writes()).toEqual([]);
    expect(said()).toEqual([
      '/set: look.font.size has one value everywhere',
      '/set: chat.notice_buffer can be set for a network, not for one buffer',
    ]);
  });

  it('/get says where the value here comes from', async () => {
    const settings = useSettingsStore();
    settings.values = { 'chat.events': 'smart' };
    settings.scoped = { networks: {}, buffers: { [BUF]: { 'chat.events': 'none' } } };
    const el = await composer();
    await run(el, '/get chat.events');
    expect(said().slice(0, 2)).toEqual([
      'chat.events = none (Hide all) (this buffer)',
      '  everywhere else: smart (Smart filter)',
    ]);
  });
});
