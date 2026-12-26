// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Numbered buffers (#1734) over real sockets. A refused change still echoes,
// so the asker snaps back.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { setupTestDb } from '../../test-utils/testApp.js';

const testDb = setupTestDb('wshub-buffer-numbers');

type Frame = Record<string, unknown>;
type Entry = { bufferId: number; number: number };

let server: http.Server;
let userId: number;
let otherUserId: number;
let networkId: number;
let url: string;
let createSession: typeof import('../../db/sessions.js').createSession;
const ids: Record<string, number> = {};

beforeAll(async () => {
  const { createUser } = await import('../../db/users.js');
  const { createNetwork } = await import('../../db/networks.js');
  const { ensureExists } = await import('../../db/buffers.js');
  const { resolveBuffer } = await import('../../db/bufferResolve.js');
  ({ createSession } = await import('../../db/sessions.js'));
  const { attachWsHub } = await import('./wsHub.js');

  userId = createUser('numuser').id;
  otherUserId = createUser('numother').id;
  const net = (uid: number, name: string) =>
    createNetwork(uid, { name, host: 'h', port: 6697, tls: true, nick: 'me' })!.id;
  networkId = net(userId, 'libera');
  const otherNetworkId = net(otherUserId, 'theirs');
  for (const target of ['#ops', '#dev', 'alice']) {
    ensureExists(userId, networkId, target);
    ids[target] = resolveBuffer(userId, networkId, target)!.id;
  }
  ensureExists(otherUserId, otherNetworkId, '#theirs');
  ids['#theirs'] = resolveBuffer(otherUserId, otherNetworkId, '#theirs')!.id;

  server = http.createServer();
  attachWsHub(server, 'buffer-numbers-test-secret');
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
  const count = () => frames.filter((f) => f.kind === 'buffer-numbers-changed').length;
  const numbers = () =>
    (frames.filter((f) => f.kind === 'buffer-numbers-changed').at(-1)?.numbers ?? []) as Entry[];
  return {
    ws,
    count,
    numbers,
    async ask(msg: Frame): Promise<Entry[]> {
      const before = count();
      ws.send(JSON.stringify({ type: 'set-buffer-number', ...msg }));
      await until(() => count() > before || undefined, 'answer to set-buffer-number');
      return numbers();
    },
  };
}

// `3=#ops`, in number order as the server sends them.
const shape = (entries: Entry[]) =>
  entries.map((e) => `${e.number}=${Object.keys(ids).find((t) => ids[t] === e.bufferId)}`);

describe('numbered buffers', () => {
  it('seeds an empty list, then gives, moves and takes numbers across sessions', async () => {
    const a = await session(userId);
    const b = await session(userId);
    const stranger = await session(otherUserId);
    try {
      expect(a.count()).toBe(1);
      expect(a.numbers()).toEqual([]);

      await a.ask({ bufferId: ids['#ops'], number: 2 });
      // By name too.
      let got = await a.ask({ networkId, target: 'alice', number: 1 });
      expect(shape(got)).toEqual(['1=alice', '2=#ops']);
      await until(() => (b.numbers().length === 2 ? true : undefined), 'second session');
      expect(shape(b.numbers())).toEqual(['1=alice', '2=#ops']);

      // A taken number moves to the asker.
      got = await a.ask({ bufferId: ids['#dev'], number: 2 });
      expect(shape(got)).toEqual(['1=alice', '2=#dev']);
      // A buffer has one number: the new one replaces the old.
      got = await a.ask({ bufferId: ids['#dev'], number: 7 });
      expect(shape(got)).toEqual(['1=alice', '7=#dev']);
      // Both at once: #dev takes alice's number and frees its own.
      got = await a.ask({ bufferId: ids['#dev'], number: 1 });
      expect(shape(got)).toEqual(['1=#dev']);

      got = await a.ask({ bufferId: ids['#dev'], number: null });
      expect(got).toEqual([]);
      // Nothing to take away is still answered.
      expect(await a.ask({ bufferId: ids['#dev'], number: null })).toEqual([]);

      expect(stranger.count()).toBe(1);
      expect(stranger.numbers()).toEqual([]);
    } finally {
      a.ws.close();
      b.ws.close();
      stranger.ws.close();
    }
  });

  it('refuses what is not a number, and a buffer that is not the user’s', async () => {
    const a = await session(userId);
    try {
      await a.ask({ bufferId: ids['#ops'], number: 4 });
      for (const number of [-1, 1.5, 1_000_000_000, '4', true, undefined]) {
        expect(shape(await a.ask({ bufferId: ids['#dev'], number }))).toEqual(['4=#ops']);
      }
      expect(shape(await a.ask({ bufferId: ids['#theirs'], number: 4 }))).toEqual(['4=#ops']);
      expect(shape(await a.ask({ bufferId: 987_654, number: 4 }))).toEqual(['4=#ops']);
      expect(shape(await a.ask({ number: 4 }))).toEqual(['4=#ops']);
      // Zero is a number.
      expect(shape(await a.ask({ bufferId: ids['#dev'], number: 0 }))).toEqual([
        '0=#dev',
        '4=#ops',
      ]);
    } finally {
      a.ws.close();
    }
  });

  it('a closed buffer gives its number up, and takes none', async () => {
    const a = await session(userId);
    try {
      expect(shape(a.numbers())).toEqual(['0=#dev', '4=#ops']);
      a.ws.send(JSON.stringify({ type: 'close-buffer', networkId, target: '#dev' }));
      await until(() => (a.numbers().length === 1 ? true : undefined), 'closed');
      expect(shape(a.numbers())).toEqual(['4=#ops']);
      expect(shape(await a.ask({ bufferId: ids['#dev'], number: 9 }))).toEqual(['4=#ops']);
    } finally {
      a.ws.close();
    }
  });
});
