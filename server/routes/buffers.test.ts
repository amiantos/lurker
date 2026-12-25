// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import type { Express } from 'express';
import type { LurkerTestAgent } from '../test-utils/testApp.js';
import {
  setupTestDb,
  createTestApp,
  createAuthedAgent,
  createAnonAgent,
} from '../test-utils/testApp.js';

const ctx = setupTestDb('routes-buffers');

let app: Express;
let alice: LurkerTestAgent;
let bob: LurkerTestAgent;
let aliceId: number;
let netId: number;
let otherNetId: number;
let buffers: typeof import('../db/buffers.js');
let messages: typeof import('../db/messages.js');
let ircManager: typeof import('../services/irc/ircManager.js').default;

// What the hub was handed to announce: the frames themselves are its own
// handler's (wsHub's `buffer-renamed` branch), which the merge reuses.
const announced: Array<Record<string, unknown>> = [];
const onEvent = (e: Record<string, unknown>) => announced.push(e);

function dm(nick: string, text = 'hi', networkId = netId): number {
  buffers.ensureOpen(aliceId, networkId, nick);
  messages.insertMessage({
    networkId,
    target: nick,
    time: new Date().toISOString(),
    type: 'message',
    nick,
    text,
  });
  return buffers.getBuffer(aliceId, networkId, nick)!.id;
}

beforeAll(async () => {
  const { createUser } = await import('../db/users.js');
  const { createNetwork } = await import('../db/networks.js');
  buffers = await import('../db/buffers.js');
  messages = await import('../db/messages.js');
  ircManager = (await import('../services/irc/ircManager.js')).default;
  const { default: buffersRouter } = await import('./buffers.js');

  const a = createUser('buffers-alice');
  const b = createUser('buffers-bob');
  aliceId = a.id;
  const net = (userId: number, name: string) =>
    createNetwork(userId, { name, host: 'irc.example', port: 6697, tls: true, nick: 'me' })!.id;
  netId = net(a.id, 'libera');
  otherNetId = net(a.id, 'oftc');
  app = createTestApp({ '/api/buffers': buffersRouter });
  alice = await createAuthedAgent(app, a.id);
  bob = await createAuthedAgent(app, b.id);
  ircManager.on('event', onEvent);
});

afterEach(() => {
  announced.length = 0;
});

afterAll(() => {
  ircManager.off('event', onEvent);
  ctx.cleanup();
});

