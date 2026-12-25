// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Slash-command completion through the real composer (#533): which menu a
// command line opens, what a pick inserts, and what Enter means while one is
// up. The grammar itself is covered in lib/commands/completion.test.ts.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { SYSTEM_KEY } from '../../lib/virtualBuffers.js';
import { useRecentBuffersStore } from '../../stores/recentBuffers.js';
import { socketSend } from '../../composables/useSocket.js';
import MessageInput from './MessageInput.vue';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
  socketSendWithAck: vi.fn<() => Promise<never> | null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

const CHANNELS = ['#apple', '#mango', '&local'];
const MEMBERS = ['alice', 'alexis', 'bob', 'me'];

function seed() {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = { 1: { nick: 'me' } } as never;
  for (const target of CHANNELS) {
    buffers.buffers[`1::${target}`] = {
      networkId: 1,
      target,
      members: MEMBERS.map((nick) => ({ nick, modes: [], away: false })),
      messages: [],
    } as never;
  }
  networks.activeKey = '1::#mango';
  useRecentBuffersStore().keys = ['1::#mango'];
  return networks;
}

let mounted: VueWrapper[] = [];
const flush = () => new Promise((r) => setTimeout(r, 0));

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

async function key(el: HTMLTextAreaElement, name: string) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
  await flush();
  await flush();
}

// The rows of whichever popover is open, nearest the input first (the list
// renders bottom-up).
const rows = () =>
  [...document.querySelectorAll('.vertical-popover .row')]
    .map((r) => r.textContent?.replace(/\s+/g, ' ').trim() ?? '')
    .toReversed();
// What went to the server, less the composer's own housekeeping.
const HOUSEKEEPING = new Set(['input-history-add', 'draft-clear', 'draft-set', 'typing']);
const sent = () =>
  vi
    .mocked(socketSend)
    .mock.calls.map(([payload]) => payload as Record<string, unknown>)
    .filter((p) => !HOUSEKEEPING.has(String(p.type)));

