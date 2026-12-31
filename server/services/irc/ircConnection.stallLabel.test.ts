// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A connection's incoming lines and listeners are timed for the stall line
// (services/syncWork.ts), with the network owner's id.

// MUST be first: redirects DATABASE_PATH before anything opens the db.
import '../../test-utils/isolateDb.js';
import { describe, it, expect, afterEach } from 'vitest';
import { createUser } from '../../db/users.js';
import { createNetwork } from '../../db/networks.js';
import { IrcConnection } from './ircConnection.js';
import { probeIrcWorkForTests } from '../syncWork.js';
import { FakeIrcd } from '../../test-utils/fakeIrcd.js';
import { until } from '../../test-utils/until.js';

describe('stall-line timing of a connection', () => {
  let ircd: FakeIrcd | null = null;
  let conn: IrcConnection | null = null;

  afterEach(async () => {
    probeIrcWorkForTests(null);
    conn?.dispose();
    conn = null;
    await ircd?.close();
    ircd = null;
  });

  it('times each line whole, its listeners inside it, and the socket close', async () => {
    const seen: Array<{ kind: string; name: string; userId: number }> = [];
    probeIrcWorkForTests((kind, name, userId) => seen.push({ kind, name, userId }));
    ircd = await FakeIrcd.start();
    const userId = createUser('stall-label').id;
    const network = createNetwork(userId, {
      name: 'stall',
      host: '127.0.0.1',
      port: ircd.port,
      tls: false,
      nick: 'stall',
      autoconnect: false,
    })!;
    conn = new IrcConnection({ network, onEvent: () => {} });
    conn.connect();
    await until(() => conn!.state === 'connected', 5000, 'connected');
    await ircd.waitForRegistration('stall');

    seen.length = 0;
    ircd.sendRaw('stall', ':oper!o@staff.example WALLOPS :hello');
    await until(() => seen.some((s) => s.name === 'wallops'), 5000, 'the wallops listener');
    const line = seen.findIndex((s) => s.kind === 'line');
    const raw = seen.findIndex((s) => s.kind === 'event' && s.name === 'raw');
    expect(line).toBeGreaterThanOrEqual(0);
    expect(raw).toBeGreaterThan(line);
    expect(seen.every((s) => s.userId === userId)).toBe(true);

    seen.length = 0;
    await ircd.close();
    ircd = null;
    await until(() => seen.some((s) => s.name === 'socket close'), 5000, 'the socket close');
  });
});
