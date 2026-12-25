// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// FiSH (#1607), where it meets live IRC traffic: what goes on the wire for a
// name with a key, what an incoming `+OK` line is stored as, the key exchange
// over NOTICE, and topics. The format itself is pinned in services/fish/*.

// MUST be first — redirect DATABASE_PATH before the static imports below open
// the real data/lurker.db.
import '../test-utils/isolateDb.js';
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { IrcConnection } from './irc/ircConnection.js';
import ircManager from './irc/ircManager.js';
import fishManager from './fish/manager.js';
import { decryptFish, encryptFish, fishBody } from './fish/codec.js';
import { getFishKey } from '../db/fishKeys.js';
import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';

// alice is the connection's account (user 1, network 1); bob is a second
// account (user 2, network 2) whose FishManager state stands in for the
// client at the other end.
beforeAll(() => {
  createUser('fish-alice');
  createUser('fish-bob');
  createNetwork(1, { name: 'n', host: 'h', port: 6697, tls: true, nick: 'alice' });
  createNetwork(2, { name: 'n', host: 'h', port: 6697, tls: true, nick: 'bob' });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const t of fishManager.targets(1, 1)) fishManager.delKey(1, 1, t);
  for (const t of fishManager.targets(2, 2)) fishManager.delKey(2, 2, t);
});

function captureWire(conn: IrcConnection): string[] {
  const lines: string[] = [];
  const c = conn.client.connection as unknown as {
    connected: boolean;
    registered: number | false;
    transport: unknown;
  };
  c.connected = true;
  c.registered = Date.now();
  c.transport = { writeLine: (line: string) => lines.push(line) };
  return lines;
}

function makeConn(): IrcConnection {
  const conn = new IrcConnection({
    network: {
      client_cert: null,
      client_key: null,
      proxy_enabled: 0,
      proxy_type: null,
      proxy_host: null,
      proxy_port: null,
      proxy_username: null,
      proxy_password: null,
      id: 1,
      user_id: 1,
      name: 'n',
      host: 'irc.example.test',
      port: 6697,
      tls: 1,
      trusted_certificates: 1,
      nick: 'alice',
      username: null,
      realname: null,
      server_password: null,
      autoconnect: 1,
      sasl_account: null,
      sasl_password: null,
      connect_commands: null,
      position: 0,
      casemapping: null,
      user_modes: null,
      flood_protection: 1,
      created_at: new Date().toISOString(),
    },
    onEvent: () => {},
  });
  conn.state = 'connected';
  conn.currentNick = 'alice';
  return conn;
}

// A connection with its wire and its rows captured, reachable by ircManager.
function live() {
  const conn = makeConn();
  const wire = captureWire(conn);
  const rows: Array<Record<string, unknown>> = [];
  conn.publish = ((e: Record<string, unknown>) => {
    rows.push(e);
    return e;
  }) as unknown as typeof conn.publish;
  const notes: Array<Record<string, unknown>> = [];
  conn.publishEphemeral = ((e: Record<string, unknown>) => {
    notes.push(e);
  }) as unknown as typeof conn.publishEphemeral;
  vi.spyOn(ircManager, 'getConnection').mockReturnValue(conn);
  return { conn, wire, rows, notes };
}

const said = (line: string, command = 'PRIVMSG') => {
  const m = new RegExp(`^${command} (\\S+) :([\\s\\S]*)$`).exec(line);
  return m ? { target: m[1]!, text: m[2]! } : null;
};

