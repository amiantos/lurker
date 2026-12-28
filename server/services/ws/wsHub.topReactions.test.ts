// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Most used reactions (#1659) over real sockets: a reaction of the user's own
// is counted from the network's echo and the list told to every session.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { setupTestDb } from '../../test-utils/testApp.js';

const testDb = setupTestDb('wshub-top-reactions');

type Frame = Record<string, unknown>;

let server: http.Server;
let userId: number;
let otherUserId: number;
let url: string;
let createSession: typeof import('../../db/sessions.js').createSession;
let ircManager: typeof import('../irc/ircManager.js').default;

beforeAll(async () => {
  const { createUser } = await import('../../db/users.js');
  ({ createSession } = await import('../../db/sessions.js'));
  ircManager = (await import('../irc/ircManager.js')).default;
  const { attachWsHub } = await import('./wsHub.js');

  userId = createUser('topuser').id;
  otherUserId = createUser('topother').id;

  server = http.createServer();
  attachWsHub(server, 'top-reactions-test-secret');
  server.listen(0);
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('test server did not bind synchronously to a TCP port');
  }
  server.unref();
  url = `ws://127.0.0.1:${address.port}/ws`;
});

afterAll(() => {
  server.close();
  testDb.cleanup();
});

async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const got = read();
    if (got !== undefined) return got;
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function session(forUser: number) {
  const { token } = createSession(forUser);
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  const frames: Frame[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no snapshot')), 3000);
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString()) as Frame;
      frames.push(f);
      if (f.kind === 'backlog-complete') {
        clearTimeout(timer);
        resolve();
      }
    });
    ws.on('error', reject);
  });
  const mine = () => frames.filter((f) => f.kind === 'top-reactions-changed');
  return {
    ws,
    frames,
    count: () => mine().length,
    values: () => (mine().at(-1)?.values ?? []) as string[],
  };
}

// The network's echo of a reaction, as ircConnection publishes it once a row
// changed.
let echoes = 0;
function echo(forUser: number, value: string, opts: { self?: boolean; remove?: boolean } = {}) {
  ircManager.emit('event', {
    type: 'reaction',
    userId: forUser,
    networkId: 1,
    bufferId: 1,
    target: '#room',
    messageId: ++echoes,
    nick: 'someone',
    value,
    self: opts.self !== false,
    remove: opts.remove === true,
    toSelf: false,
    time: new Date().toISOString(),
  });
}

describe('most used reactions', () => {
  it('seeds the list, counts an echoed reaction and tells every session', async () => {
    const a = await session(userId);
    const b = await session(userId);
    const stranger = await session(otherUserId);
    const reactions = (s: typeof a) => s.frames.filter((f) => f.kind === 'reaction').length;
    try {
      expect(a.count()).toBe(1);
      expect(a.values()).toEqual([]);

      echo(userId, '🦴');
      echo(userId, '👍');
      await until(() => (b.values().length === 2 ? true : undefined), 'second session');
      expect(a.values()).toEqual(['👍', '🦴']);
      expect(b.values()).toEqual(['👍', '🦴']);

      // Another use of the leader changes nothing, and somebody else's
      // reaction is not a use: the reaction is told, the list is not.
      const before = a.count();
      const told = reactions(a);
      echo(userId, '👍');
      echo(userId, '🎉', { self: false });
      await until(() => (reactions(a) === told + 2 ? true : undefined), 'reactions told');
      expect(a.count()).toBe(before);

      // More uses reorder; a take-back uncounts.
      echo(userId, '🦴');
      echo(userId, '🦴');
      await until(() => (b.values()[0] === '🦴' ? true : undefined), 'reorder');
      echo(userId, '🦴', { remove: true });
      echo(userId, '🦴', { remove: true });
      await until(() => (b.values()[0] === '👍' ? true : undefined), 'take-back');
      expect(a.values()).toEqual(['👍', '🦴']);

      expect(stranger.count()).toBe(1);
      expect(stranger.values()).toEqual([]);

      // A new session is seeded with the list.
      const late = await session(userId);
      expect(late.values()).toEqual(['👍', '🦴']);
      late.ws.close();
    } finally {
      for (const s of [a, b, stranger]) s.ws.close();
    }
  });
});
