// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A client that lost its socket before the ack sends the line again under the
// same idempotency key. The server answers it and sends nothing.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { setupTestDb } from '../../test-utils/testApp.js';

const testDb = setupTestDb('wshub-sendrepeat');

let server: http.Server;
let userId: number;
let otherUserId: number;
let networkId: number;
let otherNetworkId: number;
let url: string;
let createSession: typeof import('../../db/sessions.js').createSession;
let ircManager: typeof import('../irc/ircManager.js').default;
let forgetSentClientIds: typeof import('./sentClientIds.js').forgetSentClientIds;

beforeAll(async () => {
  const { createUser } = await import('../../db/users.js');
  const { createNetwork } = await import('../../db/networks.js');
  ({ createSession } = await import('../../db/sessions.js'));
  ({ forgetSentClientIds } = await import('./sentClientIds.js'));
  const { attachWsHub } = await import('./wsHub.js');
  await import('../verbs/index.js');
  ircManager = (await import('../irc/ircManager.js')).default;

  userId = createUser('sendrepeatuser').id;
  otherUserId = createUser('sendrepeatother').id;
  networkId = createNetwork(userId, {
    name: 'libera',
    host: 'h',
    port: 6697,
    tls: true,
    nick: 'sendrepeatuser',
  })!.id;

  otherNetworkId = createNetwork(otherUserId, {
    name: 'libera',
    host: 'h',
    port: 6697,
    tls: true,
    nick: 'sendrepeatother',
  })!.id;

  server = http.createServer();
  attachWsHub(server, 'sendrepeat-test-secret');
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

afterEach(() => {
  vi.restoreAllMocks();
  forgetSentClientIds();
});

type Frame = Record<string, unknown>;

// Each frame goes on a socket of its own, as a resend does, and waits for its ack.
async function ack(frame: Frame, as = userId): Promise<Frame> {
  const { token } = createSession(as);
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  try {
    return await new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no send-result')), 3000);
      ws.on('message', (raw) => {
        const f = JSON.parse(raw.toString()) as Frame;
        if (f.kind === 'backlog-complete') ws.send(JSON.stringify(frame));
        if (f.kind === 'send-result' && f.clientId === frame.clientId) {
          clearTimeout(timer);
          resolve(f);
        }
      });
    });
  } finally {
    ws.close();
  }
}

describe('a chat line sent again under the same idempotency key', () => {
  for (const type of ['send', 'action', 'notice']) {
    it(`${type}: goes out once and is answered twice`, async () => {
      const sent = vi.spyOn(ircManager, type === 'notice' ? 'notice' : 'send');
      sent.mockReturnValue(true as never);
      if (type === 'action') vi.spyOn(ircManager, 'action').mockReturnValue(true as never);
      const calls = () =>
        sent.mock.calls.length +
        (type === 'action' ? vi.mocked(ircManager.action).mock.calls.length : 0);
      const frame = {
        type,
        networkId,
        target: '#chan',
        text: 'hello',
        clientId: `c-${type}`,
        idempotencyKey: `c-${type}`,
      };
      expect(await ack(frame)).toMatchObject({ ok: true });
      expect(calls()).toBe(1);
      expect(await ack(frame)).toMatchObject({ ok: true });
      expect(calls()).toBe(1);
    });
  }

  // The connection reads it there to announce the line as pending (sendKey.ts).
  for (const type of ['send', 'action', 'notice'] as const) {
    it(`${type}: the key is in scope while the line is sent, and not after`, async () => {
      const { currentSendKey } = await import('../irc/sendKey.js');
      const seen: Array<string | undefined> = [];
      vi.spyOn(ircManager, type).mockImplementation((() => {
        seen.push(currentSendKey());
        return true;
      }) as never);
      const frame = { type, networkId, target: '#chan', text: 'hello', clientId: 'c-1' };
      await ack({ ...frame, idempotencyKey: `k-${type}` });
      await ack({ ...frame, clientId: 'c-2' });
      await ack({ ...frame, clientId: 'c-3', idempotencyKey: 'x'.repeat(200) });
      expect(seen).toEqual([`k-${type}`, undefined, undefined]);
      expect(currentSendKey()).toBeUndefined();
    });
  }

  // The native apps count theirs up from 1 on every launch.
  it('a clientId seen before, with no key, is another line', async () => {
    const sent = vi.spyOn(ircManager, 'send').mockReturnValue(true as never);
    const frame = { type: 'send', networkId, target: '#chan', text: 'hello', clientId: 'ios-1' };
    expect(await ack(frame)).toMatchObject({ ok: true });
    expect(await ack({ ...frame, text: 'another' })).toMatchObject({ ok: true });
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('the answer to a repeat carries the clientId it came with', async () => {
    vi.spyOn(ircManager, 'send').mockReturnValue(true as never);
    const frame = { type: 'send', networkId, target: '#chan', text: 'hello', idempotencyKey: 'k1' };
    await ack({ ...frame, clientId: 'first' });
    expect(await ack({ ...frame, clientId: 'second' })).toMatchObject({ ok: true });
  });

  it('a line that was refused is tried again', async () => {
    const sent = vi.spyOn(ircManager, 'send').mockReturnValue(false as never);
    const frame = {
      type: 'send',
      networkId,
      target: '#chan',
      text: 'hello',
      clientId: 'c-refused',
      idempotencyKey: 'c-refused',
    };
    expect(await ack(frame)).toMatchObject({ ok: false, error: 'not-connected' });
    sent.mockReturnValue(true as never);
    expect(await ack(frame)).toMatchObject({ ok: true });
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('another user’s line under the same clientId is its own', async () => {
    const sent = vi.spyOn(ircManager, 'send').mockReturnValue(true as never);
    const frame = {
      type: 'send',
      networkId,
      target: '#chan',
      text: 'hello',
      clientId: 'c-shared',
      idempotencyKey: 'c-shared',
    };
    await ack(frame);
    await ack({ ...frame, networkId: otherNetworkId }, otherUserId);
    expect(sent).toHaveBeenCalledTimes(2);
  });
});
