// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The bouncer replays the saved registration burst to a client attaching
// mid-session. Servers re-send 005 while connected: solanum sends its whole
// ISUPPORT again after every VERSION reply.

// Must be first: redirects DATABASE_PATH before anything opens the db.
import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';
import { FakeIrcd } from '../test-utils/fakeIrcd.js';
import { until } from '../test-utils/until.js';

let IrcConnection: typeof import('./irc/ircConnection.js').IrcConnection;
let ircd: FakeIrcd;
let userId: number;

beforeAll(async () => {
  ({ IrcConnection } = await import('./irc/ircConnection.js'));
  ircd = await FakeIrcd.start({});
  userId = createUser('reg-burst').id;
});

afterAll(async () => {
  await ircd.close();
});

const isupport = (tokens: string) =>
  `:irc.example.test 005 burst ${tokens} :are supported by this server`;

describe('the saved registration burst', () => {
  it('keeps a later 005 once, however often the server repeats it', async () => {
    const network = createNetwork(userId, {
      name: 'burst',
      host: '127.0.0.1',
      port: ircd.port,
      tls: false,
      nick: 'burst',
      autoconnect: false,
    })!;
    const conn = new IrcConnection({ network, onEvent: () => {} });
    conn.connect();
    try {
      await until(() => conn.state === 'connected', 5000, 'connected');

      // 'connected' is 001: the rest of the burst is still arriving, so counting
      // here races it (PR #956). Delivery is in order, so once this line has
      // landed every earlier one has too.
      const repeated = isupport('AWAYLEN=200 CHANNELLEN=64');
      ircd.sendRaw('burst', repeated);
      await until(() => conn.registrationLines.includes(repeated), 5000, 'the 005');
      const registered = conn.registrationLines.length - 1;
      // A tag on the copy does not make it a different line.
      ircd.sendRaw('burst', repeated);
      ircd.sendRaw('burst', `@time=2026-09-17T12:00:00.000Z ${repeated}`);
      // A changed token is a new line.
      const changed = isupport('AWAYLEN=300');
      ircd.sendRaw('burst', changed);
      await until(() => conn.registrationLines.length === registered + 2, 5000, 'the new 005');

      // Addressed to a new nick it is still the same line: the server uses the
      // nick of the moment, and the replay rewrites the target.
      ircd.sendRaw('burst', repeated.replace(' 005 burst ', ' 005 burst_ '));

      // A value the burst has already seen moves to the end, still held once.
      ircd.sendRaw('burst', repeated);
      await until(
        () => conn.registrationLines.at(-1) === repeated,
        5000,
        'the earlier value back at the end',
      );
      expect(conn.registrationLines.length).toBe(registered + 2);

      // No later line to wait on: give the repeats a turn to land.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(conn.registrationLines.length).toBe(registered + 2);
      expect(conn.registrationLines.filter((l) => l.endsWith(repeated))).toHaveLength(1);
      expect(conn.registrationLines.at(-1)).toBe(repeated);
    } finally {
      conn.dispose();
    }
    // The default 5s timed out on a loaded CI runner (PR #955).
  }, 20000);
});
