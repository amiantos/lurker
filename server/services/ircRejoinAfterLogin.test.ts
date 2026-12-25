// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// An autojoin refused before services identify us is tried again once they
// have (#917). On a network without SASL the autojoin and the NickServ
// IDENTIFY go out in the same tick; a channel that wants a registered nick
// answers 477 before NickServ has answered at all, and it stayed parted until
// the next reconnect.

import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';
import { ensureExists, setAutojoin, isAutojoin } from '../db/buffers.js';
import { FakeIrcd, DEFAULT_CAPS } from '../test-utils/fakeIrcd.js';
import { until } from '../test-utils/until.js';

type Ev = Record<string, unknown>;

let IrcConnection: typeof import('./irc/ircConnection.js').IrcConnection;
let ircd: FakeIrcd;
// A network that says who is logged in by user mode alone, as DALnet does.
let plainIrcd: FakeIrcd;
let userId: number;
let seq = 0;

beforeAll(async () => {
  // Read once at module load: a dropped socket reconnects in tens of ms.
  process.env.LURKER_RECONNECT_BASE_MS = '50';
  process.env.LURKER_RECONNECT_JITTER_MS = '1';
  ({ IrcConnection } = await import('./irc/ircConnection.js'));
  ircd = await FakeIrcd.start({});
  plainIrcd = await FakeIrcd.start({ caps: DEFAULT_CAPS.filter((c) => c !== 'account-notify') });
  userId = createUser('rejoin-after-login').id;
});

afterAll(async () => {
  await ircd.close();
  await plainIrcd.close();
  delete process.env.LURKER_RECONNECT_BASE_MS;
  delete process.env.LURKER_RECONNECT_JITTER_MS;
});

// A connection that identifies by a connect command, with `channels` as rows
// it is meant to be in. The JOINs it sends are swallowed and recorded: the
// network's answers are fed by hand.
async function connect(
  channels: string[],
  connectCommands = 'PRIVMSG NickServ :IDENTIFY hunter2',
  on: FakeIrcd = ircd,
) {
  seq += 1;
  const nick = `rejoin${seq}`;
  const network = createNetwork(userId, {
    name: `rejoin-${seq}`,
    host: '127.0.0.1',
    port: on.port,
    tls: false,
    nick,
    autoconnect: false,
    connect_commands: connectCommands,
  })!;
  for (const channel of channels) {
    ensureExists(userId, network.id, channel);
    setAutojoin(userId, network.id, channel, true);
    expect(isAutojoin(userId, network.id, channel)).toBe(true);
  }
  const joins: string[] = [];
  on.hold = (cmd, params, c) => {
    if (cmd !== 'JOIN' || c.nick !== nick) return false;
    joins.push(params.join(' '));
    return true;
  };
  const events: Ev[] = [];
  const conn = new IrcConnection({ network, onEvent: (e) => events.push(e as Ev) });
  conn.connect();
  await until(() => conn.state === 'connected', 5000, 'connected');
  const raw = (line: string) => on.sendRaw(nick, `:fake.server ${line}`);
  // Everything sent so far has been read: a line fed now is answered after.
  const settle = async () => {
    const before = events.length;
    raw(`NOTICE ${nick} :settle ${before}`);
    await until(
      () => events.slice(before).some((e) => String(e.text ?? '').includes(`settle ${before}`)),
      5000,
      'settled',
    );
  };
  return { conn, nick, network, joins, events, raw, settle };
}