describe('slash-command completion', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    seed();
  });
  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('lists commands as the verb is typed, usage and summary on each row', async () => {
    const el = await composer();
    await type(el, '/jo');
    expect(rows()).toEqual(['/join <#chan> [key]join a channel']);
    await type(el, '/');
    expect(rows().slice(0, 3)).toEqual([
      '/join <#chan> [key]join a channel',
      '/msg <nick> [text]open a DM and send',
      '/me <text>emote in the current buffer',
    ]);
  });

  it('Tab completes the verb and the next argument opens straight away', async () => {
    const el = await composer();
    await type(el, '/jo');
    await key(el, 'Tab');
    expect(el.value).toBe('/join ');
    // The channel picker, current channel first.
    expect(rows()).toEqual(['#mango', '&local', '#apple']);
  });

  it('a channel argument needs no sigil, and reaches every kind of channel', async () => {
    const el = await composer();
    await type(el, '/join ap');
    expect(rows()).toEqual(['#apple']);
    await type(el, '/part &lo');
    expect(rows()).toEqual(['&local']);
    await key(el, 'Tab');
    expect(el.value).toBe('/part &local ');
  });

  it('a nick argument opens the nick picker without an @', async () => {
    const el = await composer();
    await type(el, '/msg al');
    expect(rows()).toEqual(['alexis', 'alice']);
    await key(el, 'Tab');
    expect(el.value).toBe('/msg alexis ');
    expect(sent()).toEqual([]);
  });

  it('Enter sends a nick or channel argument as typed: the lists are not everyone', async () => {
    const el = await composer();
    await type(el, '/join #app');
    expect(rows()).toEqual(['#apple']);
    await key(el, 'Enter');
    expect(sent()).toEqual([expect.objectContaining({ type: 'join', channel: '#app' })]);

    vi.mocked(socketSend).mockClear();
    await type(el, '/kick al');
    expect(rows()).toEqual(['alexis', 'alice']);
    await key(el, 'Enter');
    expect(sent()).toEqual([
      { type: 'raw', networkId: 1, issuingTarget: '#mango', line: 'KICK #mango al' },
    ]);
  });

  it('Enter takes the row the arrows chose, whatever was typed', async () => {
    const el = await composer();
    await type(el, '/part ');
    expect(rows()).toEqual(['#mango', '&local', '#apple']);
    await key(el, 'ArrowUp');
    await key(el, 'Enter');
    expect(el.value).toBe('/part &local ');
    expect(sent()).toEqual([]);

    await type(el, '/who');
    expect(rows()[0]).toBe('/who [mask]find users');
    await key(el, 'ArrowUp');
    await key(el, 'Enter');
    expect(el.value).not.toBe('');
    expect(el.value).not.toBe('/who ');
    expect(sent()).toEqual([]);
  });

  it('a second Tab cycles the nick just completed instead of adding another', async () => {
    const el = await composer();
    await type(el, '/op al');
    await key(el, 'Tab');
    expect(el.value).toBe('/op alexis ');
    expect(rows()).toEqual([]);
    await key(el, 'Tab');
    expect(el.value).toBe('/op alice ');
  });

  it('a completed nick is one nick on the wire', async () => {
    const el = await composer();
    await type(el, '/op al');
    await key(el, 'Tab');
    expect(el.value).toBe('/op alexis ');
    await key(el, 'Enter');
    expect(sent()).toEqual([
      { type: 'raw', networkId: 1, issuingTarget: '#mango', line: 'MODE #mango +o alexis' },
    ]);
  });

  it('a channel typed where a nick or a channel goes opens the channel picker', async () => {
    const el = await composer();
    await type(el, '/notice #ma');
    expect(rows()).toEqual(['#mango']);
    await type(el, '/notice al');
    expect(rows()).toEqual(['alexis', 'alice']);
  });

  it('a pick is dropped when the caret has left the token it answered', async () => {
    const el = await composer();
    await type(el, '/dcc ch');
    expect(rows().length).toBeGreaterThan(0);
    el.setSelectionRange(0, 0);
    await key(el, 'Tab');
    expect(el.value).toBe('/dcc ch');
  });

  it('a word where a channel is optional is text, not a channel', async () => {
    const el = await composer();
    await type(el, '/topic Mango');
    expect(rows()).toEqual([]);
    await type(el, '/topic #ma');
    expect(rows()).toEqual(['#mango']);
  });

  it('offers subcommands, each with its own form', async () => {
    const el = await composer();
    await type(el, '/dcc c');
    expect(rows()).toEqual([
      '/dcc cancel <id>stop a transfer',
      '/dcc clear [id]take finished transfers off the list; your files stay',
      '/dcc chat [-passive] [-secure] <nick>open a direct peer-to-peer chat, in a =nick buffer',
      '/dcc close chat <nick>end a direct chat, or decline one',
    ]);
    await type(el, '/dcc ch');
    await key(el, 'Tab');
    expect(el.value).toBe('/dcc chat ');
    expect(rows()).toContain('alice');
  });

  it('offers setting keys with their current value, then the values a key takes', async () => {
    const el = await composer();
    await type(el, '/set input.suggestion');
    expect(rows()).toEqual(['input.suggestion_strip_on_desktopfalse']);
    await key(el, 'Tab');
    expect(el.value).toBe('/set input.suggestion_strip_on_desktop ');
    expect(rows()).toEqual(['on', 'off']);
  });

  // The Appearance pane draws these two by hand, so no registry pane lists
  // them; /set reaches them all the same.
  it('offers the message layout and the avatars switch to /set', async () => {
    const el = await composer();
    await type(el, '/set look.message.lay');
    expect(rows()).toEqual(['look.message.layouttraditional (Traditional)']);
    await key(el, 'Tab');
    expect(rows()).toEqual(['traditionalTraditional', 'modernModern']);
    await type(el, '/set look.message.avatars');
    expect(rows()).toEqual(['look.message.avatarsfalse']);
  });

  it('Enter sends a command that is already whole', async () => {
    const el = await composer();
    await type(el, '/away');
    expect(rows()).toContain('/away [-all] [-one] [msg]set away (no msg clears)');
    await key(el, 'Enter');
    expect(sent()).toEqual([{ type: 'away', message: '', networkId: 1 }]);
    expect(el.value).toBe('');
  });

  it('Enter completes a command that is not', async () => {
    const el = await composer();
    await type(el, '/aw');
    await key(el, 'Enter');
    expect(el.value).toBe('/away ');
    expect(sent()).toEqual([]);
  });

  it('Enter sends when the argument is a whole nick, or not started', async () => {
    const el = await composer();
    await type(el, '/kick bob');
    expect(rows()).toEqual(['bob']);
    await key(el, 'Enter');
    expect(sent()).toEqual([
      { type: 'raw', networkId: 1, issuingTarget: '#mango', line: 'KICK #mango bob' },
    ]);

    vi.mocked(socketSend).mockClear();
    await type(el, '/part ');
    expect(rows()).toEqual(['#mango', '&local', '#apple']);
    await key(el, 'Enter');
    expect(sent()).toEqual([{ type: 'part', networkId: 1, channel: '#mango', reason: '' }]);
  });

  it('Tab still completes in place once the picker is dismissed', async () => {
    const el = await composer();
    await type(el, '/dcc c');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush();
    expect(rows()).toEqual([]);
    await key(el, 'Tab');
    expect(el.value).toBe('/dcc cancel ');
    // The pick looked again and found nothing to offer for an id, so the next
    // Tab is still the same walk.
    await key(el, 'Tab');
    expect(el.value).toBe('/dcc clear ');
  });

  it('leaves free text to the ordinary pickers', async () => {
    const el = await composer();
    await type(el, '/me waves at @al');
    expect(rows()).toEqual(['alexis', 'alice']);
    await type(el, '/me hello');
    expect(rows()).toEqual([]);
  });

  it('completes commands in a server buffer, where nothing else completes', async () => {
    const networks = useNetworksStore();
    useBuffersStore().buffers['1:::server:1'] = {
      networkId: 1,
      target: ':server:1',
      members: [],
      messages: [],
    } as never;
    networks.activeKey = '1:::server:1';
    const el = await composer();
    await type(el, '/jo');
    await key(el, 'Tab');
    expect(el.value).toBe('/join ');
    expect(rows()).toEqual(['#mango', '&local', '#apple']);
  });

  it('closes the channel picker in a server buffer once the caret moves past it', async () => {
    const networks = useNetworksStore();
    useBuffersStore().buffers['1:::server:1'] = {
      networkId: 1,
      target: ':server:1',
      members: [],
      messages: [],
    } as never;
    networks.activeKey = '1:::server:1';
    const el = await composer();
    await type(el, '/join #ma');
    expect(rows()).toEqual(['#mango']);
    await type(el, '/join #ma key');
    expect(rows()).toEqual([]);
    await key(el, 'Enter');
    expect(sent()).toEqual([expect.objectContaining({ type: 'join', channel: '#ma' })]);
  });

  it('lists only what runs without a network in the system buffer', async () => {
    useNetworksStore().activeKey = SYSTEM_KEY;
    const el = await composer();
    await type(el, '/');
    const listed = rows().join('\n');
    expect(listed).toContain('/network [list]');
    expect(listed).not.toContain('/join');
    await type(el, '/netw');
    await key(el, 'Tab');
    expect(el.value).toBe('/network ');
    expect(rows()[0]).toBe('/network listyour networks');
  });

  it('Tab completes in place in the system buffer once the picker is dismissed', async () => {
    useNetworksStore().activeKey = SYSTEM_KEY;
    const el = await composer();
    await type(el, '/netw');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush();
    expect(rows()).toEqual([]);
    await key(el, 'Tab');
    expect(el.value).toBe('/network ');
  });

  it('quotes a network name that holds a space', async () => {
    const networks = useNetworksStore();
    networks.networks = [
      { id: 1, name: 'testnet' },
      { id: 2, name: 'Libera Chat' },
    ] as never;
    networks.activeKey = SYSTEM_KEY;
    const el = await composer();
    await type(el, '/network connect li');
    expect(rows()).toEqual(['"Libera Chat"']);
    await key(el, 'Tab');
    expect(el.value).toBe('/network connect "Libera Chat" ');
    await type(el, '/network modify "Libera Chat" -ho');
    expect(rows()).toEqual(['-host <addr>']);
  });
});

