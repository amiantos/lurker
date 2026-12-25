// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// With the `chghost` cap the server stops sending the fake QUIT/rejoin pair for
// a host change, so a third party's CHGHOST has to fan out to every shared
// channel and update the nicklist (#591).

// Must be first: redirects DATABASE_PATH before the imports below open the real database.
import '../test-utils/isolateDb.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { IrcConnection } from './irc/ircConnection.js';
import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';

beforeAll(() => {
  createUser('chghost-alice'); // id 1
  createNetwork(1, { name: 'n', host: 'h', port: 6697, tls: true, nick: 'alice' }); // network id 1
});

function makeConn(): IrcConnection {
  return new IrcConnection({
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
}

type Ev = Record<string, unknown>;

function harness() {
  const conn = makeConn();
  const publish = vi.fn<(event: Ev) => void>();
  conn.publish = publish as unknown as IrcConnection['publish'];
  conn.client.user.nick = 'alice';
  const of = (type: string) => publish.mock.calls.map((c) => c[0]).filter((e) => e.type === type);
  const memberIn = (channel: string, nick: string) =>
    conn.channels.get(channel.toLowerCase())?.members.get(nick.toLowerCase());
  // Another nick's JOIN only registers for a channel alice is in, so hers goes
  // first (#908).
  const join = (channel: string, nick: string, extra: Ev = {}) => {
    if (nick !== 'alice' && !conn.isChannelJoined(channel)) {
      conn.client.emit('join', { channel, nick: 'alice', ident: 'alice', hostname: 'self.host' });
    }
    conn.client.emit('join', {
      channel,
      nick,
      ident: 'ident',
      hostname: 'old.host',
      ...extra,
    });
  };
  return { conn, publish, of, memberIn, join };
}

describe('chghost fan-out (#591)', () => {
  it('publishes one line per shared channel and updates the stored mask', () => {
    const { conn, of, memberIn, join } = harness();
    join('#one', 'bob');
    join('#two', 'bob');
    join('#three', 'carol'); // bob absent

    conn.client.emit('user updated', {
      nick: 'bob',
      ident: 'ident',
      hostname: 'old.host',
      new_ident: 'newident',
      new_hostname: 'user/bob',
    });

    const lines = of('chghost');
    expect(lines.map((l) => l.target).sort()).toEqual(['#one', '#two']);
    expect(lines[0]).toMatchObject({
      nick: 'bob',
      newIdent: 'newident',
      newHost: 'user/bob',
      // The old mask; the new one is the body of the line.
      userhost: 'bob!ident@old.host',
    });

    expect(memberIn('#one', 'bob')).toMatchObject({ user: 'newident', host: 'user/bob' });
    expect(memberIn('#two', 'bob')).toMatchObject({ user: 'newident', host: 'user/bob' });
    expect(memberIn('#three', 'carol')).toMatchObject({ host: 'old.host' });
  });

  it('emits a member-update alongside each line so the nicklist patches live', () => {
    const { conn, of, join } = harness();
    join('#one', 'bob');
    conn.client.emit('user updated', {
      nick: 'bob',
      ident: 'ident',
      hostname: 'old.host',
      new_hostname: 'user/bob',
    });
    const patches = of('member-update');
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({
      target: '#one',
      member: { nick: 'bob', host: 'user/bob' },
    });
  });

  it('carries the unchanged half forward when CHGHOST only moves one', () => {
    const { conn, of, memberIn, join } = harness();
    join('#one', 'bob');
    conn.client.emit('user updated', {
      nick: 'bob',
      ident: 'ident',
      hostname: 'old.host',
      new_hostname: 'user/bob',
    });
    expect(of('chghost')[0]).toMatchObject({ newIdent: 'ident', newHost: 'user/bob' });
    expect(memberIn('#one', 'bob')).toMatchObject({ user: 'ident', host: 'user/bob' });
  });

  it('keeps the server-buffer line for your own host change, and still fans out', () => {
    const { conn, of, join } = harness();
    join('#one', 'alice');
    conn.client.emit('user updated', {
      nick: 'alice',
      ident: 'ident',
      hostname: 'old.host',
      new_ident: 'newident',
      new_hostname: 'user/alice',
    });
    expect(of('motd').map((e) => e.text)).toContain('Your hostmask: newident@user/alice');
    expect(of('chghost').map((e) => e.target)).toEqual(['#one']);
  });

  it('keeps the old half of the mask rather than publishing an empty one', () => {
    const { conn, of, memberIn, join } = harness();
    // bob's ident is unknown (NAMES-derived, no JOIN of his seen). A NAMES reply
    // only fills a channel alice is in, so her JOIN comes first (#908).
    join('#one', 'alice');
    conn.client.emit('userlist', {
      channel: '#one',
      users: [
        { nick: 'alice', modes: [] },
        { nick: 'bob', modes: [] },
      ],
    });
    conn.client.emit('user updated', {
      nick: 'bob',
      hostname: '',
      new_hostname: 'user/bob',
    });
    expect(of('chghost')[0]).toMatchObject({ newIdent: '', newHost: 'user/bob' });
    expect(memberIn('#one', 'bob')?.host).toBe('user/bob');
  });

  it('ignores SETNAME, which rides the same event', () => {
    const { conn, of, join } = harness();
    join('#one', 'bob');
    // A realname change carries neither new_ident nor new_hostname.
    conn.client.emit('user updated', { nick: 'bob', ident: 'ident', hostname: 'old.host' });
    expect(of('chghost')).toHaveLength(0);
    expect(of('member-update')).toHaveLength(0);
  });
});

describe('extended-join / account-notify (#508)', () => {
  it('records the account from an extended JOIN', () => {
    const { memberIn, join } = harness();
    join('#one', 'bob', { account: 'bobaccount' });
    expect(memberIn('#one', 'bob')?.account).toBe('bobaccount');
  });

  it('puts the account on the join event so the join line can show it', () => {
    const { of, join } = harness();
    join('#one', 'bob', { account: 'bobaccount' });
    expect(of('join').find((e) => e.nick === 'bob')).toMatchObject({
      nick: 'bob',
      account: 'bobaccount',
    });
  });

  it('omits account from the join event when there is nothing to show', () => {
    const { of, join } = harness();
    join('#one', 'bob', { account: false }); // logged out
    join('#two', 'carol'); // cap not enabled
    // Keeps a null off the persisted `extra` JSON of every join row.
    for (const e of of('join')) expect(e).not.toHaveProperty('account');
  });

  it('distinguishes logged-out from never-learned', () => {
    const { memberIn, join } = harness();
    // irc-framework gives `false` for the `*` sentinel.
    join('#one', 'bob', { account: false });
    expect(memberIn('#one', 'bob')?.account).toBeNull();
    // irc-framework omits the key when the cap is off. Only undefined, not
    // null, may be backfilled.
    join('#one', 'carol');
    expect(memberIn('#one', 'carol')?.account).toBeUndefined();
  });

  it('updates the account on ACCOUNT without rendering a line', () => {
    const { conn, of, memberIn, join } = harness();
    join('#one', 'bob');
    join('#two', 'bob');
    conn.client.emit('account', { nick: 'bob', account: 'bobaccount' });

    expect(memberIn('#one', 'bob')?.account).toBe('bobaccount');
    expect(memberIn('#two', 'bob')?.account).toBe('bobaccount');
    // On Libera an identify fires ACCOUNT and CHGHOST back to back, so a line
    // here would double every identify.
    expect(of('account')).toHaveLength(0);
    expect(of('chghost')).toHaveLength(0);
    expect(
      of('member-update')
        .map((e) => e.target)
        .sort(),
    ).toEqual(['#one', '#two']);
  });

  it('records a logout', () => {
    const { conn, memberIn, join } = harness();
    join('#one', 'bob', { account: 'bobaccount' });
    conn.client.emit('account', { nick: 'bob', account: false });
    expect(memberIn('#one', 'bob')?.account).toBeNull();
  });

  it('preserves a known account across a nick change', () => {
    const { conn, memberIn, join } = harness();
    join('#one', 'bob', { account: 'bobaccount' });
    // account-notify fires only when the account changes, so nothing would
    // re-teach it after a nick change.
    conn.client.emit('nick', { nick: 'bob', new_nick: 'bob_' });
    expect(memberIn('#one', 'bob_')?.account).toBe('bobaccount');
  });

  it('preserves a known account across a NAMES rebuild', () => {
    const { conn, memberIn, join } = harness();
    join('#one', 'bob', { account: 'bobaccount' });
    // NAMES never carries an account.
    conn.client.emit('userlist', {
      channel: '#one',
      users: [{ nick: 'bob', modes: [] }],
    });
    expect(memberIn('#one', 'bob')?.account).toBe('bobaccount');
  });
});
