// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The app's side of the engine link, against a bare listener standing in for
// the engine.

// Must be first: the link reads this instance's id from the database.
import '../test-utils/isolateDb.js';
import net from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';
import { EngineLink } from './engineLink.js';
import { FrameReader, PROTOCOL_MAJOR, PROTOCOL_MINOR, encodeFrame } from '../engine/protocol.js';
import type { AppToEngine, EngineToApp } from '../engine/protocol.js';
import { until } from '../test-utils/until.js';

interface FakeEngine {
  port: number;
  seen: AppToEngine[];
  peer: net.Socket | null;
  links: number;
  // How the first link ended: 'end' is a FIN, 'error' a reset.
  ended: 'end' | 'error' | null;
  say(frame: EngineToApp): void;
  close(): Promise<void>;
}

type HelloEngine = Extract<EngineToApp, { op: 'hello' }>['engine'];

async function fakeEngine(engine: HelloEngine = { version: 'fake' }): Promise<FakeEngine> {
  const fake: FakeEngine = {
    port: 0,
    seen: [],
    peer: null,
    links: 0,
    ended: null,
    say(frame) {
      fake.peer!.write(encodeFrame(frame));
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
  const server = net.createServer((s) => {
    fake.peer = s;
    fake.links++;
    s.setEncoding('utf8');
    const reader = new FrameReader();
    s.on('data', (chunk: string) => {
      for (const f of reader.push(chunk) as AppToEngine[]) {
        fake.seen.push(f);
        if (f.op === 'hello') {
          s.write(
            encodeFrame({
              op: 'hello',
              protocol: PROTOCOL_MAJOR,
              minor: PROTOCOL_MINOR,
              engine,
              held: [],
            }),
          );
        }
      }
    });
    s.on('end', () => {
      fake.ended ??= 'end';
    });
    s.on('error', () => {
      fake.ended ??= 'error';
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.port = (server.address() as net.AddressInfo).port;
  return fake;
}

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

async function readyLink(fake: FakeEngine): Promise<EngineLink> {
  const link = new EngineLink({
    host: '127.0.0.1',
    port: fake.port,
    secret: 'link-test',
    retryBaseMs: 100,
    heartbeatMs: 600_000,
    log: () => {},
  });
  cleanup.push(
    () => link.stop(),
    () => fake.close(),
  );
  link.start();
  await until(() => link.state === 'ready', 3000, 'link ready');
  return link;
}

// Frames are read in order, so the pong bounds both directions: the link has
// processed everything the fake sent before the ping, and the fake has read
// everything the link wrote before the pong.
async function roundTrip(fake: FakeEngine): Promise<void> {
  const before = fake.seen.filter((f) => f.op === 'pong').length;
  fake.say({ op: 'ping' });
  await until(() => fake.seen.filter((f) => f.op === 'pong').length > before, 3000, 'pong');
}

const connectFrame = (id: string): AppToEngine => ({
  op: 'connect',
  id,
  host: '127.0.0.1',
  port: 1,
  tls: false,
  rejectUnauthorized: true,
});

describe('EngineLink', () => {
  describe('identStatus (#1139)', () => {
    it("is the engine's word while the link is up, and unknown once it drops", async () => {
      const fake = await fakeEngine({ version: 'fake', ident: 'failed' });
      const link = await readyLink(fake);
      expect(link.identStatus()).toBe('failed');
      // The engine that answers next may not be the one that said this.
      fake.peer!.destroy();
      await until(() => link.state !== 'ready', 3000, 'link down');
      expect(link.identStatus()).toBeNull();
    });

    // A listener that dies under a link that stays up: the engine says so.
    it('follows what the engine says after the hello', async () => {
      const fake = await fakeEngine({ version: 'fake', ident: 'on' });
      const link = await readyLink(fake);
      fake.say({ op: 'ident', status: 'failed' });
      await roundTrip(fake);
      expect(link.identStatus()).toBe('failed');
      fake.say({ op: 'ident', status: 'sideways' } as unknown as EngineToApp);
      await roundTrip(fake);
      expect(link.identStatus()).toBe('failed');
    });

    it('is unknown for an engine too old to say', async () => {
      const link = await readyLink(await fakeEngine());
      expect(link.identStatus()).toBeNull();
    });

    it('is unknown for a word it does not know', async () => {
      const said = { version: 'fake', ident: 'maybe' } as unknown as HelloEngine;
      const link = await readyLink(await fakeEngine(said));
      expect(link.identStatus()).toBeNull();
    });

    it('is unknown before the link has ever been up', () => {
      const link = new EngineLink({ host: '127.0.0.1', port: 1, secret: 'x', log: () => {} });
      expect(link.identStatus()).toBeNull();
    });
  });

  // Shutdown sends one `detach` per connection and stops the link in the same
  // tick. A destroy() with unread inbound data closes as a reset, which drops
  // the queued detaches and leaves the engine holding the dead link's claim (#894).
  it('stop() half-closes the link, so what was just written arrives and the engine sees a FIN', async () => {
    const fake = await fakeEngine();
    const link = await readyLink(fake);
    const offered: string[] = [];
    link.on('held', (id: string) => offered.push(id));
    // Unread inbound data at close is what turns a destroy() into a reset.
    fake.peer!.write(encodeFrame({ op: 'pong' }).repeat(2000));
    link.send({ op: 'detach', id: 'a:1:1' });
    link.send({ op: 'detach', id: 'a:1:2' });
    const stopped = link.stop();
    // A stopped link is not ready, and what the engine writes before it reads
    // the FIN is ignored.
    expect(link.state).not.toBe('ready');
    fake.say({ op: 'held', id: 'a:1:3' });
    await stopped;
    await until(() => fake.ended !== null, 3000, 'the engine saw the link end');
    expect(fake.ended).toBe('end');
    expect(fake.seen.filter((f) => f.op === 'detach').map((f) => f.id)).toEqual(['a:1:1', 'a:1:2']);
    expect(offered).toEqual([]);
    expect(link.held).toEqual([]);
  });

  it("answers the engine's ping, and takes a held offer as one more held id", async () => {
    const fake = await fakeEngine();
    const link = await readyLink(fake);
    await roundTrip(fake);
    const offered: string[] = [];
    link.on('held', (id: string) => offered.push(id));
    expect(link.holds('x:1:1')).toBe(false);
    fake.say({ op: 'held', id: 'x:1:1' });
    await until(() => offered.length === 1, 3000, 'held event');
    expect(offered).toEqual(['x:1:1']);
    expect(link.held).toContain('x:1:1');
    expect(link.holds('x:1:1')).toBe(true);
  });

  // The engine can write an offer before it reads a `close` for the same id
  // (a Disconnect flushed as the link comes back). Taking it would redial what
  // the user just ended; an offer that arrives after the close went out is stale.
  it('drops a held offer for an id it has closed on this link, until it connects it again', async () => {
    const fake = await fakeEngine();
    const link = await readyLink(fake);
    const offered: string[] = [];
    link.on('held', (id: string) => offered.push(id));
    link.requestClose('x:1:1');
    await until(() => fake.seen.some((f) => f.op === 'close'), 3000, 'close sent');
    fake.say({ op: 'held', id: 'x:1:1' });
    await roundTrip(fake);
    expect(offered).toEqual([]);
    expect(link.holds('x:1:1')).toBe(false);
    link.send(connectFrame('x:1:1'));
    fake.say({ op: 'held', id: 'x:1:1' });
    await until(() => offered.length === 1, 3000, 'held after connect');
  });

  it('a new link starts with a clean slate: a close sent on the old one does not shadow an offer', async () => {
    const fake = await fakeEngine();
    const link = await readyLink(fake);
    const offered: string[] = [];
    link.on('held', (id: string) => offered.push(id));
    link.requestClose('y:1:1');
    await until(() => fake.seen.some((f) => f.op === 'close'), 3000, 'close sent');
    link.simulateLoss();
    await until(() => fake.links === 2 && link.state === 'ready', 3000, 'link back');
    fake.say({ op: 'held', id: 'y:1:1' });
    await until(() => offered.length === 1, 3000, 'held on the new link');
    expect(offered).toEqual(['y:1:1']);
    expect(link.holds('y:1:1')).toBe(true);
  });

  it('a close that had to wait for the link is sent at hello, and shadows an offer on that link', async () => {
    const fake = await fakeEngine();
    const link = await readyLink(fake);
    const offered: string[] = [];
    link.on('held', (id: string) => offered.push(id));
    link.simulateLoss();
    await until(() => link.state !== 'ready', 3000, 'link down');
    link.requestClose('z:1:1');
    await until(() => fake.links === 2 && link.state === 'ready', 3000, 'link back');
    // 'ready' is the app's view; the close sent at hello may still be in flight.
    await roundTrip(fake);
    expect(fake.seen.filter((f) => f.op === 'close').map((f) => f.id)).toEqual(['z:1:1']);
    fake.say({ op: 'held', id: 'z:1:1' });
    await roundTrip(fake);
    expect(offered).toEqual([]);
  });
});
