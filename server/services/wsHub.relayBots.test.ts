// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Relay-bot marks over real sockets: `set-relay-bot` from one session reaches
// every session of the user, fixed source included (#1620), and the next
// snapshot carries it.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { setupTestDb } from '../test-utils/testApp.js';

const testDb = setupTestDb('wshub-relaybots');

type Frame = Record<string, unknown>;

let server: http.Server;
let userId: number;
let otherUserId: number;
let networkId: number;
let url: string;
let createSession: typeof import('../db/sessions.js').createSession;

beforeAll(async () => {
  const { createUser } = await import('../db/users.js');
  const { createNetwork } = await import('../db/networks.js');
  ({ createSession } = await import('../db/sessions.js'));
  const { attachWsHub } = await import('./wsHub.js');
  // server.ts registers the verbs in a running server; the hub alone doesn't.
  await import('./verbs/index.js');

  userId = createUser('relaybotuser').id;
  otherUserId = createUser('relaybotother').id;
  networkId = createNetwork(userId, {
    name: 'libera',
    host: 'h',
    port: 6697,
    tls: true,
    nick: 'relaybotuser',
  })!.id;

  server = http.createServer();
  attachWsHub(server, 'relaybots-test-secret');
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

// A session, open once its snapshot is in. `frames` is everything it was sent.
async function session(forUser: number): Promise<{ ws: WebSocket; frames: Frame[] }> {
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
  return { ws, frames };
}

async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const got = read();
    if (got !== undefined) return got;
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const updates = (frames: Frame[]) => frames.filter((f) => f.kind === 'relay-bot-updated');
const mark = (over: Frame) =>
  JSON.stringify({ type: 'set-relay-bot', networkId, nick: 'webbot', marked: true, ...over });

describe('set-relay-bot', () => {
  it('reaches every session of the user with its source, and nobody else', async () => {
    const a = await session(userId);
    const b = await session(userId);
    const stranger = await session(otherUserId);
    try {
      a.ws.send(mark({ pattern: '[{nick}]: {message}', source: 'WEB', continuationBytes: 200 }));
      for (const s of [a, b]) {
        await until(() => updates(s.frames)[0], 'the mark');
        expect(updates(s.frames)[0]).toMatchObject({
          networkId,
          nick: 'webbot',
          marked: true,
          pattern: '[{nick}]: {message}',
          source: 'WEB',
          continuationBytes: 200,
        });
      }

      // A client that predates the field: the pattern moves, the source stays.
      b.ws.send(mark({ pattern: '' }));
      await until(() => updates(a.frames)[1], 'the re-mark');
      expect(updates(a.frames)[1]).toMatchObject({
        pattern: '',
        source: 'WEB',
        continuationBytes: 200,
      });

      // An empty one is a statement.
      a.ws.send(mark({ pattern: '', source: '', continuationBytes: 0 }));
      await until(() => updates(b.frames)[2], 'the clear');
      expect(updates(b.frames)[2]).toMatchObject({
        marked: true,
        source: '',
        continuationBytes: 0,
      });

      a.ws.send(mark({ pattern: '<{nick}> {message}', source: 'tg' }));
      await until(() => updates(b.frames)[3], 'the new template');
      // /relay continue changes only the threshold.
      b.ws.send(mark({ continuationBytes: 240 }));
      await until(() => updates(a.frames)[4], 'the threshold');
      expect(updates(stranger.frames)).toEqual([]);
    } finally {
      a.ws.close();
      b.ws.close();
      stranger.ws.close();
    }
  });

  it('is in the next snapshot, under its network', async () => {
    const late = await session(userId);
    try {
      const snapshot = late.frames.find((f) => f.kind === 'snapshot') as
        | { networks: Array<{ networkId: number; relayBots: unknown }> }
        | undefined;
      expect(snapshot).toBeDefined();
      const net = snapshot!.networks.find((n) => n.networkId === networkId)!;
      expect(net.relayBots).toEqual([
        { nick: 'webbot', pattern: '<{nick}> {message}', source: 'tg', continuationBytes: 240 },
      ]);
    } finally {
      late.ws.close();
    }
  });
});
