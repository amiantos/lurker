// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// FiSH (#1607) for an IRC client attached to the bouncer. The client needs no
// FiSH of its own: it sets a key with a command Lurker runs (and never hands
// to the network), what it sends there goes out encrypted, and what arrives
// reaches it as the text it says.
//
// Against a real IrcConnection on the fake ircd, with the real bouncer in front.

import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach } from 'vitest';
import { setupTestDb } from '../../test-utils/testApp.js';
import { FakeIrcd } from '../../test-utils/fakeIrcd.js';
import { until } from '../../test-utils/until.js';

const ctx = setupTestDb('services-bouncer-fish');

let harnessMod: typeof import('../../test-utils/bouncerHarness.js');
let bouncerMod: typeof import('./bouncer.js');
let ircManager: typeof import('../irc/ircManager.js').default;
let users: typeof import('../../db/users.js');
let networks: typeof import('../../db/networks.js');
let fishKeys: typeof import('../../db/fishKeys.js');
let codec: typeof import('../fish/codec.js');
let hashPassword: typeof import('../auth/password.js').hashPassword;
let harness: import('../../test-utils/bouncerHarness.js').Harness;
let ircd: FakeIrcd;

beforeAll(async () => {
  process.env.LURKER_BOUNCER_ENABLED = 'true';
  harnessMod = await import('../../test-utils/bouncerHarness.js');
  bouncerMod = await import('./bouncer.js');
  ircManager = (await import('../irc/ircManager.js')).default;
  await import('../ws/wsHub.js');
  users = await import('../../db/users.js');
  networks = await import('../../db/networks.js');
  fishKeys = await import('../../db/fishKeys.js');
  codec = await import('../fish/codec.js');
  ({ hashPassword } = await import('../auth/password.js'));
  ircd = await FakeIrcd.start({});
  harness = await harnessMod.startHarness();
});

afterAll(async () => {
  harness.stop();
  await ircd.close();
  ctx.cleanup();
});

beforeEach(() => {
  bouncerMod.resetAuthThrottle();
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

type Client = Awaited<ReturnType<import('../../test-utils/bouncerHarness.js').Harness['connect']>>;

const PASSWORD = 'hunter2hunter2';
const NUL = String.fromCharCode(0);
let seq = 0;

async function seed() {
  seq += 1;
  const user = users.createUser(`bfish_${seq}`);
  users.setPasswordHash(user.id, hashPassword(PASSWORD));
  const nick = `bfish${seq}`;
  const network = networks.createNetwork(user.id, {
    name: 'neta',
    host: '127.0.0.1',
    port: ircd.port,
    tls: false,
    nick,
    autoconnect: false,
  } as Parameters<typeof networks.createNetwork>[1])!;
  const conn = ircManager.startNetwork(user.id, network.id)!;
  cleanups.push(() => {
    conn.dispose();
    ircManager.connectionsForUser(user.id).delete(network.id);
  });
  await until(() => conn.state === 'connected', 5000, 'connected');
  ircManager.joinChannel(user.id, network.id, '#room');
  await until(() => conn.isChannelJoined('#room'), 5000, 'joined');
  return { userId: user.id, username: user.username, nick, networkId: network.id };
}

async function attach(username: string): Promise<Client> {
  const c = await harness.connect();
  cleanups.push(() => c.close());
  c.send('CAP LS 302');
  await c.waitFor((l) => l.includes('CAP') && l.includes('LS'));
  c.send('NICK client');
  c.send('USER client 0 * :client');
  c.send('CAP REQ :sasl');
  await c.waitFor((l) => l.includes('ACK'));
  c.send('AUTHENTICATE PLAIN');
  await c.waitFor((l) => l === 'AUTHENTICATE +');
  const login = Buffer.from(['', `${username}/neta`, PASSWORD].join(NUL)).toString('base64');
  c.send(`AUTHENTICATE ${login}`);
  await c.waitForCommand('903');
  c.send('CAP END');
  await c.waitForCommand('422');
  return c;
}

const sentUpstream = (nick: string) => ircd.clients.filter((c) => c.nick === nick).at(-1)!.sent;

describe('FiSH through the bouncer', () => {
  it('a client sets a key with a command Lurker runs, and the network never sees', async () => {
    const acct = await seed();
    const c = await attach(acct.username);

    c.send('SETKEY #room s3kr1tkey');
    await c.waitFor((l) => l.includes('NOTICE') && l.includes('FiSH key set for #room'));
    expect(fishKeys.getFishKey(acct.userId, acct.networkId, '#room')).toMatchObject({
      key: 's3kr1tkey',
      mode: 'cbc',
    });

    c.send('SHOWKEY #room');
    await c.waitFor((l) => l.includes('cbc:s3kr1tkey'));
    // No name to fall back on from an IRC client: it says how.
    c.send('SETKEY onlyoneword');
    await c.waitFor((l) => l.includes('usage: /setkey <#chan|nick> <key>'));

    c.send('DELKEY #room');
    await c.waitFor((l) => l.includes('FiSH key removed for #room'));
    expect(fishKeys.getFishKey(acct.userId, acct.networkId, '#room')).toBeNull();

    // A round trip, so anything relayed upstream has landed.
    c.send('NAMES #probe-fish');
    await c.waitFor((l) => l.includes(' 366 ') && l.includes('#probe-fish'));
    const upstream = sentUpstream(acct.nick).join('\n');
    // The log does hold what this client's lines became upstream.
    expect(upstream).toContain('NAMES #probe-fish');
    expect(upstream).not.toMatch(/SETKEY|SHOWKEY|DELKEY|s3kr1tkey|onlyoneword/i);
  });

  it('what the client sends is encrypted, and what arrives reaches it as text', async () => {
    const acct = await seed();
    const c = await attach(acct.username);
    c.send('SETKEY #room s3kr1tkey');
    await c.waitFor((l) => l.includes('FiSH key set for #room'));

    c.send('PRIVMSG #room :hello from a plain client');
    await until(
      () => sentUpstream(acct.nick).some((l) => l.startsWith('PRIVMSG #room :+OK ')),
      5000,
      'encrypted line upstream',
    );
    const line = sentUpstream(acct.nick).find((l) => l.startsWith('PRIVMSG #room :'))!;
    expect(line).not.toContain('hello from a plain client');
    const body = codec.fishBody(line.slice('PRIVMSG #room :'.length))!;
    expect(codec.decryptFish('s3kr1tkey', body)?.text).toBe('hello from a plain client');

    ircd.sendRaw(
      acct.nick,
      `:peer!p@h PRIVMSG #room :${codec.encryptFish('s3kr1tkey', 'ecb', 'hi back')}`,
    );
    const got = await c.waitFor((l) => l.includes('PRIVMSG #room') && l.includes('peer!'));
    expect(got).toContain(':hi back');
    expect(got).not.toContain('+OK');
  });
});
