// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// `markup` on the send frames (#1610), through a real socket to a real
// IrcConnection on the fake ircd. The verbs have their own tests
// (outgoingMarkup.test.ts); this pins that the hub hands them what the frame
// asked for, for each of the three frames, and nothing when it asked for
// nothing.

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { ircLineParser } from 'irc-framework';
import { setupTestDb } from '../../test-utils/testApp.js';
import { FakeIrcd } from '../../test-utils/fakeIrcd.js';
import { until } from '../../test-utils/until.js';

const testDb = setupTestDb('wshub-markup');

const NICK = 'markupframe';
const I = '\x1D';

let server: http.Server;
let ircd: FakeIrcd;
let ws: WebSocket;
let networkId: number;
let dispose: () => void;

beforeAll(async () => {
  const { createUser } = await import('../../db/users.js');
  const { createNetwork } = await import('../../db/networks.js');
  const { createSession } = await import('../../db/sessions.js');
  const { attachWsHub } = await import('./wsHub.js');
  const ircManager = (await import('../irc/ircManager.js')).default;
  // The verbs the hub calls register on import; server.ts does this at boot.
  await import('../verbs/index.js');

  ircd = await FakeIrcd.start({});
  const userId = createUser('markupframeuser').id;
  networkId = createNetwork(userId, {
    name: 'markup',
    host: '127.0.0.1',
    port: ircd.port,
    tls: false,
    nick: NICK,
    autoconnect: false,
  })!.id;
  const conn = ircManager.startNetwork(userId, networkId)!;
  dispose = () => {
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(networkId);
  };
  await until(() => conn.state === 'connected', 5000, 'connected');
  ircManager.joinChannel(userId, networkId, '#room');
  await until(() => conn.isChannelJoined('#room'), 5000, 'joined #room');

  server = http.createServer();
  attachWsHub(server, 'markupframe-test-secret');
  server.listen(0);
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('test server did not bind synchronously to a TCP port');
  }
  server.unref();
  const { token } = createSession(userId);
  ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no backlog-complete')), 5000);
    ws.on('message', (raw) => {
      if ((JSON.parse(raw.toString()) as { kind?: string }).kind === 'backlog-complete') {
        clearTimeout(timer);
        resolve();
      }
    });
  });
});

afterAll(async () => {
  ws.close();
  dispose();
  server.close();
  await ircd.close();
  testDb.cleanup();
});

afterEach(() => {
  ircd.client(NICK)!.sent.length = 0;
});

// Send one frame; the text of the line it put on the wire.
async function wire(frame: Record<string, unknown>): Promise<string> {
  const command = frame.type === 'notice' ? 'NOTICE' : 'PRIVMSG';
  const lines = () =>
    ircd
      .client(NICK)!
      .sent.map((l) => ircLineParser(l))
      .filter((m) => m?.command === command && m.params[0] === '#room')
      .map((m) => m!.params[1] ?? '');
  ws.send(JSON.stringify({ networkId, target: '#room', ...frame }));
  await until(() => lines().length > 0, 5000, `a ${command}`);
  return lines()[0];
}

describe('markup on the send frames', () => {
  it.each([
    ['send', `${I}hi${I}`],
    ['action', `\x01ACTION ${I}hi${I}\x01`],
    ['notice', `${I}hi${I}`],
  ])('a %s frame that asks is read', async (type, expected) => {
    expect(await wire({ type, text: '*hi*', markup: 'markdown' })).toBe(expected);
  });

  it.each(['send', 'action', 'notice'])(
    'a %s frame that does not ask goes as it came',
    async (type) => {
      const text = '*hi* ||there||';
      const sent = await wire({ type, text });
      expect(sent).toBe(type === 'action' ? `\x01ACTION ${text}\x01` : text);
    },
  );

  // An additive protocol: a level a later client invents is not an error.
  it('takes a level it does not know as no ask', async () => {
    expect(await wire({ type: 'send', text: '*hi*', markup: 'html' })).toBe('*hi*');
  });
});
