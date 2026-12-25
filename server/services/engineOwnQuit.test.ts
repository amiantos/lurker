// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A quit the user asked for, through the engine (#1510): the lines are
// Lurker's own, written before the QUIT goes, so they are there whatever the
// engine relays of the network's goodbye. (ownQuit.test.ts covers a direct
// socket.)

// MUST be first: redirects DATABASE_PATH before anything opens the db.
import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import db from '../db/index.js';
import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';
import { IrcConnection } from './irc/ircConnection.js';
import { startEngineHarness } from '../test-utils/engineHarness.js';
import type { EngineHarness } from '../test-utils/engineHarness.js';

let harness: EngineHarness;
let userId: number;

beforeAll(async () => {
  harness = await startEngineHarness({ secret: 'own-quit-secret' });
  userId = createUser('engine-own-quit').id;
});
afterAll(async () => {
  await harness.stop();
});

describe('a quit the user asked for, in engine mode', () => {
  it('leaves our quit in the channel and one line in the server buffer', async () => {
    const net = createNetwork(userId, {
      name: 'quitter',
      host: '127.0.0.1',
      port: harness.ircd.port,
      tls: 0,
      nick: 'quitter',
      autoconnect: 0,
    })!;
    const conn = new IrcConnection({ network: net, onEvent: () => {} });
    conn.connect();
    await harness.until(() => conn.state === 'connected' && !conn.catchingUp, 5000, 'connected');
    conn.raw('JOIN #one');
    await harness.until(() => conn.channels.has('#one'), 5000, 'joined #one');

    conn.disconnect('gone fishing', { userAsked: true });
    await harness.until(() => conn.state === 'disconnected', 5000, 'disconnected');

    const rows = db
      .prepare(
        `SELECT target, type, nick, text FROM messages
          WHERE network_id = ? AND type IN ('quit', 'notice', 'error') ORDER BY id`,
      )
      .all(net.id) as { target: string; type: string; nick: string | null; text: string }[];
    const said = rows.filter((r) => r.type === 'quit' || /Disconnected|Quit|Closing/.test(r.text));
    expect(said.map((r) => `${r.type} ${r.nick ?? ''} ${r.text}`)).toEqual([
      'quit quitter Quit: gone fishing',
      `notice lurker Disconnected from 127.0.0.1:${harness.ircd.port} (Quit: gone fishing)`,
    ]);
  });
});
