// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The connect snapshot carries no member list; it arrives as a `names` frame
// the first time a socket hydrates the buffer (lurker#1292). The memo is per
// socket, hence real sockets, two of them.
import '../../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { createUser } from '../../db/users.js';
import { createNetwork } from '../../db/networks.js';
import { createSession } from '../../db/sessions.js';
import { FakeIrcd } from '../../test-utils/fakeIrcd.js';
import { until } from '../../test-utils/until.js';

type Frame = Record<string, unknown>;

let ircManager: typeof import('../irc/ircManager.js').default;
let ircd: FakeIrcd;
let server: http.Server;
let url: string;
let userId: number;
let networkId: number;
let offlineNetworkId: number;

beforeAll(async () => {
  ircManager = (await import('../irc/ircManager.js')).default;
  const { attachWsHub } = await import('./wsHub.js');
  // The `before` page goes through the verb registry, which server.ts loads.
  await import('../verbs/index.js');
  ircd = await FakeIrcd.start({});
  userId = createUser('names-user').id;
  networkId = createNetwork(userId, {
    name: 'live',
    host: '127.0.0.1',
    port: ircd.port,
    tls: false,
    nick: 'namesuser',
    autoconnect: false,
  })!.id;
  offlineNetworkId = createNetwork(userId, {
    name: 'offline',
    host: '127.0.0.1',
    port: 1,
    tls: false,
    nick: 'namesuser',
    autoconnect: false,
  })!.id;
  // The hub attaches before the joins: its listeners mint the joins' buffer rows.
  server = http.createServer();
  attachWsHub(server, 'names-test-secret');
  server.listen(0);
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  server.unref();
  url = `ws://127.0.0.1:${address.port}/ws`;

  const conn = ircManager.startNetwork(userId, networkId)!;
  await until(() => conn.state === 'connected', 5000, 'connected');
  ircManager.joinChannel(userId, networkId, '#Big');
  ircManager.joinChannel(userId, networkId, '#small');
  await until(
    () => !conn.membersPending('#Big') && !conn.membersPending('#small'),
    5000,
    'names heard',
  );
  ircd.sendRaw('namesuser', ':alice!~a@peer.fake JOIN #Big');
  ircd.sendRaw('namesuser', ':bob!~b@peer.fake JOIN #Big');
  await until(() => conn.channelState('#Big')?.members.size === 3, 5000, 'alice and bob in');
}, 20000);

afterAll(async () => {
  server.close();
  ircManager.stopNetwork(userId, networkId);
  await ircd.close();
});

interface Client {
  frames: Frame[];
  send(frame: Frame): void;
  waitFor(pred: (f: Frame) => boolean, what: string): Promise<Frame>;
  close(): void;
}

const isNames = (target: string) => (f: Frame) =>
  f.kind === 'irc' && f.type === 'names' && String(f.target).toLowerCase() === target;

async function connect(since?: number): Promise<Client> {
  const { token } = createSession(userId);
  const ws = new WebSocket(since ? `${url}?since=${since}` : url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const frames: Frame[] = [];
  const waiters: Array<{ pred: (f: Frame) => boolean; resolve: (f: Frame) => void }> = [];
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as Frame;
    frames.push(frame);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].pred(frame)) waiters.splice(i, 1)[0].resolve(frame);
    }
  });
  const client: Client = {
    frames,
    send: (frame) => ws.send(JSON.stringify(frame)),
    waitFor: (pred, what) =>
      new Promise((resolve, reject) => {
        const hit = frames.find(pred);
        if (hit) return resolve(hit);
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `no ${what}; after the burst: ${afterBurst(client)
                  .map(
                    (f) => `${f.kind}${f.type ? `/${f.type}` : ''}${f.text ? `(${f.text})` : ''}`,
                  )
                  .join(', ')}`,
              ),
            ),
          3000,
        );
        waiters.push({
          pred,
          resolve: (f) => {
            clearTimeout(timer);
            resolve(f);
          },
        });
      }),
    close: () => ws.close(),
  };
  await client.waitFor((f) => f.kind === 'backlog-complete', 'backlog-complete');
  return client;
}

function afterBurst(client: Client): Frame[] {
  const end = client.frames.findIndex((f) => f.kind === 'backlog-complete');
  return client.frames.slice(end + 1);
}