// The usage line (#1369): what the popover's footer says, and the word it marks.
const usageLine = () =>
  document.querySelector('.vertical-popover .usage-line .usage')?.textContent ?? null;
const usageMarked = () =>
  [...document.querySelectorAll('.vertical-popover .usage-line .active')].map((n) => n.textContent);
const escape = async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flush();
};

describe('the usage line under a command (#1369)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    seed();
  });
  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('is not there while the verb is typed', async () => {
    const el = await composer();
    await type(el, '/kic');
    expect(rows().length).toBeGreaterThan(0);
    expect(usageLine()).toBeNull();
  });

  it('sits under the suggestions, and stays when there are none', async () => {
    const el = await composer();
    await type(el, '/kick al');
    expect(rows()).toEqual(['alexis', 'alice']);
    expect(usageLine()).toBe('/kick <nick> [reason]');
    expect(usageMarked()).toEqual(['<nick>']);

    await type(el, '/kick alice being rude');
    expect(rows()).toEqual([]);
    expect(usageLine()).toBe('/kick <nick> [reason]');
    expect(usageMarked()).toEqual(['[reason]']);
    expect(document.querySelectorAll('.vertical-popover')).toHaveLength(1);
  });

  it('shows for a nick nobody here has', async () => {
    const el = await composer();
    await type(el, '/msg zz');
    expect(rows()).toEqual([]);
    expect(usageMarked()).toEqual(['<nick>']);
    expect(document.querySelectorAll('.vertical-popover')).toHaveLength(1);
  });

  it('rides the ordinary pickers inside free text', async () => {
    const el = await composer();
    await type(el, '/me waves at @al');
    expect(rows()).toEqual(['alexis', 'alice']);
    expect(usageLine()).toBe('/me <text>');
    expect(document.querySelectorAll('.vertical-popover')).toHaveLength(1);
  });

  it('follows a pick to the next argument', async () => {
    const el = await composer();
    await type(el, '/kick bo');
    await key(el, 'Tab');
    expect(el.value).toBe('/kick bob ');
    expect(usageMarked()).toEqual(['[reason]']);
  });

  it('takes no keys: Enter sends with only the line showing', async () => {
    const el = await composer();
    await type(el, '/kick alice being rude');
    expect(usageMarked()).toEqual(['[reason]']);
    await key(el, 'Enter');
    expect(sent()).toHaveLength(1);
    expect(el.value).toBe('');
    expect(usageLine()).toBeNull();
  });

  it('Escape puts it away for the rest of that command, and the lists come back', async () => {
    const el = await composer();
    await type(el, '/kick al');
    await escape();
    expect(document.querySelector('.vertical-popover')).toBeNull();
    await type(el, '/kick ali');
    expect(rows()).toEqual(['alice']);
    expect(usageLine()).toBeNull();
    await type(el, '/kick alice go away');
    expect(document.querySelector('.vertical-popover')).toBeNull();

    await type(el, '/msg alice hi');
    expect(usageLine()).toBe('/msg <nick> [text]');
  });

  it('stays while an emoji shortcode is typed inside the text', async () => {
    const el = await composer();
    await type(el, '/me waves :smi');
    expect(usageLine()).toBe('/me <text>');
    expect(document.querySelectorAll('.vertical-popover')).toHaveLength(1);
  });

  it('follows the caret when it moves with nothing typed', async () => {
    const el = await composer();
    await type(el, '/kick bob spamming');
    expect(usageMarked()).toEqual(['[reason]']);
    el.setSelectionRange(8, 8);
    el.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
    await flush();
    expect(usageMarked()).toEqual(['<nick>']);
    el.setSelectionRange(3, 3);
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush();
    expect(usageLine()).toBeNull();
  });

  it('a dismissal does not outlive the command it was made on', async () => {
    const el = await composer();
    await type(el, '/kick alice ');
    await escape();
    await type(el, '/kick alice bye');
    expect(usageLine()).toBeNull();
    await key(el, 'Enter');
    expect(el.value).toBe('');
    await type(el, '/kick bob ');
    expect(usageLine()).toBe('/kick <nick> [reason]');
  });

  it('is not shown in the system buffer for a command that cannot run there', async () => {
    useNetworksStore().activeKey = SYSTEM_KEY;
    const el = await composer();
    await type(el, '/kick bob ');
    expect(usageLine()).toBeNull();
  });

  it('shows in the system buffer', async () => {
    useNetworksStore().activeKey = SYSTEM_KEY;
    const el = await composer();
    await type(el, '/network connect ');
    expect(rows()).toEqual(['testnet']);
    expect(usageLine()).toBe('/network connect <name>');
    expect(usageMarked()).toEqual(['<name>']);
  });
});
