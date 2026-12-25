// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Uses a real socket pair so `ws.bufferedAmount` itself is exercised: a mock
// cannot show that it climbs when the peer stops reading and falls when it
// resumes. Pausing the client's socket simulates a closed receive window.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocketServer, WebSocket } from 'ws';
import type { AddressInfo } from 'net';
import { setupTestDb } from '../../test-utils/testApp.js';

// wsHub imports the db layer, so it needs a throwaway database.
const testDb = setupTestDb('wshub-backpressure');

let dropIfBackpressured: typeof import('./wsHub.js').dropIfBackpressured;
let wss: WebSocketServer;
let url: string;

// A few queued chunks exceed MAX_BUFFERED_BYTES (8 MiB).
const CHUNK = 'x'.repeat(1024 * 1024);
const CAP = 8 * 1024 * 1024;
const GRACE = 30_000;

beforeAll(async () => {
  ({ dropIfBackpressured } = await import('./wsHub.js'));
  wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
});

afterAll(() => {
  wss.close();
  testDb.cleanup();
});

async function connectedPair(): Promise<{ server: WebSocket; client: WebSocket }> {
  const serverSocket = new Promise<WebSocket>((resolve) => wss.once('connection', resolve));
  const client = new WebSocket(url);
  await new Promise<void>((resolve) => client.once('open', () => resolve()));
  return { server: await serverSocket, client };
}

function fillPastCap(server: WebSocket): void {
  while (server.bufferedAmount <= CAP) {
    for (let i = 0; i < 4; i++) server.send(CHUNK);
  }
}

/** Real `ws` sockets, not `LurkerWebSocket`s, so the streak field needs a cast. */
function streakOf(ws: WebSocket): unknown {
  return (ws as unknown as { backpressure?: unknown }).backpressure;
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return predicate();
}

describe('backpressure against a real socket', () => {
  it('bufferedAmount climbs when the peer stops reading and falls when it resumes', async () => {
    const { server, client } = await connectedPair();
    try {
      // A paused client closes the kernel receive window; `ws` queues the
      // server's writes in the Node heap.
      client.pause();
      fillPastCap(server);
      expect(server.bufferedAmount).toBeGreaterThan(CAP);

      client.resume();
      client.on('message', () => {});
      const drained = await waitFor(() => server.bufferedAmount === 0);
      expect(drained).toBe(true);
    } finally {
      client.terminate();
      server.terminate();
    }
  }, 20_000);

  it('does not drop a socket that is still over the cap but has drained something', async () => {
    // A slow link can sit over the cap past the grace period while still
    // draining; dropping it causes a reconnect loop. Loopback moves one frame or
    // the whole queue per turn, so only a single drain step is staged here.
    const { server, client } = await connectedPair();
    try {
      client.pause();
      // Filled to 4x the cap so draining a few frames leaves it above the cap.
      while (server.bufferedAmount <= CAP * 4) server.send(CHUNK);
      const filled = server.bufferedAmount;

      expect(dropIfBackpressured(server, 0)).toBe(false); // starts the streak

      // Counts frames rather than waiting a duration: a timed window on
      // loopback moves nothing or the whole queue.
      let received = 0;
      client.on('message', () => {
        received += 1;
        if (received >= 3) client.pause();
      });
      client.resume();
      await waitFor(() => received >= 3);
      // More may be in flight when pause() lands; the fill is deep enough to absorb it.
      const afterDrain = server.bufferedAmount;
      // Preconditions: without both, the assertion below passes vacuously.
      expect(afterDrain, 'expected some bytes to drain').toBeLessThan(filled);
      expect(afterDrain, 'expected to still be over the cap').toBeGreaterThan(CAP);

      // Exactly GRACE: any later and the staleness rule restarts the streak,
      // passing without reaching the progress check. Catches removal of that check.
      expect(dropIfBackpressured(server, GRACE)).toBe(false);
    } finally {
      client.terminate();
      server.terminate();
    }
  }, 20_000);

  it('drops a socket whose peer never reads', async () => {
    const { server, client } = await connectedPair();
    try {
      client.pause();
      fillPastCap(server);
      const queued = server.bufferedAmount;

      expect(dropIfBackpressured(server, 0)).toBe(false); // starts the streak
      // Still paused: nothing has drained, so the streak holds.
      expect(server.bufferedAmount).toBeGreaterThanOrEqual(queued - 1);
      expect(dropIfBackpressured(server, GRACE)).toBe(true);

      // The drop must terminate(): a close() would queue behind the stuck
      // bytes and hold them for ws's 30s closeTimeout.
      const closed = await waitFor(() => server.readyState === WebSocket.CLOSED);
      expect(closed).toBe(true);
    } finally {
      client.terminate();
      server.terminate();
    }
  }, 20_000);

  it('clears the streak once the socket is back under the cap', async () => {
    const { server, client } = await connectedPair();
    try {
      client.pause();
      fillPastCap(server);
      dropIfBackpressured(server, 0);
      expect(streakOf(server)).toBeDefined();

      client.resume();
      client.on('message', () => {});
      await waitFor(() => server.bufferedAmount <= CAP);
      expect(dropIfBackpressured(server, GRACE * 5)).toBe(false);
      expect(streakOf(server)).toBeUndefined();
    } finally {
      client.terminate();
      server.terminate();
    }
  }, 20_000);
});
