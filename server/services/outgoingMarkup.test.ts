// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Typed markup is rewritten on the server, for a send that asks (#1610). What
// reaches the network for each `markup` level, through the verbs every client
// sends by, against a real IrcConnection on the fake ircd. The parser's own
// cases are in shared/formatMarkup.test.ts.

import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { ircLineParser } from 'irc-framework';
import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';
import { FakeIrcd } from '../test-utils/fakeIrcd.js';
import { until } from '../test-utils/until.js';
import { callVerb } from './verbRegistry.js';
import './verbs/index.js';

const B = '\x02';
const I = '\x1D';
const SPOILER = '\x0314,14';
const END = '\x03';

let ircManager: typeof import('./irc/ircManager.js').default;
let ircd: FakeIrcd;
let userId: number;
let networkId: number;
// Our own nick is the one member of #room, and it has underscores in it.
const NICK = '_mark_';

const cleanups: Array<() => void> = [];

beforeAll(async () => {
  ircManager = (await import('./irc/ircManager.js')).default;
  ircd = await FakeIrcd.start({});
  userId = createUser('outgoing-markup').id;
  const network = createNetwork(userId, {
    name: 'markup',
    host: '127.0.0.1',
    port: ircd.port,
    tls: false,
    nick: NICK,
    autoconnect: false,
  })!;
  networkId = network.id;
  const conn = ircManager.startNetwork(userId, networkId)!;
  cleanups.push(() => {
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(networkId);
  });
  await until(() => conn.state === 'connected', 5000, 'connected');
  ircManager.joinChannel(userId, networkId, '#room');
  await until(() => conn.isChannelJoined('#room'), 5000, 'joined #room');
});

afterAll(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await ircd.close();
});

afterEach(() => {
  ircd.client(NICK)!.sent.length = 0;
});

const ctx = () => ({ userId, scope: 'read-write', transport: 'ws' });

// Send through a verb, and the text of the one line it put on the wire.
async function wire(
  verb: 'send_message' | 'send_action' | 'send_notice',
  target: string,
  text: string,
  markup?: string,
): Promise<string> {
  const command = verb === 'send_notice' ? 'NOTICE' : 'PRIVMSG';
  const lines = () =>
    ircd
      .client(NICK)!
      .sent.map((l) => ircLineParser(l))
      .filter((m) => m?.command === command && m.params[0] === target)
      .map((m) => m!.params[1] ?? '');
  expect(callVerb(verb, ctx(), { networkId, target, text, ...(markup ? { markup } : {}) })).toEqual(
    { ok: true },
  );
  await until(() => lines().length > 0, 5000, `a ${command} to ${target}`);
  return lines()[0];
}

describe('markup on a send', () => {
  const TEXT = '*a* $bb$b ||c||';

  // An MCP caller, an app build that hides its own spoilers, a bouncer client.
  it('sends the text exactly as given when nothing is asked', async () => {
    expect(await wire('send_message', '#room', TEXT)).toBe(TEXT);
  });

  it.each([
    ['spoiler', `*a* $bb$b ${SPOILER}c${END}`],
    ['markdown', `${I}a${I} $bb$b ${SPOILER}c${END}`],
    ['all', `${I}a${I} ${B}b${B} ${SPOILER}c${END}`],
  ])('reads what "%s" asks for', async (markup, expected) => {
    expect(await wire('send_message', '#room', TEXT, markup)).toBe(expected);
  });

  it('reads an action and a notice the same way', async () => {
    expect(await wire('send_action', '#room', '*waves*', 'markdown')).toBe(
      `\x01ACTION ${I}waves${I}\x01`,
    );
    expect(await wire('send_notice', '#room', '**hey**', 'markdown')).toBe(`${B}hey${B}`);
  });

  // The body is usually a password.
  it.each(['spoiler', 'markdown', 'all'])(
    'never rewrites what goes to services, asked "%s" or not',
    async (markup) => {
      const text = 'identify *Hunter_2* pa$sword a||b||c';
      expect(await wire('send_message', 'NickServ', text, markup)).toBe(text);
    },
  );

  // A service is also addressed as nick@server, and a bouncer's modules as *name.
  it.each(['Q@CServe.quakenet.org', 'x@channels.undernet.org', '*status', 'bob,NickServ'])(
    'never rewrites what goes to %s',
    async (target) => {
      const text = 'AUTH user _hunter2_ pa$board_';
      expect(await wire('send_message', target, text, 'all')).toBe(text);
    },
  );

  it("guards the channel's nicks in a message to part of it", async () => {
    expect(await wire('send_message', '@#room', `thanks ${NICK} *really*`, 'markdown')).toBe(
      `thanks ${NICK} ${I}really${I}`,
    );
  });

  it('leaves the nicks in the channel as typed', async () => {
    expect(await wire('send_message', '#room', `thanks ${NICK} *really*`, 'markdown')).toBe(
      `thanks ${NICK} ${I}really${I}`,
    );
  });

  it('leaves the nick a DM is to as typed', async () => {
    expect(await wire('send_message', '_bob_', 'hi _bob_ *there*', 'markdown')).toBe(
      `hi _bob_ ${I}there${I}`,
    );
  });

  it('takes a level it does not know as no ask at all', async () => {
    expect(() =>
      callVerb('send_message', ctx(), { networkId, target: '#room', text: TEXT, markup: 'html' }),
    ).not.toThrow();
  });
});
