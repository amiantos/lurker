// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A quit the user asked for leaves its own record (#1510): our quit line in
// every joined channel and a "Disconnected from…" line in the server buffer,
// written by Lurker. What the network says back (its echo of our QUIT, its
// closing ERROR) differs by ircd and never arrives in engine mode, so it is
// dropped as a second copy.

// MUST be first: points DATABASE_PATH at a throwaway file before the imports
// below open the database.
import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { IrcConnection } from './irc/ircConnection.js';
import { createUser } from '../db/users.js';
import { createNetwork, getNetwork } from '../db/networks.js';

let userId: number;
beforeAll(() => {
  userId = createUser('ownquit-test').id;
});

let seq = 0;
function makeConn() {
  const network = createNetwork(userId, {
    name: `q${++seq}`,
    host: 'irc.example.test',
    port: 6697,
    tls: 1,
    trusted_certificates: 1,
    nick: 'nick',
    username: null,
    realname: null,
    server_password: null,
    autoconnect: 0,
    sasl_account: null,
    sasl_password: null,
    connect_commands: null,
  })!;
  const conn = new IrcConnection({
    network: getNetwork(network.id, userId)!,
    onEvent: () => {},
  });
  conn.client.raw = vi.fn<(line: string) => void>();
  conn.client.quit = vi.fn<(message?: string) => void>();
  conn.publish = vi.fn<(event: Record<string, unknown>) => void>();
  conn.logNet = vi.fn<(text: string) => void>();
  conn.currentNick = 'nick';
  conn.state = 'connected';
  const read = (line: string) => conn.client.connection.addReadBuffer(line);
  read(':nick!n@example.test JOIN #one');
  read(':nick!n@example.test JOIN #two');
  vi.mocked(conn.publish).mockClear();
  const lines = () =>
    vi
      .mocked(conn.publish)
      .mock.calls.map(([e]) => e)
      .filter((e) => e.type === 'quit' || e.type === 'notice' || e.type === 'error')
      .map((e) => `${e.type} ${e.target} ${e.nick ?? ''} ${e.text}`);
  return { conn, read, lines };
}

const OURS = [
  'quit #one nick Quit: gone fishing',
  'quit #two nick Quit: gone fishing',
  'notice :server:ID lurker Disconnected from irc.example.test:6697 (Quit: gone fishing)',
];

describe('a quit the user asked for', () => {
  it('writes our quit in each channel and a line in the server buffer', () => {
    const { conn, lines } = makeConn();
    conn.disconnect('gone fishing', { userAsked: true });
    expect(lines().map((l) => l.replace(/:server:\d+/, ':server:ID'))).toEqual(OURS);
    expect(conn.client.quit).toHaveBeenCalledWith('gone fishing');
    // Marked as ours: an ignore rule matching our own nick must not hide it.
    const quits = vi
      .mocked(conn.publish)
      .mock.calls.map(([e]) => e)
      .filter((e) => e.type === 'quit');
    expect(quits.every((e) => e.self === true)).toBe(true);
  });

  it('drops the network’s echo of our QUIT and its closing ERROR', () => {
    const { conn, read, lines } = makeConn();
    conn.disconnect('gone fishing', { userAsked: true });
    read(':nick!n@example.test QUIT :Quit: gone fishing');
    read('ERROR :Closing Link: example.test (Quit: gone fishing)');
    expect(lines()).toHaveLength(OURS.length);
  });

  it('still shows somebody else’s quit while ours is on its way out', () => {
    const { conn, read, lines } = makeConn();
    read(':pal!p@example.test JOIN #one');
    conn.disconnect('gone fishing', { userAsked: true });
    read(':pal!p@example.test QUIT :later');
    expect(lines()).toContain('quit #one pal later');
  });

  // A Reconnect is a quit and a join; the manager announces it before the
  // dispose that lets nothing more be written (restartNetwork).
  it('writes the same lines for a reconnect, and nothing once disconnected', () => {
    const { conn, lines } = makeConn();
    conn.announceOwnQuit('reconnecting');
    expect(lines()).toHaveLength(OURS.length);
    expect(lines()[0]).toBe('quit #one nick Quit: reconnecting');
    conn.state = 'disconnected';
    conn.announceOwnQuit('reconnecting');
    expect(lines()).toHaveLength(OURS.length);
  });

  it('writes nothing for a pause or a shutdown, which nobody asked for', () => {
    const { conn, read, lines } = makeConn();
    conn.disconnect();
    expect(lines()).toEqual([]);
    // And then the network's own lines are the only record, as before.
    read('ERROR :Closing Link: example.test (Quit: Lurker)');
    expect(lines().some((l) => l.startsWith('error '))).toBe(true);
  });
});