describe('sending to a name with a key', () => {
  it('writes +OK and shows the sender what they typed', () => {
    const { wire, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    expect(ircManager.send(1, 1, '#room', 'hello world')).toBe(true);

    expect(wire).toHaveLength(1);
    const line = said(wire[0]!)!;
    expect(line.target).toBe('#room');
    expect(line.text.startsWith('+OK *')).toBe(true);
    expect(wire[0]).not.toContain('hello world');
    expect(decryptFish('sekrit', fishBody(line.text)!)?.text).toBe('hello world');
    expect(rows).toEqual([
      expect.objectContaining({ type: 'message', text: 'hello world', self: true, fish: true }),
    ]);
  });

  it('uses the mode the key was set with', () => {
    const { wire } = live();
    fishManager.setKey(1, 1, '#old', 'ecb:sekrit');
    ircManager.send(1, 1, '#old', 'hi');
    const text = said(wire[0]!)!.text;
    expect(text.startsWith('+OK ')).toBe(true);
    expect(text.startsWith('+OK *')).toBe(false);
    expect(decryptFish('sekrit', fishBody(text)!)).toEqual({ text: 'hi', mode: 'ecb' });
  });

  it('leaves every other name alone, whatever its case', () => {
    const { wire } = live();
    fishManager.setKey(1, 1, '#Room', 'sekrit');
    ircManager.send(1, 1, '#other', 'plain');
    ircManager.send(1, 1, '#ROOM', 'secret');
    expect(said(wire[0]!)!.text).toBe('plain');
    expect(said(wire[1]!)!.text.startsWith('+OK ')).toBe(true);
  });

  it('cuts a long message so every encrypted line fits, and loses nothing', () => {
    const { conn, wire, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    const text = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
    ircManager.send(1, 1, '#room', text);
    expect(wire.length).toBeGreaterThan(1);
    const budget = conn.textBudget('PRIVMSG', '#room');
    const read = wire.map((l) => {
      const line = said(l)!;
      expect(Buffer.byteLength(line.text)).toBeLessThanOrEqual(budget);
      return decryptFish('sekrit', fishBody(line.text)!)!.text;
    });
    expect(read.join(' ')).toBe(text);
    // One row a line, each what that line said.
    expect(rows.map((r) => r.text)).toEqual(read);
  });

  it('encrypts the text of a /me inside its CTCP, and a notice', () => {
    const { wire, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    ircManager.action(1, 1, '#room', 'waves');
    ircManager.notice(1, 1, '#room', 'heads up');

    const me = said(wire[0]!)!.text;
    expect(me.startsWith('\x01ACTION +OK ')).toBe(true);
    expect(me.endsWith('\x01')).toBe(true);
    expect(decryptFish('sekrit', fishBody(me.slice(8, -1))!)?.text).toBe('waves');
    const notice = said(wire[1]!, 'NOTICE')!;
    expect(decryptFish('sekrit', fishBody(notice.text)!)?.text).toBe('heads up');
    expect(rows).toEqual([
      expect.objectContaining({ type: 'action', text: 'waves', fish: true }),
      expect.objectContaining({ type: 'notice', text: 'heads up', fish: true }),
    ]);
  });

  it('sends a `+p ` line in the clear, without the prefix, and marks it', () => {
    const { wire, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    ircManager.send(1, 1, '#room', '+p not a secret');
    expect(said(wire[0]!)!.text).toBe('not a secret');
    expect(rows[0]).toMatchObject({ text: 'not a secret', fishPlain: true });
    expect(rows[0]).not.toHaveProperty('fish');
    // Where there is no key, `+p ` is only how the line began.
    ircManager.send(1, 1, '#open', '+p hello');
    expect(said(wire[1]!)!.text).toBe('+p hello');
    expect(rows[1]).not.toHaveProperty('fishPlain');
  });

  it('passes a line that is FiSH already: a bouncer client doing its own', () => {
    const { wire } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    const theirs = encryptFish('sekrit', 'ecb', 'from hexchat');
    ircManager.send(1, 1, '#room', theirs);
    expect(said(wire[0]!)!.text).toBe(theirs);
  });

  it('encrypts a sentence that only begins like FiSH', () => {
    const { wire } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    for (const text of ['+OK here is the secret', 'mcps secret plans']) {
      wire.length = 0;
      ircManager.send(1, 1, '#room', text);
      expect(wire[0]).not.toContain('secret');
      expect(decryptFish('sekrit', fishBody(said(wire[0]!)!.text)!)?.text).toBe(text);
    }
  });

  it('stores such a line as what it says, with no echo to read it from', () => {
    const { rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    ircManager.send(1, 1, '#room', encryptFish('sekrit', 'ecb', 'from hexchat'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ text: 'from hexchat', fish: true });
    expect(rows[0]).not.toHaveProperty('fishPlain');
  });

  it('tells the bouncer what comes back, which is not what its client sent', () => {
    const { conn } = live();
    const texts = (target: string, body: string) =>
      ircManager.fishSelfTexts(conn, 1, 1, target, 'message', body);
    expect(texts('#room', 'hi')).toBeNull();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    expect(texts('#room', '+p in the clear')).toEqual(['in the clear']);
    expect(texts('#room', encryptFish('sekrit', 'cbc', 'theirs'))).toEqual(['theirs']);
    const long = 'word '.repeat(90).trim();
    const cut = texts('#room', long)!;
    expect(cut.length).toBeGreaterThan(1);
    expect(cut.join(' ')).toBe(long);
    // What it names is what a send publishes.
    const { rows } = live();
    ircManager.send(1, 1, '#room', long);
    expect(rows.map((r) => r.text)).toEqual(cut);
  });

  it('a DM’s key is the peer’s nick', () => {
    const { wire } = live();
    fishManager.setKey(1, 1, 'bob', 'sekrit');
    ircManager.send(1, 1, 'Bob', 'psst');
    expect(said(wire[0]!)!.text.startsWith('+OK ')).toBe(true);
  });
});

describe('a line coming in', () => {
  const from = (over: Record<string, unknown>) => ({
    nick: 'bob',
    ident: 'b',
    hostname: 'h',
    target: '#room',
    type: 'privmsg',
    ...over,
  });

  it('is stored as what was said, flagged, in either mode', () => {
    const { conn, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    for (const mode of ['cbc', 'ecb'] as const) {
      conn.client.emit('message', from({ message: encryptFish('sekrit', mode, `in ${mode}`) }));
    }
    expect(rows).toEqual([
      expect.objectContaining({ nick: 'bob', text: 'in cbc', fish: true }),
      expect.objectContaining({ nick: 'bob', text: 'in ecb', fish: true }),
    ]);
  });

  it('reads the older `mcps` prefix, and a /me with HexChat’s trailing space', () => {
    const { conn, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    const body = fishBody(encryptFish('sekrit', 'ecb', 'old school'))!;
    conn.client.emit('message', from({ message: `mcps ${body}` }));
    conn.client.emit(
      'message',
      from({ type: 'action', message: `${encryptFish('sekrit', 'cbc', 'waves')} ` }),
    );
    expect(rows).toEqual([
      expect.objectContaining({ text: 'old school', fish: true }),
      expect.objectContaining({ type: 'action', text: 'waves', fish: true }),
    ]);
  });

  it('in a DM is read with the sender’s key', () => {
    const { conn, rows } = live();
    fishManager.setKey(1, 1, 'bob', 'sekrit');
    conn.client.emit(
      'message',
      from({ target: 'alice', message: encryptFish('sekrit', 'cbc', 'psst') }),
    );
    expect(rows).toEqual([expect.objectContaining({ target: 'bob', text: 'psst', fish: true })]);
  });

  it('with no key for the name is stored as it came', () => {
    const { conn, rows } = live();
    const line = encryptFish('sekrit', 'cbc', 'unreadable');
    conn.client.emit('message', from({ message: line }));
    expect(rows[0]).toMatchObject({ text: line });
    for (const flag of ['fish', 'fishFailed', 'fishPlain'])
      expect(rows[0]).not.toHaveProperty(flag);
  });

  it('in the clear to a name with a key is marked so', () => {
    const { conn, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    conn.client.emit('message', from({ message: 'forgot my key' }));
    expect(rows[0]).toMatchObject({ text: 'forgot my key', fishPlain: true });
  });

  it('cut short by the network is kept raw and marked unreadable', () => {
    const { conn, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    const line = encryptFish('sekrit', 'ecb', 'a line the server truncated').slice(0, -3);
    conn.client.emit('message', from({ message: line }));
    expect(rows[0]).toMatchObject({ text: line, fishFailed: true });
  });

  it('our own echo is read back and adopted as the row (echo-message)', () => {
    const { conn, wire, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    vi.spyOn(conn, 'echoActive').mockReturnValue(true);
    ircManager.send(1, 1, '#room', 'hello');
    // Nothing published at send: the echo is the row.
    expect(rows).toEqual([]);
    conn.client.emit('message', {
      nick: 'alice',
      ident: 'a',
      hostname: 'h',
      target: '#room',
      type: 'privmsg',
      message: said(wire[0]!)!.text,
      tags: { msgid: 'abc' },
    });
    expect(rows).toEqual([
      expect.objectContaining({ text: 'hello', self: true, fish: true, msgid: 'abc' }),
    ]);
  });
});

describe('topics', () => {
  it('a topic set on a keyed channel goes out encrypted; asking and clearing do not change', () => {
    const { conn, wire } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    conn.raw('TOPIC #room :new topic');
    conn.raw('TOPIC #room');
    conn.raw('TOPIC #room :');
    conn.raw('TOPIC #open :plain topic');
    const set = /^TOPIC #room :(\+OK \S+)$/.exec(wire[0]!);
    expect(decryptFish('sekrit', fishBody(set![1]!)!)?.text).toBe('new topic');
    expect(wire.slice(1)).toEqual(['TOPIC #room', 'TOPIC #room :', 'TOPIC #open :plain topic']);
  });

  it('a topic too long once encrypted is refused, not left for the network to cut', () => {
    const { conn, wire, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    const network = conn.client.network as unknown as { supports: (k: string) => unknown };
    vi.spyOn(network, 'supports').mockImplementation((k) => (k === 'TOPICLEN' ? 80 : undefined));
    conn.raw(`TOPIC #room :${'x'.repeat(70)}`, 'user');
    expect(wire).toEqual([]);
    expect(rows.at(-1)).toMatchObject({ type: 'error', target: '#room' });
    conn.raw('TOPIC #room :short', 'user');
    expect(wire).toHaveLength(1);
    // No key, no limit of ours.
    conn.raw(`TOPIC #other :${'x'.repeat(70)}`, 'user');
    expect(wire).toHaveLength(2);
  });

  it('encrypts a one-word topic sent without its colon, and one with tags', () => {
    const { conn, wire } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    conn.raw('TOPIC #room secret', 'user');
    conn.raw('@+draft/x=1 TOPIC #room :two words', 'user');
    expect(wire.join('\n')).not.toMatch(/secret|two words/);
    expect(wire[0]).toMatch(/^TOPIC #room :\+OK \*/);
    expect(wire[1]).toMatch(/^@\+draft\/x=1 TOPIC #room :\+OK \*/);
  });

  it('a topic that arrives encrypted is shown as what it says', () => {
    const { conn, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    conn.client.emit('join', { channel: '#room', nick: 'alice' });
    rows.length = 0;
    conn.client.emit('topic', {
      channel: '#room',
      nick: 'bob',
      topic: encryptFish('sekrit', 'cbc', 'meeting at 5'),
    });
    expect(rows).toEqual([expect.objectContaining({ type: 'topic', text: 'meeting at 5' })]);
  });
});

describe('DH1080 key exchange', () => {
  const notice = (message: string, over: Record<string, unknown> = {}) => ({
    nick: 'bob',
    ident: 'b',
    hostname: 'h',
    target: 'alice',
    type: 'notice',
    message,
    ...over,
  });

  it('answers an INIT, stores the key, and never files the NOTICE as a message', () => {
    const { conn, wire, rows, notes } = live();
    // bob's client begins.
    const init = fishManager.beginKeyx(2, 2, 'alice');
    conn.client.emit('message', notice(init));

    expect(rows).toEqual([]);
    const reply = said(wire[0]!, 'NOTICE')!;
    expect(reply.target).toBe('bob');
    expect(reply.text).toMatch(/^DH1080_FINISH \S{181} CBC$/);
    expect(notes[0]).toMatchObject({ type: 'e2e', target: 'bob' });
    // bob's client finishes: both hold one key, in CBC.
    expect(fishManager.handleKeyx(2, 2, 'alice', reply.text)).toMatchObject({
      kind: 'keyed',
      mode: 'cbc',
    });
    const ours = getFishKey(1, 1, 'bob')!;
    expect(ours.key).toBe(getFishKey(2, 2, 'alice')!.key);
    expect(ours).toMatchObject({ mode: 'cbc', modeOpen: false });
  });

  it('completes an exchange we began, and refuses a FINISH nobody asked for', () => {
    const { conn, wire, notes } = live();
    const init = fishManager.beginKeyx(1, 1, 'bob');
    const theirs = fishManager.handleKeyx(2, 2, 'alice', init);
    expect(theirs.kind).toBe('keyed');
    const finish = (theirs as { reply: string }).reply;
    conn.client.emit('message', notice(finish));
    expect(getFishKey(1, 1, 'bob')!.key).toBe(getFishKey(2, 2, 'alice')!.key);
    expect(wire).toEqual([]);

    // The same FINISH again, and one from someone we never asked: no key.
    fishManager.delKey(1, 1, 'bob');
    conn.client.emit('message', notice(finish));
    conn.client.emit('message', notice(finish, { nick: 'mallory', ident: 'm' }));
    expect(getFishKey(1, 1, 'bob')).toBeNull();
    expect(getFishKey(1, 1, 'mallory')).toBeNull();
    expect(notes.at(-1)).toMatchObject({ level: 'warn' });
  });

  it('a peer that names no mode gets ECB, until its first line says otherwise', () => {
    const { conn, wire, rows } = live();
    // ZNC and KVIrc: no ` CBC`, and then CBC.
    const init = fishManager.beginKeyx(2, 2, 'alice').replace(/ CBC$/, '');
    conn.client.emit('message', notice(init));
    expect(said(wire[0]!, 'NOTICE')!.text).toMatch(/^DH1080_FINISH \S{181}$/);
    const key = getFishKey(1, 1, 'bob')!;
    expect(key).toMatchObject({ mode: 'ecb', modeOpen: true });

    conn.client.emit('message', {
      nick: 'bob',
      ident: 'b',
      hostname: 'h',
      target: 'alice',
      type: 'privmsg',
      message: encryptFish(key.key, 'cbc', 'hi from znc'),
    });
    expect(rows.at(-1)).toMatchObject({ text: 'hi from znc', fish: true });
    expect(getFishKey(1, 1, 'bob')).toMatchObject({ mode: 'cbc', modeOpen: false });
  });

  it('the mode is settled by their line, not by our own echo', () => {
    const { conn, wire, rows } = live();
    const init = fishManager.beginKeyx(2, 2, 'alice').replace(/ CBC$/, '');
    conn.client.emit('message', notice(init));
    // We speak first, in ECB, and the network echoes it.
    vi.spyOn(conn, 'echoActive').mockReturnValue(true);
    ircManager.send(1, 1, 'bob', 'me first');
    conn.client.emit('message', {
      nick: 'alice',
      ident: 'a',
      hostname: 'h',
      target: 'bob',
      type: 'privmsg',
      message: said(wire[1]!)!.text,
    });
    expect(rows.at(-1)).toMatchObject({ text: 'me first', fish: true });
    expect(getFishKey(1, 1, 'bob')).toMatchObject({ mode: 'ecb', modeOpen: true });
  });

  it('answers a nick that already has a key, and says the key was replaced', () => {
    const { conn, wire, notes } = live();
    fishManager.setKey(1, 1, 'bob', 'the-old-one');
    conn.client.emit('message', notice(fishManager.beginKeyx(2, 2, 'alice')));
    const reply = said(wire[0]!, 'NOTICE')!;
    fishManager.handleKeyx(2, 2, 'alice', reply.text);
    expect(getFishKey(1, 1, 'bob')!.key).toBe(getFishKey(2, 2, 'alice')!.key);
    expect(notes.at(-1)).toMatchObject({ level: 'info', target: 'bob' });
    expect(String(notes.at(-1)!.text)).toContain('replaces');
  });

  it('the echo of our own half is not a line to keep', () => {
    const { conn, wire, rows } = live();
    conn.client.emit('message', notice(fishManager.beginKeyx(2, 2, 'alice')));
    const ours = said(wire[0]!, 'NOTICE')!.text;
    conn.client.emit('message', notice(ours, { nick: 'alice', ident: 'a', target: 'bob' }));
    expect(rows).toEqual([]);
    expect(wire).toHaveLength(1);
  });

  it('is not answered in a channel, or from history', () => {
    const { conn, wire } = live();
    const init = fishManager.beginKeyx(2, 2, 'alice');
    conn.client.emit('message', notice(init, { target: '#room' }));
    expect(wire).toEqual([]);
    expect(getFishKey(1, 1, 'bob')).toBeNull();
  });
});

describe('a key follows its conversation', () => {
  it('to a DM peer’s new nick, and to nobody else’s', () => {
    fishManager.setKey(1, 1, 'bob', 'sekrit');
    expect(fishManager.rename(1, 1, 'bob', 'bob_away')).toBe(true);
    expect(fishManager.hasKey(1, 1, 'bob')).toBe(false);
    expect(getFishKey(1, 1, 'bob_away')).toMatchObject({ key: 'sekrit', target: 'bob_away' });
    // A name that already has a key keeps it.
    fishManager.setKey(1, 1, 'carol', 'hers');
    expect(fishManager.rename(1, 1, 'bob_away', 'carol')).toBe(false);
    expect(getFishKey(1, 1, 'carol')!.key).toBe('hers');
    expect(fishManager.hasKey(1, 1, 'bob_away')).toBe(false);
  });

  it('on a nick change, with no DM open: a key needs no buffer', () => {
    const { conn } = live();
    fishManager.setKey(1, 1, 'dora', 'sekrit');
    conn.client.emit('nick', { nick: 'dora', new_nick: 'dora_', ident: 'd', hostname: 'h' });
    expect(fishManager.hasKey(1, 1, 'dora')).toBe(false);
    expect(getFishKey(1, 1, 'dora_')!.key).toBe('sekrit');
  });
});

describe('a key that can’t be kept or read', () => {
  it('one shaped like the at-rest wrapper is refused', () => {
    expect(fishManager.setKey(1, 1, '#room', 'lk1.deadbeef.AAAA').ok).toBe(false);
    expect(fishManager.hasKey(1, 1, '#room')).toBe(false);
  });

  it('a stored key that won’t unseal is no key, and no throw in a listener', async () => {
    const { conn, rows } = live();
    fishManager.setKey(1, 1, '#room', 'sekrit');
    const { default: db } = await import('../db/index.js');
    db.prepare("UPDATE fish_keys SET key_enc = 'lk1.deadbeef.AAAA' WHERE user_id = 1").run();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(fishManager.getKey(1, 1, '#room')).toBeNull();
    conn.client.emit('message', {
      nick: 'bob',
      ident: 'b',
      hostname: 'h',
      target: '#room',
      type: 'privmsg',
      message: encryptFish('sekrit', 'cbc', 'hi'),
    });
    expect(rows).toHaveLength(1);

    // And nothing goes out in the clear to a name the user set a key for.
    const { wire, notes } = live();
    expect(ircManager.send(1, 1, '#room', 'hello')).toBe(false);
    ircManager.action(1, 1, '#room', 'waves');
    ircManager.notice(1, 1, '#room', 'psst');
    live().conn.raw('TOPIC #room :a topic', 'user');
    expect(wire).toEqual([]);
    expect(notes[0]).toMatchObject({ level: 'warn', target: '#room' });
  });
});

describe('what an attached IRC client is relayed', () => {
  const key = (target: string, nick: string) => (target.startsWith('#') ? target : nick);
  const relay = (line: string) => fishManager.relayLine(1, 1, line, key);

  it('is the text, for a line that reads under the name’s key', () => {
    fishManager.setKey(1, 1, '#room', 'sekrit');
    fishManager.setKey(1, 1, 'bob', 'ours');
    const c = (t: string, k = 'sekrit') => encryptFish(k, 'cbc', t);
    expect(relay(`@time=x :bob!b@h PRIVMSG #room :${c('hi all')}`)).toBe(
      '@time=x :bob!b@h PRIVMSG #room :hi all',
    );
    expect(relay(`:bob!b@h PRIVMSG alice :${c('psst', 'ours')}`)).toBe(
      ':bob!b@h PRIVMSG alice :psst',
    );
    expect(relay(`:bob!b@h PRIVMSG #room :\u0001ACTION ${c('waves')}\u0001`)).toBe(
      ':bob!b@h PRIVMSG #room :\u0001ACTION waves\u0001',
    );
    expect(relay(`:bob!b@h TOPIC #room :${c('the topic')}`)).toBe(
      ':bob!b@h TOPIC #room :the topic',
    );
    expect(relay(`:irc.test 332 alice #room :${c('the topic')}`)).toBe(
      ':irc.test 332 alice #room :the topic',
    );
  });

  it('is the line as it came, for everything else', () => {
    fishManager.setKey(1, 1, '#room', 'sekrit');
    for (const line of [
      ':bob!b@h PRIVMSG #room :plain talk',
      `:bob!b@h PRIVMSG #other :${encryptFish('sekrit', 'cbc', 'no key here')}`,
      ':bob!b@h PRIVMSG #room :+OK not really',
      ':bob!b@h JOIN #room',
      ':irc.test 353 alice = #room :alice bob',
    ]) {
      expect(relay(line)).toBe(line);
    }
  });

  it('is nothing, for the key exchange Lurker answers itself', () => {
    const init = fishManager.beginKeyx(2, 2, 'alice');
    expect(relay(`:bob!b@h NOTICE alice :${init}`)).toBeNull();
    expect(relay(`:bob!b@h NOTICE #room :${init}`)).toBe(`:bob!b@h NOTICE #room :${init}`);
  });
});
