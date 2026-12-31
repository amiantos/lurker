// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Command aliases (#276) through the real composer.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useConfigStore } from '../../stores/config.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useRecentBuffersStore } from '../../stores/recentBuffers.js';
import { useAliasesStore } from '../../stores/aliases.js';
import { socketSend, socketSendWithAck } from '../../composables/useSocket.js';
import { useToastsStore } from '../../stores/toasts.js';
import { api } from '../../api.js';
import { MAX_ALIAS_DEPTH, type Alias } from '../../../../shared/aliases.js';
import { stopAliasWait } from '../../lib/commands/aliasWait.js';
import MessageInput from './MessageInput.vue';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
  socketSendWithAck: vi.fn<(payload: Record<string, unknown>) => Promise<{ ok: boolean }> | null>(
    () => null,
  ),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

vi.mock('../../api.js', () => ({
  api: vi.fn<(path: string, opts?: { method?: string; body?: { body?: string } }) => unknown>(),
}));

let mounted: VueWrapper[] = [];

function seed(aliases: Alias[]) {
  // A server that reads `markup` (#1610); without it the composer rewrites the text itself.
  useConfigStore().features.markup = true;
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  networks.networks = [{ id: 7, name: 'testnet' }] as never;
  networks.states = { 7: { nick: 'me' } } as never;
  buffers.buffers['7::#chan'] = {
    key: '7::#chan',
    networkId: 7,
    target: '#chan',
    members: [],
    messages: [],
  } as never;
  networks.activeKey = '7::#chan';
  useRecentBuffersStore().keys = ['7::#chan'];
  useAliasesStore().aliases = aliases;
}

// Under fake timers (the /wait tests) a real zero-delay timer would never fire.
const flush = (): Promise<unknown> =>
  vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(0) : new Promise((r) => setTimeout(r, 0));

function serve(held: Alias[]) {
  let list = held;
  vi.mocked(api).mockImplementation(async (path, opts) => {
    const name = decodeURIComponent(path.split('/')[3] ?? '');
    if (opts?.method === 'DELETE') list = list.filter((a) => a.name !== name);
    if (opts?.method === 'PUT') {
      const created = !list.some((a) => a.name === name);
      const alias = { name, body: (opts.body as { body?: string } | undefined)?.body ?? '' };
      list = [...list.filter((a) => a.name !== name), alias];
      return { alias, created };
    }
    return opts?.method ? { ok: true } : { aliases: list };
  });
}
const writes = () => vi.mocked(api).mock.calls.filter(([, opts]) => opts?.method);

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

const raws = () =>
  vi
    .mocked(socketSend)
    .mock.calls.map(([payload]) => payload as Record<string, unknown>)
    .filter((p) => p.type === 'raw')
    .map((p) => p.line);

const printed = () => useBuffersStore().buffers['7::#chan'].messages.map((m) => m.text);