describe('the connect snapshot has no member lists', () => {
  it('ships every live channel with members: [] and membersPending, and no names frame', async () => {
    const client = await connect();
    try {
      const snapshot = client.frames.find((f) => f.kind === 'snapshot')!;
      const networks = snapshot.networks as Array<Record<string, unknown>>;
      const live = networks.find((n) => n.networkId === networkId)!;
      const channels = live.channels as Array<Record<string, unknown>>;
      expect(channels.map((c) => String(c.name).toLowerCase()).sort()).toEqual(['#big', '#small']);
      for (const ch of channels) {
        expect(ch.members).toEqual([]);
        expect(ch.membersPending).toBe(true);
        expect(ch).toHaveProperty('topic');
        expect(ch).toHaveProperty('modes');
      }
      const offline = networks.find((n) => n.networkId === offlineNetworkId)!;
      expect(offline.channels).toEqual([]);
      expect(client.frames.some((f) => f.kind === 'irc' && f.type === 'names')).toBe(false);
    } finally {
      client.close();
    }
  });
});

describe('the list arrives with the first hydration', () => {
  it('history latest: a names frame with the full list precedes the reply, once per socket', async () => {
    const client = await connect();
    try {
      client.send({ type: 'history', mode: 'latest', networkId, target: '#big', limit: 50 });
      const reply = await client.waitFor(
        (f) => f.kind === 'history' && String(f.target).toLowerCase() === '#big',
        'history reply',
      );
      const names = client.frames.find(isNames('#big'))!;
      expect(names).toBeDefined();
      expect(names).not.toHaveProperty('membersPending');
      expect(names.networkId).toBe(networkId);
      expect(typeof names.time).toBe('string');
      const nicks = (names.members as Array<{ nick: string }>).map((m) => m.nick).sort();
      expect(nicks).toEqual(['alice', 'bob', 'namesuser']);
      // Casing is the server's.
      expect(names.target).toBe('#Big');
      expect(client.frames.indexOf(names)).toBeLessThan(client.frames.indexOf(reply));

      const before = afterBurst(client).filter(isNames('#big')).length;
      // A `before` page always names its anchor, as both clients send it.
      const oldest = (reply.events as Array<{ id: number }>)[0]?.id ?? 1;
      client.send({
        type: 'history',
        mode: 'before',
        networkId,
        target: '#big',
        before: oldest,
        limit: 50,
      });
      await client.waitFor(
        (f) =>
          f.kind === 'history' && f.mode === 'before' && String(f.target).toLowerCase() === '#big',
        'before reply',
      );
      client.send({ type: 'history', mode: 'latest', networkId, target: '#BIG', limit: 50 });
      await until(
        () => afterBurst(client).filter((f) => f.kind === 'history').length === 3,
        3000,
        'third reply',
      );
      expect(afterBurst(client).filter(isNames('#big')).length).toBe(before);
      expect(before).toBe(1);
    } finally {
      client.close();
    }
  });

  it('a second socket gets its own list; a jump (around) counts as an open', async () => {
    const a = await connect();
    const b = await connect();
    try {
      a.send({ type: 'history', mode: 'latest', networkId, target: '#small', limit: 50 });
      await a.waitFor(isNames('#small'), 'names on a');
      expect(afterBurst(b).some(isNames('#small'))).toBe(false);
      b.send({
        type: 'history',
        mode: 'around',
        networkId,
        target: '#small',
        anchorId: 1,
        limit: 20,
      });
      await b.waitFor(isNames('#small'), 'names on b');
      expect(afterBurst(a).filter(isNames('#small')).length).toBe(1);
    } finally {
      a.close();
      b.close();
    }
  });

  it('open-buffer on a channel we are in sends the list before the backlog', async () => {
    const client = await connect();
    try {
      client.send({ type: 'open-buffer', networkId, target: '#small' });
      // The burst already shipped #small as a shell `backlog`; the reply is a
      // second backlog, then the `buffer-opened` ack.
      const opened = await client.waitFor(
        (f) => f.kind === 'buffer-opened' && String(f.target).toLowerCase() === '#small',
        'buffer-opened',
      );
      const after = afterBurst(client);
      const backlog = after.find(
        (f) => f.kind === 'backlog' && String(f.target).toLowerCase() === '#small',
      )!;
      expect(backlog).toBeDefined();
      const names = after.find(isNames('#small'))!;
      expect(names).toBeDefined();
      expect(after.indexOf(names)).toBeLessThan(after.indexOf(backlog));
      expect(after.indexOf(backlog)).toBeLessThan(after.indexOf(opened));
      // The memo is shared by open-buffer and history.
      client.send({ type: 'history', mode: 'latest', networkId, target: '#small', limit: 50 });
      await client.waitFor(
        (f) => f.kind === 'history' && String(f.target).toLowerCase() === '#small',
        'history reply',
      );
      expect(afterBurst(client).filter(isNames('#small')).length).toBe(1);
    } finally {
      client.close();
    }
  });

  it('nothing for a DM, a channel we are not in, or a channel on an offline network', async () => {
    const client = await connect();
    try {
      client.send({ type: 'history', mode: 'latest', networkId, target: 'alice', limit: 50 });
      await client.waitFor((f) => f.kind === 'history' && f.target === 'alice', 'dm history');
      client.send({ type: 'history', mode: 'latest', networkId, target: '#elsewhere', limit: 50 });
      await client.waitFor(
        (f) => f.kind === 'history' && f.target === '#elsewhere',
        'unjoined history',
      );
      client.send({
        type: 'history',
        mode: 'latest',
        networkId: offlineNetworkId,
        target: '#small',
        limit: 50,
      });
      await client.waitFor(
        (f) => f.kind === 'history' && f.networkId === offlineNetworkId,
        'offline history',
      );
      expect(afterBurst(client).some((f) => f.kind === 'irc' && f.type === 'names')).toBe(false);
    } finally {
      client.close();
    }
  });

  it("a resume connect sends the list ahead of each live channel's gap frame", async () => {
    // A cursor before any row makes the gap the whole buffer, so each live
    // channel gets a real slice, not a shell. A client holding these buffers
    // never asks for history, so the list has to ride the slice.
    const client = await connect(1);
    try {
      const burst = client.frames;
      const end = burst.findIndex((f) => f.kind === 'backlog-complete');
      for (const chan of ['#big', '#small']) {
        const backlog = burst.findIndex(
          (f) => f.kind === 'backlog' && String(f.target).toLowerCase() === chan,
        );
        const names = burst.findIndex(isNames(chan));
        expect(backlog, `${chan} backlog`).toBeGreaterThan(-1);
        expect(backlog).toBeLessThan(end);
        expect((burst[backlog] as { mode?: string }).mode).not.toBe('shell');
        expect(names, `${chan} names`).toBeGreaterThan(-1);
        expect(names).toBeLessThan(backlog);
      }
      expect(burst.filter((f) => f.kind === 'irc' && f.type === 'names').length).toBe(2);
      // The resume list counts toward the memo.
      client.send({ type: 'history', mode: 'latest', networkId, target: '#big', limit: 50 });
      await client.waitFor(
        (f) => f.kind === 'history' && String(f.target).toLowerCase() === '#big',
        'history reply',
      );
      expect(afterBurst(client).some(isNames('#big'))).toBe(false);
    } finally {
      client.close();
    }
  });

  it('the names verb answers from server state, every time, for a channel we are in', async () => {
    const client = await connect();
    try {
      client.send({ type: 'names', networkId, target: '#BIG' });
      const first = await client.waitFor(isNames('#big'), 'names on request');
      expect((first.members as unknown[]).length).toBe(3);
      expect(first.target).toBe('#Big');
      client.send({ type: 'names', networkId, target: '#big' });
      await until(
        () => afterBurst(client).filter(isNames('#big')).length === 2,
        3000,
        'second answer',
      );
      // A malformed ask is refused, not dropped: a client that memoizes its ask
      // must learn it went nowhere.
      client.send({ type: 'names', networkId: 'three', target: '#big' });
      await client.waitFor((f) => f.kind === 'error' && f.text === 'unknown network', 'bad id');
      client.send({ type: 'names', networkId, target: 7 });
      await client.waitFor(
        (f) => f.kind === 'error' && String(f.text).includes('target'),
        'bad target',
      );
      // An unjoined channel and a DM get no answer; the history reply bounds the wait.
      client.send({ type: 'names', networkId, target: '#elsewhere' });
      client.send({ type: 'names', networkId, target: 'alice' });
      client.send({ type: 'history', mode: 'latest', networkId, target: 'alice', limit: 1 });
      await client.waitFor((f) => f.kind === 'history' && f.target === 'alice', 'dm history');
      expect(afterBurst(client).filter((f) => f.kind === 'irc' && f.type === 'names').length).toBe(
        2,
      );
    } finally {
      client.close();
    }
  });

  it('the 366 fan-out still reaches a socket that already holds the list', async () => {
    const client = await connect();
    try {
      client.send({ type: 'history', mode: 'latest', networkId, target: '#big', limit: 50 });
      await client.waitFor(isNames('#big'), 'names on hydration');
      const count = () => afterBurst(client).filter(isNames('#big')).length;
      expect(count()).toBe(1);
      // A prefix-mode change on ourselves republishes the list to everyone.
      ircd.sendRaw('namesuser', ':oper!~oper@peer.fake MODE #Big +o namesuser');
      await until(() => count() === 2, 5000, 'republished names');
    } finally {
      client.close();
    }
  });
});

