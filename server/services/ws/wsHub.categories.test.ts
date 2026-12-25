// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Custom categories (#1531) over real sockets: every command answers with the
// whole state to every session of the user, a buffer has one home (a category,
// a favorite or a pin), and a refused change still echoes so the asker snaps back.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { setupTestDb } from '../../test-utils/testApp.js';

const testDb = setupTestDb('wshub-categories');

type Frame = Record<string, unknown>;
interface Category {
  id: number;
  name: string;
  collapsed: boolean;
  buffers: Array<{ networkId: number; target: string; bufferId: number }>;
}

let server: http.Server;
let userId: number;
let otherUserId: number;
let networkId: number;
let otherNetworkId: number;
let url: string;
let createSession: typeof import('../../db/sessions.js').createSession;
const bufferIds: Record<string, number> = {};

beforeAll(async () => {
  const { createUser } = await import('../../db/users.js');
  const { createNetwork } = await import('../../db/networks.js');
  const { ensureExists } = await import('../../db/buffers.js');
  const { resolveBuffer } = await import('../../db/bufferResolve.js');
  ({ createSession } = await import('../../db/sessions.js'));
  const { attachWsHub } = await import('./wsHub.js');

  userId = createUser('catuser').id;
  otherUserId = createUser('catother').id;
  const net = (uid: number, name: string) =>
    createNetwork(uid, { name, host: 'h', port: 6697, tls: true, nick: 'me' })!.id;
  networkId = net(userId, 'libera');
  const second = net(userId, 'oftc');
  otherNetworkId = net(otherUserId, 'theirs');
  for (const [nid, target] of [
    [networkId, '#ops'],
    [networkId, '#dev'],
    [networkId, 'alice'],
    [second, '#meta'],
  ] as const) {
    ensureExists(userId, nid, target);
    bufferIds[target] = resolveBuffer(userId, nid, target)!.id;
  }
  ensureExists(otherUserId, otherNetworkId, '#theirs');
  bufferIds['#theirs'] = resolveBuffer(otherUserId, otherNetworkId, '#theirs')!.id;

  server = http.createServer();
  attachWsHub(server, 'categories-test-secret');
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

interface Session {
  ws: WebSocket;
  frames: Frame[];
  /** Send a command and wait for the categories it answers with. */
  ask(msg: Frame): Promise<Category[]>;
  categories(): Category[];
  count(kind: string): number;
}

// A session, open once its snapshot is in. `frames` is everything it was sent.
async function session(forUser: number): Promise<Session> {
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
  const count = (kind: string) => frames.filter((f) => f.kind === kind).length;
  const categories = () =>
    (frames.filter((f) => f.kind === 'categories-changed').at(-1)?.categories ?? []) as Category[];
  return {
    ws,
    frames,
    count,
    categories,
    async ask(msg) {
      const before = count('categories-changed');
      ws.send(JSON.stringify(msg));
      await until(() => count('categories-changed') > before || undefined, `answer to ${msg.type}`);
      return categories();
    },
  };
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

const shape = (cats: Category[]) =>
  cats.map((c) => [c.name, ...c.buffers.map((b) => b.target)].join(' '));
const idOf = (cats: Category[], name: string) => cats.find((c) => c.name === name)!.id;
const place = (target: string, categoryId: number | null, nid = networkId) => ({
  type: 'set-buffer-category',
  networkId: nid,
  target,
  categoryId,
});

describe('custom categories', () => {
  it('seeds an empty list, then builds, fills and orders across sessions', async () => {
    const a = await session(userId);
    const b = await session(userId);
    const stranger = await session(otherUserId);
    try {
      expect(a.count('categories-changed')).toBe(1);
      expect(a.categories()).toEqual([]);

      await a.ask({ type: 'create-category', name: '  Work  ' });
      let cats = await a.ask({ type: 'create-category', name: 'Play' });
      expect(shape(cats)).toEqual(['Work', 'Play']);
      // A name already taken, in any case, and an empty one: nothing made.
      await a.ask({ type: 'create-category', name: 'work' });
      cats = await a.ask({ type: 'create-category', name: '   ' });
      expect(shape(cats)).toEqual(['Work', 'Play']);
      const work = idOf(cats, 'Work');
      const play = idOf(cats, 'Play');

      // Channels and DMs together, from more than one network.
      await a.ask(place('#ops', work));
      await a.ask(place('alice', work));
      await a.ask({ type: 'set-buffer-category', bufferId: bufferIds['#meta'], categoryId: work });
      cats = await a.ask(place('#dev', play));
      expect(shape(cats)).toEqual(['Work #ops alice #meta', 'Play #dev']);
      expect(cats[0].buffers[0]).toEqual({
        networkId,
        target: '#ops',
        bufferId: bufferIds['#ops'],
      });

      // One category per buffer: placing it again moves it, to the end.
      cats = await a.ask(place('#ops', play));
      expect(shape(cats)).toEqual(['Work alice #meta', 'Play #dev #ops']);

      // Order: the categories, and the rows of one.
      cats = await a.ask({ type: 'reorder-categories', ids: [play, work] });
      expect(shape(cats)).toEqual(['Play #dev #ops', 'Work alice #meta']);
      cats = await a.ask({
        type: 'reorder-category-buffers',
        categoryId: play,
        bufferIds: [bufferIds['#ops'], bufferIds['#dev']],
      });
      expect(shape(cats)).toEqual(['Play #ops #dev', 'Work alice #meta']);
      // A stale list (one row short, or a row that isn't there) writes nothing.
      await a.ask({ type: 'reorder-categories', ids: [work] });
      cats = await a.ask({
        type: 'reorder-category-buffers',
        categoryId: play,
        bufferIds: [bufferIds['#dev'], bufferIds['alice']],
      });
      expect(shape(cats)).toEqual(['Play #ops #dev', 'Work alice #meta']);

      // Fold and rename.
      await a.ask({ type: 'set-category-collapsed', id: work, collapsed: true });
      cats = await a.ask({ type: 'rename-category', id: work, name: 'Office' });
      expect(cats.find((c) => c.id === work)).toMatchObject({ name: 'Office', collapsed: true });
      // Onto a name another has: refused. Its own name in another case: taken.
      await a.ask({ type: 'rename-category', id: work, name: 'play' });
      cats = await a.ask({ type: 'rename-category', id: work, name: 'OFFICE' });
      expect(shape(cats)).toEqual(['Play #ops #dev', 'OFFICE alice #meta']);

      // The other session saw every answer; the stranger saw none.
      await until(
        () => (shape(b.categories())[1] === 'OFFICE alice #meta' ? true : undefined),
        'the second session',
      );
      expect(b.count('categories-changed')).toBe(a.count('categories-changed'));
      expect(stranger.count('categories-changed')).toBe(1);
      expect(stranger.categories()).toEqual([]);
    } finally {
      a.ws.close();
      b.ws.close();
      stranger.ws.close();
    }
  });

  it('is in the connect burst as it stands', async () => {
    const late = await session(userId);
    try {
      expect(shape(late.categories())).toEqual(['Play #ops #dev', 'OFFICE alice #meta']);
      expect(late.categories()[1].collapsed).toBe(true);
    } finally {
      late.ws.close();
    }
  });

  it('gives a buffer one home: a category, a favorite or a pin', async () => {
    const a = await session(userId);
    try {
      const play = idOf(a.categories(), 'Play');
      const favorites = () =>
        (
          (a.frames.filter((f) => f.kind === 'favorites-changed').at(-1)?.favorites ??
            []) as Array<{ target: string }>
        ).map((f) => f.target);
      const pins = () =>
        (a.frames.filter((f) => f.kind === 'pins-changed').at(-1)?.pinned ?? []) as string[];

      // Favoriting takes it out of its category…
      a.ws.send(JSON.stringify({ type: 'favorite-buffer', networkId, target: '#ops' }));
      await until(() => (shape(a.categories())[0] === 'Play #dev' ? true : undefined), '#ops out');
      expect(favorites()).toEqual(['#ops']);
      // …and filing it again unfavorites it.
      let cats = await a.ask(place('#ops', play));
      expect(shape(cats)[0]).toBe('Play #dev #ops');
      expect(favorites()).toEqual([]);

      // Pinning, the same both ways.
      a.ws.send(JSON.stringify({ type: 'pin-buffer', networkId, target: '#ops' }));
      await until(() => (shape(a.categories())[0] === 'Play #dev' ? true : undefined), 'pinned');
      expect(pins()).toEqual(['#ops']);
      cats = await a.ask(place('#ops', play));
      expect(shape(cats)[0]).toBe('Play #dev #ops');
      await until(() => (pins().length === 0 ? true : undefined), 'unpinned');

      // Taken out by hand, it is back under its network: in no category.
      cats = await a.ask(place('#ops', null));
      expect(shape(cats)[0]).toBe('Play #dev');
      // Out of none is no change, and is answered like any other.
      expect(shape(await a.ask(place('#ops', null)))[0]).toBe('Play #dev');
      cats = await a.ask(place('#ops', play));
    } finally {
      a.ws.close();
    }
  });

  it('refuses what is not the user’s, and what is not a row', async () => {
    const mine = await session(userId);
    const stranger = await session(otherUserId);
    try {
      const play = idOf(mine.categories(), 'Play');
      const was = shape(mine.categories());
      // Their buffer into my category, by name and by id. (A network that
      // isn't the sender's is dropped at the door, so nothing answers.)
      mine.ws.send(JSON.stringify(place('#theirs', play, otherNetworkId)));
      mine.ws.send(
        JSON.stringify({
          type: 'set-buffer-category',
          bufferId: bufferIds['#theirs'],
          categoryId: play,
        }),
      );
      // A server pseudo-buffer, and a category that isn't there.
      mine.ws.send(JSON.stringify(place(`:server:${networkId}`, play)));
      expect(shape(await mine.ask(place('alice', 999_999)))).toEqual(was);

      // My category, from their session: every verb.
      await stranger.ask(place('#theirs', play, otherNetworkId));
      await stranger.ask({ type: 'rename-category', id: play, name: 'Mine now' });
      await stranger.ask({ type: 'set-category-collapsed', id: play, collapsed: true });
      await stranger.ask({ type: 'reorder-categories', ids: [play] });
      expect(await stranger.ask({ type: 'delete-category', id: play })).toEqual([]);
      const still = await mine.ask({ type: 'reorder-categories', ids: [] });
      expect(shape(still)).toEqual(was);
      expect(still.find((c) => c.id === play)?.collapsed).toBe(false);
    } finally {
      mine.ws.close();
      stranger.ws.close();
    }
  });

  it('folds FRIENDS and FAVORITES, for every session and the next one', async () => {
    const a = await session(userId);
    const b = await session(userId);
    const sections = (s: Session) =>
      s.frames.filter((f) => f.kind === 'categories-changed').at(-1)?.sections as
        | Record<string, { collapsed: boolean }>
        | undefined;
    try {
      expect(sections(a)).toEqual({
        friends: { collapsed: false },
        favorites: { collapsed: false },
      });
      await a.ask({ type: 'set-section-collapsed', section: 'favorites', collapsed: true });
      await until(() => (b.count('categories-changed') > 1 ? true : undefined), 'echo to b');
      const folded = { friends: { collapsed: false }, favorites: { collapsed: true } };
      expect(sections(a)).toEqual(folded);
      expect(sections(b)).toEqual(folded);
      // A section that isn't one, and a fold with no value, write nothing.
      a.ws.send(
        JSON.stringify({ type: 'set-section-collapsed', section: 'networks', collapsed: true }),
      );
      a.ws.send(JSON.stringify({ type: 'set-section-collapsed', section: 'favorites' }));
      await a.ask({ type: 'set-section-collapsed', section: 'friends', collapsed: true });
      await a.ask({ type: 'set-section-collapsed', section: 'friends', collapsed: false });
      const c = await session(userId);
      expect(sections(c)).toEqual(folded);
      c.ws.close();
      // Another user's are their own.
      const stranger = await session(otherUserId);
      expect(sections(stranger)?.favorites).toEqual({ collapsed: false });
      stranger.ws.close();
    } finally {
      a.ws.close();
      b.ws.close();
    }
  });

  it('answers a filing it refuses, and one that changes nothing', async () => {
    const a = await session(userId);
    try {
      const play = idOf(a.categories(), 'Play');
      const was = shape(a.categories());
      for (const msg of [
        place(`:server:${networkId}`, play),
        { type: 'set-buffer-category', bufferId: 999_999, categoryId: play },
        { type: 'set-buffer-category', networkId, target: 'alice' },
        place('#nowhere', null),
      ]) {
        expect(shape(await a.ask(msg))).toEqual(was);
      }
    } finally {
      a.ws.close();
    }
  });

  it('makes a category with a buffer in it, in one step', async () => {
    const a = await session(userId);
    try {
      const was = shape(a.categories());
      const cats = await a.ask({
        type: 'create-category',
        name: 'Fresh',
        networkId,
        target: '#OPS',
      });
      expect(shape(cats).at(-1)).toBe('Fresh #ops');
      expect(shape(cats).filter((c) => c.includes('#ops'))).toHaveLength(1);
      // A name already taken makes nothing, and moves nothing.
      const again = await a.ask({
        type: 'create-category',
        name: 'fresh',
        networkId,
        target: 'alice',
      });
      expect(shape(again)).toEqual(shape(cats));
      // Put back as it was, for the tests after this one.
      await a.ask(place('#ops', idOf(cats, 'Play')));
      const play = (await a.ask({ type: 'delete-category', id: idOf(cats, 'Fresh') })).find(
        (c) => c.name === 'Play',
      )!;
      const order = ['#dev', '#ops'].map((t) => play.buffers.find((b) => b.target === t)!.bufferId);
      expect(
        shape(
          await a.ask({ type: 'reorder-category-buffers', categoryId: play.id, bufferIds: order }),
        ),
      ).toEqual(was);
    } finally {
      a.ws.close();
    }
  });

  it('takes a closed buffer out, and will not file one', async () => {
    const a = await session(userId);
    try {
      const play = idOf(a.categories(), 'Play');
      expect(shape(a.categories())[0]).toBe('Play #dev #ops');
      a.ws.send(JSON.stringify({ type: 'close-buffer', networkId, target: '#dev' }));
      await until(() => (shape(a.categories())[0] === 'Play #ops' ? true : undefined), 'closed');
      expect(shape(await a.ask(place('#dev', play)))[0]).toBe('Play #ops');
    } finally {
      a.ws.close();
    }
  });

  it('sends a deleted category’s buffers back to their networks', async () => {
    const a = await session(userId);
    try {
      const office = idOf(a.categories(), 'OFFICE');
      const cats = await a.ask({ type: 'delete-category', id: office });
      expect(shape(cats)).toEqual(['Play #ops']);
      // Nothing was closed: alice can be filed again.
      const { resolveBuffer } = await import('../../db/bufferResolve.js');
      expect(resolveBuffer(userId, networkId, 'alice')?.state).toBe('open');
      expect(shape(await a.ask(place('alice', idOf(cats, 'Play'))))).toEqual(['Play #ops alice']);
    } finally {
      a.ws.close();
    }
  });
});
