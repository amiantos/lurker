// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A netsplit nick collision forces one client to its UID ("042AAEL37"). irc-framework
// refuses to store a nick that begins with a digit, so its `user.nick` stays stale.
// The tests emit on the client, which skips command_handler where the framework's nick
// listener lives, so they exercise only Lurker's handler.

import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll } from 'vitest';

import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';
import { IrcConnection } from './irc/ircConnection.js';

beforeAll(() => {
  createUser('collide');
  createNetwork(1, { name: 'n', host: 'h', port: 6697, tls: true, nick: 'amiantos|sh' });
});

function makeConn() {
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
      nick: 'amiantos|sh',
      username: null,
      realname: null,
      server_password: null,
      autoconnect: 1,
      sasl_account: null,
      sasl_password: null,
      connect_commands: null,
      position: 0,
      casemapping: null,
      created_at: new Date().toISOString(),
    } as never,
    onEvent: () => {},
  });
  const published: Array<Record<string, unknown>> = [];
  conn.publish = (e: Record<string, unknown>) => {
    published.push(e);
    return undefined;
  };
  conn.client.user.nick = 'amiantos|sh';
  return { conn, published };
}

const ownNicks = (published: Array<Record<string, unknown>>) =>
  published.filter((e) => e.type === 'own-nick').map((e) => e.nick);

describe('a nick collision forced to a UID', () => {
  it('follows us to the UID and back to a real nick', () => {
    const { conn, published } = makeConn();
    expect(conn.currentNick).toBe('amiantos|sh');

    conn.client.emit('nick', { nick: 'amiantos|sh', new_nick: '042AAEL37' });
    expect(conn.currentNick).toBe('042AAEL37');

    // The framework's user.nick is stale here, so the old nick matches only conn.currentNick.
    conn.client.emit('nick', { nick: '042AAEL37', new_nick: 'amiantos|sh1' });
    expect(conn.currentNick).toBe('amiantos|sh1');
    expect(ownNicks(published)).toEqual(['042AAEL37', 'amiantos|sh1']);
  });

  // ircManager attributes a self-message with `client.user.nick`; a stale one misnames own lines.
  it('repairs the framework copy once we hold a usable nick again', () => {
    const { conn } = makeConn();
    conn.client.emit('nick', { nick: 'amiantos|sh', new_nick: '042AAEL37' });
    // The repair never writes a UID to user.nick, mirroring irc-framework's rule.
    expect(conn.client.user.nick).toBe('amiantos|sh');

    conn.client.emit('nick', { nick: '042AAEL37', new_nick: 'amiantos|sh1' });
    expect(conn.client.user.nick).toBe('amiantos|sh1');
  });

  it('survives being saved twice without getting stuck', () => {
    const { conn } = makeConn();
    conn.client.emit('nick', { nick: 'amiantos|sh', new_nick: '042AAEL37' });
    conn.client.emit('nick', { nick: '042AAEL37', new_nick: '042BBEM48' });
    conn.client.emit('nick', { nick: '042BBEM48', new_nick: 'amiantos|sh' });
    expect(conn.currentNick).toBe('amiantos|sh');
  });

  it('still does not treat a stranger as us', () => {
    const { conn, published } = makeConn();
    conn.client.emit('nick', { nick: 'someoneelse', new_nick: 'someoneelse2' });
    expect(conn.currentNick).toBe('amiantos|sh');
    expect(ownNicks(published)).toEqual([]);
  });

  // While on a UID, the framework's user.nick still names the old nick, which is
  // free for a stranger to take; keying off it would adopt their rename.
  it('does not follow a stranger who took our old nick while we were saved', () => {
    const { conn, published } = makeConn();
    conn.client.emit('nick', { nick: 'amiantos|sh', new_nick: '042AAEL37' });
    expect(conn.client.user.nick).toBe('amiantos|sh'); // stale, and now unowned

    conn.client.emit('nick', { nick: 'amiantos|sh', new_nick: 'mallory' });
    expect(conn.currentNick).toBe('042AAEL37');
    expect(ownNicks(published)).toEqual(['042AAEL37']);
  });
});