describe('running an alias', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    vi.mocked(socketSend).mockImplementation(() => true);
    vi.mocked(socketSendWithAck).mockReset();
    vi.mocked(socketSendWithAck).mockReturnValue(null);
  });
  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('runs each of its commands, in order, with the typed words filled in', async () => {
    seed([{ name: 'pp', body: '/quote PING $1; quote PONG $2-' }]);
    await run('/pp a b c');
    expect(raws()).toEqual(['PING a', 'PONG b c']);
  });

  it('appends the typed words when the body names none', async () => {
    seed([{ name: 'q2', body: '/quote' }]);
    await run('/Q2 PING x');
    expect(raws()).toEqual(['PING x']);
  });

  it('knows where it was run', async () => {
    seed([{ name: 'here', body: '/quote AT $channel $nick $network' }]);
    await run('/here');
    expect(raws()).toEqual(['AT #chan me testnet']);
  });

  it('runs in place of a command of its name, and reaches that command by it', async () => {
    seed([{ name: 'quote', body: '/quote WRAPPED $*' }]);
    await run('/quote PING x');
    expect(raws()).toEqual(['WRAPPED PING x']);
  });

  it('runs another alias from its body', async () => {
    seed([
      { name: 'outer', body: '/inner $1; /quote LAST' },
      { name: 'inner', body: '/quote INNER $1' },
    ]);
    await run('/outer x');
    expect(raws()).toEqual(['INNER x', 'LAST']);
  });

  it('does not go round a loop: a name already running is not an alias', async () => {
    seed([
      { name: 'ping1', body: '/ping2' },
      { name: 'ping2', body: '/ping1 again' },
    ]);
    await run('/ping1');
    // The inner /ping1 is no command of Lurker's, so it goes to the server as typed.
    expect(raws()).toEqual(['ping1 again']);
  });

  it(`stops ${MAX_ALIAS_DEPTH} aliases deep, and says so`, async () => {
    const chain = Array.from({ length: MAX_ALIAS_DEPTH + 1 }, (_, i) => ({
      name: `a${i}`,
      body: `/a${i + 1}`,
    }));
    seed([...chain, { name: `a${MAX_ALIAS_DEPTH + 1}`, body: '/quote END' }]);
    await run('/a0');
    expect(raws()).toEqual([]);
    expect(printed()).toEqual([
      `/a0: /a${MAX_ALIAS_DEPTH} not run, ${MAX_ALIAS_DEPTH} aliases deep.`,
    ]);
  });

  it('runs a chain that is exactly as deep as allowed', async () => {
    const chain = Array.from({ length: MAX_ALIAS_DEPTH - 1 }, (_, i) => ({
      name: `a${i}`,
      body: `/a${i + 1}`,
    }));
    seed([...chain, { name: `a${MAX_ALIAS_DEPTH - 1}`, body: '/quote END' }]);
    await run('/a0');
    expect(raws()).toEqual(['END']);
  });

  it('runs nothing when the line comes to too many commands', async () => {
    const twenty = (next: string) => Array.from({ length: 20 }, () => next).join(';');
    seed([
      { name: 'f0', body: twenty('/f1') },
      { name: 'f1', body: twenty('/f2') },
      { name: 'f2', body: twenty('/quote X') },
    ]);
    await run('/f0');
    expect(raws()).toEqual([]);
    expect(printed()).toEqual(['/f0: not run, it comes to more than 500 commands.']);
  });

  it('keeps the typed line when a send fails after a command that only printed', async () => {
    seed([{ name: 'pp', body: '/alias; /quote PING' }]);
    vi.mocked(socketSend).mockImplementation((p) => (p as { type: string }).type !== 'raw');
    const el = await run('/pp');
    expect(el.value).toBe('/pp');
  });

  it('clears the composer once it has run', async () => {
    seed([{ name: 'pp', body: '/quote PING' }]);
    const el = await run('/pp');
    expect(el.value).toBe('');
  });

  it('keeps the typed line when nothing could be sent', async () => {
    seed([{ name: 'pp', body: '/quote PING; /quote PONG' }]);
    vi.mocked(socketSend).mockImplementation((p) => (p as { type: string }).type !== 'raw');
    const el = await run('/pp');
    expect(el.value).toBe('/pp');
  });

  it('fills $channel with nothing in a server buffer', async () => {
    seed([{ name: 'here', body: '/quote AT [$channel] $nick' }]);
    const networks = useNetworksStore();
    useBuffersStore().buffers['7:::server:7'] = {
      key: '7:::server:7',
      networkId: 7,
      target: ':server:7',
      members: [],
      messages: [],
    } as never;
    networks.activeKey = '7:::server:7';
    await run('/here');
    expect(raws()).toEqual(['AT [] me']);
  });

  it('is held to the limits of the command it runs', async () => {
    // `/me` can't be split across lines; neither can an alias of it.
    seed([{ name: 'emote', body: '/me' }]);
    await run(`/emote ${'long '.repeat(400)}`);
    expect(vi.mocked(socketSendWithAck)).not.toHaveBeenCalled();
    expect(useToastsStore().items.map((t) => t.title)).toEqual(['Action message too long']);
  });

  it('says things with /say, in the buffer it was run in', async () => {
    seed([{ name: 'brb', body: '/say be right back, $1' }]);
    vi.mocked(socketSendWithAck).mockReturnValue(Promise.resolve({ ok: true }));
    await run('/brb bob');
    // Not held for a socket that is down: a run that stops part way leaves
    // its typed line to be run again, and a held line would then go twice.
    expect(vi.mocked(socketSendWithAck)).toHaveBeenCalledWith(
      {
        type: 'send',
        networkId: 7,
        target: '#chan',
        text: 'be right back, bob',
        markup: 'spoiler',
      },
      { hold: false },
    );
  });

  it('is not run by an escaped slash', async () => {
    seed([{ name: 'pp', body: '/quote PING' }]);
    await run('//pp');
    expect(raws()).toEqual([]);
  });
});