describe('POST /api/buffers/merge (#1007)', () => {
  it('requires auth, and both ends named', async () => {
    const anon = await createAnonAgent(app).post('/api/buffers/merge').send({});
    expect(anon.status).toBe(401);
    const into = dm('amy');
    for (const body of [{}, { intoBufferId: into }, { fromBufferId: into }, { from: 'amy' }]) {
      const res = await alice.post('/api/buffers/merge').send(body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('bad_request');
    }
  });

  it('merges by id, and announces it as a merge into the buffer that stays', async () => {
    const from = dm('ben_', 'as ben_');
    const into = dm('ben', 'as ben');
    const res = await alice
      .post('/api/buffers/merge')
      .send({ fromBufferId: from, intoBufferId: into });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ networkId: netId, bufferId: into, from: 'ben_', to: 'ben' });
    expect(buffers.getBuffer(aliceId, netId, 'ben_')).toBeUndefined();
    expect(messages.listMessages(netId, 'ben').map((m) => m.text)).toEqual(['as ben_', 'as ben']);
    expect(announced).toEqual([
      expect.objectContaining({
        type: 'buffer-renamed',
        userId: aliceId,
        networkId: netId,
        from: 'ben_',
        to: 'ben',
        bufferId: into,
        merged: true,
        mergedFromBufferId: from,
      }),
    ]);
  });

  it('merges by name, a closed buffer included, on the destination’s network', async () => {
    dm('cat_', 'long ago');
    buffers.close(aliceId, netId, 'cat_');
    // The same nick on another network is not the one meant.
    dm('cat_', 'elsewhere', otherNetId);
    const into = dm('cat', 'now');
    const res = await alice.post('/api/buffers/merge').send({ from: 'CAT_', intoBufferId: into });
    expect(res.status).toBe(200);
    expect(messages.listMessages(netId, 'cat').map((m) => m.text)).toEqual(['long ago', 'now']);
    expect(buffers.getBuffer(aliceId, otherNetId, 'cat_')).toBeDefined();

    const missing = await alice
      .post('/api/buffers/merge')
      .send({ from: 'nobody', intoBufferId: into });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('not_found');
  });

  it('says nothing to clients when the buffer that stays is closed', async () => {
    const from = dm('dee_');
    const into = dm('dee');
    buffers.close(aliceId, netId, 'dee_');
    buffers.close(aliceId, netId, 'dee');
    const res = await alice
      .post('/api/buffers/merge')
      .send({ fromBufferId: from, intoBufferId: into });
    expect(res.status).toBe(200);
    expect(announced).toEqual([]);
  });

  it('moves a mute with the history, and says the ignore lists changed', async () => {
    const ignores = await import('../db/ignoredMasks.js');
    const from = dm('eli_');
    const into = dm('eli');
    ignores.addRule({
      userId: aliceId,
      networkId: netId,
      rule: {
        mask: '*!*@*',
        channels: ['eli_'],
        pattern: null,
        patternKind: 'substr',
        levels: ['NOUNREAD'],
        isExcept: false,
        expiresAt: null,
      },
    });
    await alice.post('/api/buffers/merge').send({ fromBufferId: from, intoBufferId: into });
    expect(announced.map((e) => e.type)).toEqual(['ignore-lists-moved', 'buffer-renamed']);
    expect(announced[0]).toMatchObject({ scopes: [netId] });
    expect(ignores.listRules({ userId: aliceId, networkId: netId }).map((r) => r.channels)).toEqual(
      [['eli']],
    );
  });

  it('keeps the looser of the two history caps, as they are enforced', async () => {
    const retention = await import('../db/bufferRetention.js');
    const { setUserSetting, deleteUserSetting } = await import('../db/settings.js');
    let n = 0;
    const merged = async (from: number | null, into: number | null): Promise<number | null> => {
      n += 1;
      const a = dm(`cap${n}_`);
      const b = dm(`cap${n}`);
      retention.setBufferRetentionById(aliceId, a, from);
      retention.setBufferRetentionById(aliceId, b, into);
      const res = await alice.post('/api/buffers/merge').send({ fromBufferId: a, intoBufferId: b });
      expect(res.status).toBe(200);
      return retention.getBufferRetentionOverride(aliceId, b);
    };
    try {
      // The account keeps everything: a capped survivor would trim what the
      // other buffer kept by inheriting.
      setUserSetting(aliceId, 'data.retention.lines', 0);
      expect(await merged(null, 1000)).toBe(0);
      // And a capped buffer merged into one that keeps everything caps nothing.
      expect(await merged(1000, null)).toBeNull();
      setUserSetting(aliceId, 'data.retention.lines', 5000);
      expect(await merged(0, null)).toBe(0);
      expect(await merged(9000, null)).toBe(9000);
      expect(await merged(9000, 20000)).toBe(20000);
      expect(await merged(null, 1000)).toBe(5000);
      expect(await merged(1000, null)).toBeNull();
      expect(await merged(null, null)).toBeNull();
    } finally {
      deleteUserSetting(aliceId, 'data.retention.lines');
    }
  });

  it('refuses with a code, and changes nothing', async () => {
    const fay = dm('fay');
    const chan = dm('#fay');
    const far = dm('fay', 'x', otherNetId);
    const post = (body: Record<string, unknown>, agent = alice) =>
      agent.post('/api/buffers/merge').send(body);

    const same = await post({ fromBufferId: fay, intoBufferId: fay });
    expect([same.status, same.body.code]).toEqual([400, 'same_buffer']);
    const kind = await post({ fromBufferId: chan, intoBufferId: fay });
    expect([kind.status, kind.body.code]).toEqual([400, 'kind']);
    const net = await post({ fromBufferId: far, intoBufferId: fay });
    expect([net.status, net.body.code]).toEqual([400, 'different_network']);
    // Someone else's buffers are not there to merge, by id or by name.
    const theirs = await post({ fromBufferId: chan, intoBufferId: fay }, bob);
    expect([theirs.status, theirs.body.code]).toEqual([404, 'not_found']);
    const theirsByName = await post({ from: '#fay', intoBufferId: fay }, bob);
    expect(theirsByName.status).toBe(404);

    expect(announced).toEqual([]);
    expect(buffers.getBuffer(aliceId, netId, 'fay')!.id).toBe(fay);
    expect(buffers.getBuffer(aliceId, netId, '#fay')!.id).toBe(chan);
  });

  it('refuses a channel the user is in, or is on the way into', async () => {
    const from = dm('#here');
    const into = dm('#there');
    const original = ircManager.getConnection.bind(ircManager);
    ircManager.getConnection = ((userId: number, networkId: number) =>
      userId === aliceId && networkId === netId
        ? {
            mayBeJoined: (name: string) => name === '#here',
            isLeaving: (name: string) => name === '#leaving',
          }
        : null) as typeof ircManager.getConnection;
    try {
      const res = await alice
        .post('/api/buffers/merge')
        .send({ fromBufferId: from, intoBufferId: into });
      expect([res.status, res.body.code]).toEqual([409, 'joined']);
      expect(buffers.getBuffer(aliceId, netId, '#here')!.id).toBe(from);
      // A PART still unanswered: the channel goes on delivering until its echo.
      const leaving = dm('#leaving');
      const mid = await alice
        .post('/api/buffers/merge')
        .send({ fromBufferId: leaving, intoBufferId: into });
      expect([mid.status, mid.body.code]).toEqual([409, 'joined']);
      // The other way round is fine: the channel they are in is the one that stays.
      const ok = await alice
        .post('/api/buffers/merge')
        .send({ fromBufferId: into, intoBufferId: from });
      expect(ok.status).toBe(200);
    } finally {
      ircManager.getConnection = original;
    }
  });
});