describe('an autojoin refused before the login (#917)', () => {
  it('is joined again on RPL_LOGGEDIN, once', async () => {
    const { conn, nick, joins, events, raw, settle } = await connect(['#reg']);
    try {
      raw(`477 ${nick} #reg :You need a registered nick to join that channel.`);
      await settle();
      expect(joins).toEqual([]);

      raw(`900 ${nick} ${nick}!u@h acct :You are now logged in as acct`);
      await until(() => joins.length === 1, 5000, 'rejoin sent');
      expect(joins).toEqual(['#reg']);
      expect(
        events.some((e) => e.type === 'notice' && /joining #reg again/.test(String(e.text))),
      ).toBe(true);

      // Refused again, logged in: that is the network's answer, not the race.
      raw(`477 ${nick} #reg :You need a registered nick to join that channel.`);
      raw(`900 ${nick} ${nick}!u@h acct :You are now logged in as acct`);
      await settle();
      expect(joins).toEqual(['#reg']);
    } finally {
      ircd.hold = null;
      conn.dispose();
    }
  });

  it('is joined again on our own ACCOUNT, from a network that sends no 900', async () => {
    const { conn, nick, joins, raw } = await connect(['#reg']);
    try {
      raw(`477 ${nick} #reg :You need a registered nick to join that channel.`);
      ircd.sendRaw(nick, `:${nick}!u@h ACCOUNT acct`);
      await until(() => joins.length === 1, 5000, 'rejoin sent');
      expect(joins).toEqual(['#reg']);
    } finally {
      ircd.hold = null;
      conn.dispose();
    }
  });

  it('is joined again on the next socket too, which logs in for itself', async () => {
    const { conn, nick, joins, raw } = await connect(['#reg']);
    try {
      raw(`900 ${nick} ${nick}!u@h acct :You are now logged in as acct`);
      const registrations = ircd.registrations.length;
      ircd.drop(nick, false);
      await until(
        () => ircd.registrations.length > registrations && conn.state === 'connected',
        20000,
        're-registered on a new socket',
      );
      const now = ircd.registrations.at(-1)!.nick;
      const again = (line: string) => ircd.sendRaw(now, `:fake.server ${line}`);
      again(`477 ${now} #reg :You need a registered nick to join that channel.`);
      again(`900 ${now} ${now}!u@h acct :You are now logged in as acct`);
      await until(() => joins.includes('#reg'), 5000, 'rejoin sent on the new socket');
      expect(joins).toEqual(['#reg']);
    } finally {
      ircd.hold = null;
      conn.dispose();
    }
  }, 30000);

  it('is joined again on our own MODE +r, where that is all the network says', async () => {
    const { conn, nick, joins, raw, settle } = await connect(
      ['#reg', '#also', '#third'],
      undefined,
      plainIrcd,
    );
    try {
      raw(`477 ${nick} #reg :You need a registered nick to join that channel.`);
      plainIrcd.sendRaw(nick, `:${nick}!u@h MODE ${nick} :+r`);
      await until(() => joins.length === 1, 5000, 'rejoin sent');
      expect(joins).toEqual(['#reg']);

      // +r taken away and given back (a nick change and back). A channel
      // refused in between is joined on the next +r; one already asked for on
      // this socket is not asked for again.
      plainIrcd.sendRaw(nick, `:${nick}!u@h MODE ${nick} :-r`);
      raw(`477 ${nick} #reg :You need a registered nick to join that channel.`);
      raw(`477 ${nick} #also :You need a registered nick to join that channel.`);
      plainIrcd.sendRaw(nick, `:${nick}!u@h MODE ${nick} :+r`);
      await until(() => joins.length === 2, 5000, 'second rejoin sent');
      expect(joins).toEqual(['#reg', '#also']);

      // While +r stands, a refusal is the network's answer.
      raw(`477 ${nick} #third :You need a registered nick to join that channel.`);
      plainIrcd.sendRaw(nick, `:${nick}!u@h MODE ${nick} :+r`);
      await settle();
      expect(joins).toEqual(['#reg', '#also']);
    } finally {
      plainIrcd.hold = null;
      conn.dispose();
    }
  });

  it('is not joined on +r where the network has ACCOUNT to say it with', async () => {
    const { conn, nick, joins, raw, settle } = await connect(['#reg']);
    try {
      raw(`477 ${nick} #reg :You need a registered nick to join that channel.`);
      ircd.sendRaw(nick, `:${nick}!u@h MODE ${nick} :+r`);
      await settle();
      expect(joins).toEqual([]);
    } finally {
      ircd.hold = null;
      conn.dispose();
    }
  });

  it('covers a channel that lets us in by account, and keeps its autojoin meanwhile', async () => {
    const { conn, nick, network, joins, raw, settle } = await connect(['#invex', '#banned']);
    try {
      raw(`473 ${nick} #invex :Cannot join channel (+i)`);
      raw(`474 ${nick} #banned :Cannot join channel (+b)`);
      await settle();
      expect(isAutojoin(userId, network.id, '#invex')).toBe(true);

      raw(`900 ${nick} ${nick}!u@h acct :You are now logged in as acct`);
      // One line for both, as the reconnect's rejoin sends them.
      await until(() => joins.length === 1, 5000, 'rejoin sent');
      expect(joins[0].split(',').toSorted()).toEqual(['#banned', '#invex']);
    } finally {
      ircd.hold = null;
      conn.dispose();
    }
  });

  it('leaves alone a channel that is not an autojoin; a login typed by hand counts', async () => {
    const typed = await connect([]);
    try {
      // /join #new, refused: the user's to retry.
      typed.raw(`477 ${typed.nick} #new :You need a registered nick to join that channel.`);
      typed.raw(`900 ${typed.nick} ${typed.nick}!u@h acct :You are now logged in as acct`);
      await typed.settle();
      expect(typed.joins).toEqual([]);
    } finally {
      ircd.hold = null;
      typed.conn.dispose();
    }
    const plain = await connect(['#reg'], '');
    try {
      plain.raw(`477 ${plain.nick} #reg :You need a registered nick to join that channel.`);
      plain.raw(`900 ${plain.nick} ${plain.nick}!u@h acct :You are now logged in as acct`);
      await until(() => plain.joins.length === 1, 5000, 'rejoin sent');
      expect(plain.joins).toEqual(['#reg']);
    } finally {
      ircd.hold = null;
      plain.conn.dispose();
    }
  });
});