describe('/alias and /unalias', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    vi.mocked(api).mockReset();
  });
  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  it('lists', async () => {
    seed([
      { name: 'j2', body: '/join' },
      { name: 'wii', body: '/whois $1 $1' },
    ]);
    await run('/alias');
    expect(printed()).toEqual(['aliases (2):', '  /j2   /join', '  /wii  /whois $1 $1']);
  });

  it('defines one, and says when it takes the place of a command', async () => {
    seed([]);
    serve([]);
    await run('/alias /MSG /notice $1 $2-');
    expect(vi.mocked(api)).toHaveBeenCalledWith('/api/aliases/msg', {
      method: 'PUT',
      body: { body: '/notice $1 $2-' },
    });
    expect(printed()).toEqual(['alias /msg added, in place of the /msg command']);
    expect(useAliasesStore().aliases).toEqual([{ name: 'msg', body: '/notice $1 $2-' }]);
  });

  it('keeps every command of a body it is given', async () => {
    seed([]);
    serve([]);
    await run('/alias pfft /msg p hi; /msg f hi');
    expect(vi.mocked(api)).toHaveBeenCalledWith('/api/aliases/pfft', {
      method: 'PUT',
      body: { body: '/msg p hi; /msg f hi' },
    });
  });

  it('removes one, either way it can be typed', async () => {
    seed([
      { name: 'j2', body: '/join' },
      { name: 'wii', body: '/whois $1 $1' },
    ]);
    serve([
      { name: 'j2', body: '/join' },
      { name: 'wii', body: '/whois $1 $1' },
    ]);
    await run('/alias -j2');
    await run('/unalias WII');
    expect(writes()).toEqual([
      ['/api/aliases/j2', { method: 'DELETE' }],
      ['/api/aliases/wii', { method: 'DELETE' }],
    ]);
    expect(printed()).toEqual(['removed alias /j2', 'removed alias /wii']);
    expect(useAliasesStore().aliases).toEqual([]);
  });

  it('refuses a name it cannot take, without asking the server', async () => {
    seed([]);
    await run('/alias unalias /quit');
    await run('/unalias nope');
    expect(vi.mocked(api)).not.toHaveBeenCalled();
    expect(printed()).toEqual([
      "/alias: /unalias can't be replaced",
      '/unalias: no alias called /nope',
    ]);
  });

  it('cannot be replaced by an alias that got in some other way', async () => {
    // The server refuses these names. An imported list holding one must not
    // take the two commands that could remove it.
    seed([{ name: 'alias', body: '/quote HIJACKED' }]);
    serve([{ name: 'alias', body: '/quote HIJACKED' }]);
    await run('/alias');
    expect(printed()).toEqual(['aliases (1):', '  /alias  /quote HIJACKED']);
    await run('/unalias alias');
    expect(vi.mocked(api)).toHaveBeenCalledWith('/api/aliases/alias', { method: 'DELETE' });
    expect(raws()).toEqual([]);
  });

  it('lists by the start of a name on Enter, with no picker in the way', async () => {
    seed([
      { name: 'j2', body: '/join' },
      { name: 'wii', body: '/whois $1 $1' },
    ]);
    const el = await run('/alias wi');
    expect(el.value).toBe('');
    expect(printed()).toEqual(['aliases (1):', '  /wii  /whois $1 $1']);
  });
});

