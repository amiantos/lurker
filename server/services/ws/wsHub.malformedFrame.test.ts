// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A throw out of the ws 'message' listener is an uncaughtException, which the
// fatal handler turns into process.exit: one user's frame drops every user's IRC.
// Each case sends a bad frame, then requests a snapshot to prove the socket serves.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { setupTestDb } from '../../test-utils/testApp.js';

const testDb = setupTestDb('wshub-malformed');

let server: http.Server;
let url: string;
let createSession: typeof import('../../db/sessions.js').createSession;
let alice: number;
let networkId: number;

beforeAll(async () => {
  const { createUser } = await import('../../db/users.js');
  const { createNetwork } = await import('../../db/networks.js');
  ({ createSession } = await import('../../db/sessions.js'));
  const { attachWsHub } = await import('./wsHub.js');
  alice = createUser('malformed-alice').id;
  // Owned but never connected: the field guards run before any dial.
  networkId = createNetwork(alice, { name: 'n', host: 'h', nick: 'alice' })!.id;

  server = http.createServer();
  attachWsHub(server, 'malformed-test-secret');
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

type Frame = Record<string, unknown>;

async function attach(
  userId: number,
  query = '',
  keepBurst = false,
): Promise<{ ws: WebSocket; heard: Frame[] }> {
  const { token } = createSession(userId);
  const ws = new WebSocket(url + query, { headers: { Authorization: `Bearer ${token}` } });
  const heard: Frame[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no backlog-complete')), 3000);
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString()) as Frame;
      heard.push(f);
      if (f.kind === 'backlog-complete') {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  if (!keepBurst) heard.length = 0;
  return { ws, heard };
}

async function waitFor(heard: Frame[], pred: (f: Frame) => boolean): Promise<Frame> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const hit = heard.find(pred);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('frame never arrived');
}

// A 'snapshot' request is answered with a burst ending in backlog-complete.
async function stillServes(ws: WebSocket, heard: Frame[]): Promise<void> {
  heard.length = 0;
  ws.send(JSON.stringify({ type: 'snapshot' }));
  await waitFor(heard, (f) => f.kind === 'backlog-complete');
}

describe('malformed frames', () => {
  for (const frame of ['null', '42', '"snapshot"', '[1,2]', 'true']) {
    it(`rejects the non-object frame ${frame} and keeps serving`, async () => {
      const { ws, heard } = await attach(alice);
      let uncaught: unknown = null;
      const trap = (err: unknown) => {
        uncaught = err;
      };
      process.prependOnceListener('uncaughtException', trap);
      try {
        ws.send(frame);
        const err = await waitFor(heard, (f) => f.kind === 'error');
        expect(err.text).toBe('invalid frame');
        await stillServes(ws, heard);
      } finally {
        process.removeListener('uncaughtException', trap);
        ws.close();
      }
      expect(uncaught).toBeNull();
    });
  }

  it('an object with no type is an unknown type, not a crash', async () => {
    const { ws, heard } = await attach(alice);
    try {
      ws.send(JSON.stringify({ networkId }));
      const err = await waitFor(heard, (f) => f.kind === 'error');
      expect(String(err.text)).toMatch(/^unknown message type/);
      await stillServes(ws, heard);
    } finally {
      ws.close();
    }
  });

  // Coercing this type to a string throws, so neither the error text nor a
  // catch around the dispatcher may format the raw value.
  it('a type whose toString throws is an unknown type, not a crash', async () => {
    const { ws, heard } = await attach(alice);
    let uncaught: unknown = null;
    const trap = (err: unknown) => {
      uncaught = err;
    };
    process.prependOnceListener('uncaughtException', trap);
    try {
      ws.send(JSON.stringify({ type: { toString: null } }));
      const err = await waitFor(heard, (f) => f.kind === 'error');
      expect(err.text).toBe('unknown message type: <object>');
      await stillServes(ws, heard);
    } finally {
      process.removeListener('uncaughtException', trap);
      ws.close();
    }
    expect(uncaught).toBeNull();
  });

  // Fields the verb registry does not type, which would reach a string method.
  for (const [label, frame] of [
    ['raw with a numeric line', { type: 'raw', networkId, line: 5 }],
    ['join with a numeric channel', { type: 'join', networkId, channel: 5 }],
    ['part with an object channel', { type: 'part', networkId, channel: {} }],
    ['away with an object message', { type: 'away', networkId, message: {} }],
    ['typing with a numeric target', { type: 'typing', networkId, target: 1, state: 'active' }],
  ] as const) {
    it(`refuses ${label} with an error frame and keeps serving`, async () => {
      const { ws, heard } = await attach(alice);
      let uncaught: unknown = null;
      const trap = (err: unknown) => {
        uncaught = err;
      };
      process.prependOnceListener('uncaughtException', trap);
      try {
        ws.send(JSON.stringify({ ...frame, clientId: 'c1' }));
        const err = await waitFor(heard, (f) => f.kind === 'error');
        expect(String(err.text)).toMatch(/^invalid frame: /);
        const ack = await waitFor(heard, (f) => f.kind === 'send-result');
        expect(ack).toMatchObject({ clientId: 'c1', ok: false, error: 'invalid-frame' });
        await stillServes(ws, heard);
      } finally {
        process.removeListener('uncaughtException', trap);
        ws.close();
      }
      expect(uncaught).toBeNull();
    });
  }

  // Protocol version 2 has no WS `search` command (#799). The error carries the
  // token so a version 1 client's wait matched on it ends.
  it('answers the removed search command with an error carrying its token', async () => {
    const { PROTOCOL_VERSION } = await import('../../protocol.js');
    const { ws, heard } = await attach(alice, '?v=1', true);
    try {
      expect(heard.find((f) => f.kind === 'snapshot')?.protocolVersion).toBe(PROTOCOL_VERSION);
      heard.length = 0;
      ws.send(JSON.stringify({ type: 'search', query: 'hello', token: 7 }));
      const err = await waitFor(heard, (f) => f.kind === 'error');
      expect(err).toMatchObject({ code: 'search_removed', token: 7 });
      const seen = [...heard];
      await stillServes(ws, heard);
      expect([...seen, ...heard].some((f) => f.kind === 'search-result')).toBe(false);
    } finally {
      ws.close();
    }
  });
});

// A client holds a draft as unsaved, and sends it again, until it is answered.
describe('draft writes are answered', () => {
  it('answers a draft-set and a draft-clear that carry a clientId', async () => {
    (await import('../../db/buffers.js')).ensureOpen(alice, networkId, '#chan');
    const { ws, heard } = await attach(alice);
    try {
      ws.send(
        JSON.stringify({
          type: 'draft-set',
          networkId,
          target: '#chan',
          body: 'hi',
          clientId: 'a',
        }),
      );
      expect(await waitFor(heard, (f) => f.clientId === 'a')).toMatchObject({
        kind: 'send-result',
        ok: true,
      });
      ws.send(JSON.stringify({ type: 'draft-clear', networkId, target: '#chan', clientId: 'b' }));
      expect(await waitFor(heard, (f) => f.clientId === 'b')).toMatchObject({ ok: true });
      // A name with no buffer stores nothing.
      ws.send(
        JSON.stringify({
          type: 'draft-set',
          networkId,
          target: '#nowhere',
          body: 'x',
          clientId: 'n',
        }),
      );
      expect(await waitFor(heard, (f) => f.clientId === 'n')).toMatchObject({ ok: false });
    } finally {
      ws.close();
    }
  });

  it('gives the revision, and refuses a late write with the draft that stands', async () => {
    (await import('../../db/buffers.js')).ensureOpen(alice, networkId, '#late');
    const { ws, heard } = await attach(alice);
    const other = await attach(alice);
    const write = (frame: Frame) =>
      ws.send(JSON.stringify({ networkId, target: '#late', ...frame }));
    try {
      write({ type: 'draft-set', body: 'first', clientId: 'r1' });
      const first = await waitFor(heard, (f) => f.clientId === 'r1');
      const rev = (first.data as { rev: number }).rev;
      expect(first.ok).toBe(true);
      expect(typeof rev).toBe('number');

      other.ws.send(
        JSON.stringify({ type: 'draft-set', networkId, target: '#late', body: 'theirs' }),
      );
      const news = await waitFor(heard, (f) => f.kind === 'draft-updated' && f.body === 'theirs');
      expect(news.rev).not.toBe(rev);

      // Typed five minutes ago against the old revision: a write is refused only
      // when its base is old and the standing draft was typed later.
      heard.length = 0;
      write({ type: 'draft-set', body: 'typed offline', base: rev, age: 300_000, clientId: 'r2' });
      expect(await waitFor(heard, (f) => f.clientId === 'r2')).toMatchObject({
        ok: false,
        error: 'stale',
      });
      expect(await waitFor(heard, (f) => f.kind === 'draft-updated')).toMatchObject({
        target: '#late',
        body: 'theirs',
        rev: news.rev,
      });

      // The same age against the current revision is accepted: a matching base stands at any age.
      write({ type: 'draft-set', body: 'typed now', base: news.rev, age: 300_000, clientId: 'r3' });
      expect(await waitFor(heard, (f) => f.clientId === 'r3')).toMatchObject({ ok: true });
    } finally {
      ws.close();
      other.ws.close();
    }
  });

  it('answers one that names no buffer, and says nothing without a clientId', async () => {
    const { ws, heard } = await attach(alice);
    try {
      ws.send(JSON.stringify({ type: 'draft-set', networkId, target: '#chan', body: 'quiet' }));
      ws.send(JSON.stringify({ type: 'draft-set', bufferId: 999999, body: 'x', clientId: 'c' }));
      expect(await waitFor(heard, (f) => f.clientId === 'c')).toMatchObject({
        kind: 'send-result',
        ok: false,
      });
      expect(heard.filter((f) => f.kind === 'send-result')).toHaveLength(1);
    } finally {
      ws.close();
    }
  });
});