// A client creates a buffer only from a frame that gives its id, and finds it
// by id from then on (CLIENT_PROTOCOL §5.2). So the id is on every frame that
// names a buffer, the ones that are not stored lines included.
describe('every frame that names a buffer carries its id', () => {
  it('in the connect burst: the channel list, and each buffer’s frame', async () => {
    const { resolveBuffer } = await import('../../db/bufferResolve.js');
    const bigId = resolveBuffer(userId, networkId, '#big')!.id;
    const client = await connect();
    try {
      const snapshot = client.frames.find((f) => f.kind === 'snapshot')!;
      const live = (snapshot.networks as Array<Record<string, unknown>>).find(
        (n) => n.networkId === networkId,
      )!;
      const channels = live.channels as Array<Record<string, unknown>>;
      expect(channels.find((c) => String(c.name).toLowerCase() === '#big')!.bufferId).toBe(bigId);
      const listed = client.frames.filter((f) => f.kind === 'backlog');
      expect(listed.length).toBeGreaterThan(0);
      expect(listed.filter((f) => typeof f.bufferId !== 'number')).toEqual([]);
    } finally {
      client.close();
    }
  });

  it('on a member list and a live event that is not stored', async () => {
    const { resolveBuffer } = await import('../../db/bufferResolve.js');
    const bigId = resolveBuffer(userId, networkId, '#big')!.id;
    const client = await connect();
    try {
      client.send({ type: 'names', networkId, target: '#BIG' });
      expect((await client.waitFor(isNames('#big'), 'names')).bufferId).toBe(bigId);
      const before = client.frames.length;
      ircd.sendRaw('namesuser', ':alice!~a@peer.fake MODE #Big +v bob');
      // The member list a mode change sends to every socket: not a stored line.
      const update = await client.waitFor(
        (f) => client.frames.indexOf(f) >= before && isNames('#big')(f),
        'the live names',
      );
      expect(update.bufferId).toBe(bigId);
    } finally {
      client.close();
    }
  });

  it('but not on an event for a target with no buffer', async () => {
    const client = await connect();
    try {
      ircd.sendRaw('namesuser', '@+typing=active :stranger!~s@peer.fake TAGMSG namesuser');
      const typing = await client.waitFor((f) => f.kind === 'irc' && f.type === 'typing', 'typing');
      expect(typing).not.toHaveProperty('bufferId');
    } finally {
      client.close();
    }
  });

  // A line the client draws needs a buffer to be drawn in, and a client holds
  // one only by id: a key exchange with someone there is no DM with.
  it('a status line for a target with no buffer goes to the network’s console', async () => {
    const { resolveBuffer } = await import('../../db/bufferResolve.js');
    const client = await connect();
    try {
      const conn = ircManager.getConnection(userId, networkId)!;
      conn.publishEphemeral({ type: 'e2e', level: 'info', target: 'nobody', text: 'keyed' });
      const line = await client.waitFor((f) => f.kind === 'irc' && f.type === 'e2e', 'e2e');
      expect(line.target).toBe(`:server:${networkId}`);
      expect(line.bufferId).toBe(resolveBuffer(userId, networkId, `:server:${networkId}`)!.id);
      expect(resolveBuffer(userId, networkId, 'nobody')).toBeUndefined();

      // With a buffer to name, it stays there.
      const before = client.frames.length;
      conn.publishEphemeral({ type: 'e2e', level: 'info', target: '#big', text: 'here' });
      const held = await client.waitFor(
        (f) => client.frames.indexOf(f) >= before && f.kind === 'irc' && f.type === 'e2e',
        'e2e in #big',
      );
      expect(held.bufferId).toBe(resolveBuffer(userId, networkId, '#big')!.id);
    } finally {
      client.close();
    }
  });
});