// `/wait <seconds>` between an alias's commands (#1731).
describe('an alias that waits', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    vi.mocked(socketSend).mockClear();
    vi.mocked(socketSend).mockImplementation(() => true);
    vi.mocked(socketSendWithAck).mockReset();
    vi.mocked(socketSendWithAck).mockReturnValue(null);
  });
  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
    stopAliasWait();
    vi.useRealTimers();
  });

  const said = () =>
    vi
      .mocked(socketSendWithAck)
      .mock.calls.map(([payload]) => payload as Record<string, unknown>)
      .filter((p) => p.type === 'send')
      .map((p) => `${p.target}: ${p.text}`);

  it('runs up to the wait, and the rest once the seconds are up', async () => {
    seed([{ name: 'slow', body: '/quote A; /wait 2; /quote B; /quote C' }]);
    await run('/slow');
    expect(raws()).toEqual(['A']);
    await vi.advanceTimersByTimeAsync(1999);
    expect(raws()).toEqual(['A']);
    await vi.advanceTimersByTimeAsync(1);
    expect(raws()).toEqual(['A', 'B', 'C']);
    expect(printed()).toEqual([]);
  });

  it('waits more than once, by either name, for part of a second', async () => {
    seed([{ name: 'slow', body: '/quote A; /sleep 0.5; /quote B; /WAIT 1; /quote C' }]);
    await run('/slow');
    await vi.advanceTimersByTimeAsync(499);
    expect(raws()).toEqual(['A']);
    await vi.advanceTimersByTimeAsync(1);
    expect(raws()).toEqual(['A', 'B']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(raws()).toEqual(['A', 'B', 'C']);
    expect(printed()).toEqual([]);
  });

  it('waits inside an alias that another alias runs', async () => {
    seed([
      { name: 'outer', body: '/inner; /quote LAST' },
      { name: 'inner', body: '/quote FIRST; /wait 1' },
    ]);
    await run('/outer');
    expect(raws()).toEqual(['FIRST']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(raws()).toEqual(['FIRST', 'LAST']);
  });

  it('drops the rest on /wait stop, and says how much', async () => {
    seed([{ name: 'slow', body: '/quote A; /wait 5; /quote B; /quote C' }]);
    await run('/slow');
    await run('/wait stop');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(raws()).toEqual(['A']);
    expect(printed()).toEqual(['/slow stopped: 2 commands not run.']);
    await run('/wait stop');
    expect(printed().at(-1)).toBe('no alias is waiting.');
  });

  it('is stopped by the next alias run', async () => {
    seed([
      { name: 'slow', body: '/quote A; /wait 5; /quote B' },
      { name: 'other', body: '/quote X' },
    ]);
    await run('/slow');
    await run('/other');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(raws()).toEqual(['A', 'X']);
    expect(printed()).toEqual(['/slow stopped: 1 command not run.']);
  });

  it('stops at a wait that is not a number of seconds, sooner than run on', async () => {
    seed([{ name: 'slow', body: '/quote A; /wait soon; /quote B' }]);
    await run('/slow');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(raws()).toEqual(['A']);
    expect(printed()).toEqual([
      '/slow stopped at "/wait soon": /wait takes a number of seconds. 1 command not run.',
    ]);
  });

  it('has nothing to pause when typed on its own', async () => {
    seed([]);
    await run('/wait 2');
    expect(printed()[0]).toMatch(/^usage: \/wait <seconds>/);
    expect(stopAliasWait()).toBeNull();
  });

  it('speaks where it was run, wherever the reader has gone since', async () => {
    vi.mocked(socketSendWithAck).mockImplementation(() => Promise.resolve({ ok: true }));
    seed([{ name: 'hi', body: '/say hello; /wait 2; /say anyone around?' }]);
    await run('/hi');
    const networks = useNetworksStore();
    useBuffersStore().buffers['7:::server:'] = {
      key: '7:::server:',
      networkId: 7,
      target: ':server:',
      members: [],
      messages: [],
    } as never;
    networks.activeKey = '7:::server:';
    await vi.advanceTimersByTimeAsync(2000);
    expect(said()).toEqual(['#chan: hello', '#chan: anyone around?']);
  });

  const dm = (id: number, target: string) => {
    useBuffersStore().buffers[String(id)] = {
      key: String(id),
      id,
      networkId: 7,
      target,
      members: [],
      messages: [],
    } as never;
  };

  it('follows its buffer through a rename', async () => {
    vi.mocked(socketSendWithAck).mockImplementation(() => Promise.resolve({ ok: true }));
    seed([{ name: 'hi', body: '/say hello; /wait 30; /say you there?' }]);
    dm(5, 'bob');
    useNetworksStore().activeKey = '5';
    await run('/hi');
    useBuffersStore().buffers['5']!.target = 'bob_afk';
    await vi.advanceTimersByTimeAsync(30_000);
    expect(said()).toEqual(['bob: hello', 'bob_afk: you there?']);
  });

  it('does not move the view once the reader has gone elsewhere', async () => {
    vi.mocked(socketSendWithAck).mockImplementation(() => Promise.resolve({ ok: true }));
    seed([{ name: 'ping', body: '/quote A; /wait 20; /msg bob ping; /go 1; /join #new' }]);
    dm(5, 'bob');
    dm(6, 'carol');
    const networks = useNetworksStore();
    await run('/ping');
    networks.activeKey = '6';
    await vi.advanceTimersByTimeAsync(20_000);
    expect(said()).toEqual(['bob: ping']);
    expect(networks.activeKey).toBe('6');
    // Nor when the join is confirmed: it was not registered as this tab's to focus.
    useBuffersStore().confirmPendingJoin(7, '#new');
    expect(networks.activeKey).toBe('6');
  });

  it('goes on leaving the view alone through a second wait', async () => {
    vi.mocked(socketSendWithAck).mockImplementation(() => Promise.resolve({ ok: true }));
    seed([{ name: 'ping', body: '/quote A; /wait 1; /wait 1; /msg bob ping' }]);
    dm(5, 'bob');
    dm(6, 'carol');
    const networks = useNetworksStore();
    await run('/ping');
    networks.activeKey = '6';
    await vi.advanceTimersByTimeAsync(2000);
    expect(said()).toEqual(['bob: ping']);
    expect(networks.activeKey).toBe('6');
  });

  it('fills $channel in again after the wait, for a buffer renamed during it', async () => {
    seed([{ name: 'poke', body: '/quote A; /wait 10; /quote PRIVMSG $channel :hello' }]);
    dm(5, 'bob');
    useNetworksStore().activeKey = '5';
    await run('/poke');
    useBuffersStore().buffers['5']!.target = 'bob_afk';
    await vi.advanceTimersByTimeAsync(10_000);
    expect(raws()).toEqual(['A', 'PRIVMSG bob_afk :hello']);
  });

  it('moves the view as ever when the reader has stayed', async () => {
    vi.mocked(socketSendWithAck).mockImplementation(() => Promise.resolve({ ok: true }));
    seed([{ name: 'ping', body: '/quote A; /wait 20; /msg bob ping' }]);
    dm(5, 'bob');
    const networks = useNetworksStore();
    await run('/ping');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(networks.activeKey).toBe('5');
  });

  const history = () =>
    vi
      .mocked(socketSend)
      .mock.calls.map(([payload]) => payload as Record<string, unknown>)
      .filter((p) => p.type === 'input-history-add')
      .map((p) => p.text);

  it('keeps a FiSH key set after the wait out of history', async () => {
    vi.mocked(socketSendWithAck).mockImplementation(() => Promise.resolve({ ok: true }));
    seed([{ name: 'sk', body: '/quote A; /wait 1; /setkey $1' }]);
    const el = await run('/sk hunter2');
    expect(history()).toEqual(['/setkey ']);
    await vi.advanceTimersByTimeAsync(1000);
    // And the late /setkey leaves nothing behind for the next line's entry.
    el.value = 'hello';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(history()).toEqual(['/setkey ', 'hello']);
  });

  it('keeps the key out of history when a bad wait stops the alias short of it', async () => {
    seed([{ name: 'sk', body: '/wait $1; /setkey $2' }]);
    await run('/sk soon hunter2');
    expect(history()).toEqual(['/setkey ']);
  });

  it('goes on after the composer that ran it is gone', async () => {
    seed([{ name: 'slow', body: '/quote A; /wait 2; /quote B' }]);
    await run('/slow');
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
    await vi.advanceTimersByTimeAsync(2000);
    expect(raws()).toEqual(['A', 'B']);
  });

  it('says what was not run when a send fails after the wait', async () => {
    seed([{ name: 'hi', body: '/quote A; /wait 2; /say hello; /quote B' }]);
    await run('/hi');
    await vi.advanceTimersByTimeAsync(2000);
    // socketSendWithAck gave null: the socket is closed.
    expect(raws()).toEqual(['A']);
    expect(printed()).toEqual(['/hi stopped: 2 commands not run.']);
  });
});
