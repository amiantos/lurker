// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// `ping` (#1519): the cheapest request with a guaranteed reply. A page back on
// screen sends it to learn whether its socket is still there, so the answer
// goes to the socket that asked and to no other.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { setupTestDb, TEST_SESSION_SECRET } from '../../test-utils/testApp.js';

const testDb = setupTestDb('wshub-ping');

let createSession: typeof import('../../db/sessions.js').createSession;
let server: http.Server;
let url: string;
let userId: number;

beforeAll(async () => {
  const { createUser } = await import('../../db/users.js');
  ({ createSession } = await import('../../db/sessions.js'));
  const { attachWsHub } = await import('./wsHub.js');
  userId = createUser('pinger').id;
  server = http.createServer();
  attachWsHub(server, TEST_SESSION_SECRET);
  server.listen(0);
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  server.unref();
  url = `ws://127.0.0.1:${address.port}/ws`;
});

afterAll(() => {
  server.close();
  testDb.cleanup();
});

type Frame = { kind?: string };

// A socket past its connect burst, with every frame kept.
async function connect() {
  const { token } = createSession(userId);
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  const frames: Frame[] = [];
  ws.on('message', (data) => frames.push(JSON.parse(String(data)) as Frame));
  const count = (kind: string) => frames.filter((f) => f.kind === kind).length;
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  await expect.poll(() => count('snapshot'), { timeout: 5000 }).toBeGreaterThan(0);
  const close = () =>
    new Promise<void>((resolve) => {
      // Already gone (a failing test): no 'close' is coming to wait for.
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.on('close', () => resolve());
      ws.close();
    });
  return { ws, frames, count, close };
}

describe('ping', () => {
  it('answers pong, to the socket that asked alone', async () => {
    const asker = await connect();
    let other: Awaited<ReturnType<typeof connect>> | null = null;
    try {
      other = await connect();
      asker.ws.send(JSON.stringify({ type: 'ping' }));
      await expect.poll(() => asker.count('pong'), { timeout: 5000 }).toBe(1);
      // A second, to be sure the first reached nobody else in the meantime.
      asker.ws.send(JSON.stringify({ type: 'ping' }));
      await expect.poll(() => asker.count('pong'), { timeout: 5000 }).toBe(2);
      expect(other.count('pong')).toBe(0);
      expect(asker.count('error')).toBe(0);
    } finally {
      await asker.close();
      await other?.close();
    }
  });
});
