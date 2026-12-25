// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { LurkerTestAgent } from '../test-utils/testApp.js';
import type { Express } from 'express';
import {
  setupTestDb,
  createTestApp,
  createAuthedAgent,
  createAnonAgent,
} from '../test-utils/testApp.js';
import type { User } from '../db/users.js';

const ctx = setupTestDb('routes-networks');

// Stand-in ircManager so route handlers can call into it without opening real
// IRC sockets. Methods record their calls so individual tests can assert on
// them; joinChannel/partChannel default to "connected" (true) but tests can
// flip them to false to exercise the 409 path.
const fakeManager = {
  calls: Array<unknown[]>(),
  reset() {
    this.calls = [];
    this.certAtDial = null;
    this.liveNetworkId = null;
  },
  startNetwork(userId: number, networkId: number) {
    this.calls.push(['startNetwork', userId, networkId]);
    // What the row looked like AT DIAL TIME. A certificate is presented during
    // the TLS handshake, so one written after this point misses the connect it
    // was created for — and that is the connect the user has to run
    // `CERT ADD` from. (#459)
    this.certAtDial = certOnRow(networkId);
  },
  stopNetwork(userId: number, networkId: number, reason: string) {
    this.calls.push(['stopNetwork', userId, networkId, reason]);
  },
  connectAsked(userId: number, networkId: number) {
    this.calls.push(['connectAsked', userId, networkId]);
  },
  restartNetwork(userId: number, networkId: number) {
    this.calls.push(['restartNetwork', userId, networkId]);
  },
  disposeNetwork(userId: number, networkId: number, reason: string) {
    this.calls.push(['disposeNetwork', userId, networkId, reason]);
  },
  // Records whether the row still existed: a DCC chat socket that outlived a
  // Disconnect has to be ended BEFORE the row goes, or the peer's next line
  // publishes into a network that no longer exists.
  endDccChats(userId: number, networkId: number, reason: string) {
    this.calls.push(['endDccChats', userId, networkId, reason, rowExists(networkId)]);
  },
  // Records whether the row was there when the change was announced: a bouncer
  // client is told about a new or edited network from its row, and a deleted
  // one by its absence.
  networkChanged(userId: number, networkId: number) {
    this.calls.push(['networkChanged', userId, networkId, rowExists(networkId)]);
  },
  joinChannel(userId: number, networkId: number, channel: string, key?: string) {
    this.calls.push(['joinChannel', userId, networkId, channel, key]);
    return this.joinReturn !== undefined ? this.joinReturn : true;
  },
  partChannel(userId: number, networkId: number, channel: string, reason: string) {
    this.calls.push(['partChannel', userId, networkId, channel, reason]);
    return this.partReturn !== undefined ? this.partReturn : true;
  },
  // A live connection for the metadata routes (#1189), when a test sets one.
  getConnection(userId: number, networkId: number) {
    return this.liveNetworkId === networkId
      ? {
          ownMetadataRefusal: () => null,
          ownMetadataOnServer: () => ({ 'display-name': 'On The Server' }),
          reconcileOwnMetadata: (asker?: string) =>
            this.calls.push(['reconcile', userId, networkId, asker]),
        }
      : null;
  },
  liveNetworkId: null as number | null,
  certAtDial: null as string | null,
  joinReturn: undefined as boolean | undefined,
  partReturn: undefined as boolean | undefined,
};

vi.mock('../services/irc/ircManager.js', () => ({ default: fakeManager }));

// Read straight from the row: the point is what was STORED by the time the dial
// went out, not what an API response said afterwards.
function certOnRow(networkId: number): string | null {
  const row = dbRef?.prepare('SELECT client_cert FROM networks WHERE id = ?').get(networkId) as
    | { client_cert: string | null }
    | undefined;
  return row?.client_cert ?? null;
}
function rowExists(networkId: number): boolean {
  return !!dbRef?.prepare('SELECT 1 FROM networks WHERE id = ?').get(networkId);
}
let dbRef: typeof import('../db/index.js').default | null = null;

let app: Express;
let aliceAgent: LurkerTestAgent;
let bobAgent: LurkerTestAgent;
let alice: User;
let bob: User;

beforeAll(async () => {
  const { createUser } = await import('../db/users.js');
  const router = (await import('./networks.js')).default;

  alice = createUser('net-alice');
  bob = createUser('net-bob');
  dbRef = (await import('../db/index.js')).default;
  app = createTestApp({ '/api/networks': router });
  aliceAgent = await createAuthedAgent(app, alice.id);
  bobAgent = await createAuthedAgent(app, bob.id);
});

afterAll(() => ctx.cleanup());

beforeEach(() => fakeManager.reset());

function makeNet(agent: LurkerTestAgent, fields: Record<string, unknown> = {}) {
  return agent.post('/api/networks').send({
    name: 'libera',
    host: 'irc.libera.chat',
    port: 6697,
    tls: true,
    nick: 'n',
    autoconnect: false,
    ...fields,
  });
}

describe('GET /api/networks', () => {
  it('requires auth', async () => {
    const res = await createAnonAgent(app).get('/api/networks');
    expect(res.status).toBe(401);
  });

  it("returns only the caller's networks, with secrets redacted", async () => {
    await makeNet(aliceAgent, { name: 'alice-net', server_password: 'shh' });
    await makeNet(bobAgent, { name: 'bob-net' });

    const res = await aliceAgent.get('/api/networks');
    expect(res.status).toBe(200);
    const names = res.body.networks.map((n: { name: string }) => n.name);
    expect(names).toContain('alice-net');
    expect(names).not.toContain('bob-net');
    const aliceNet = res.body.networks.find((n: { name: string }) => n.name === 'alice-net');
    expect(aliceNet.server_password).toBeUndefined();
    expect(aliceNet.has_password).toBe(true);
  });
});

describe('POST /api/networks', () => {
  it('rejects missing required fields', async () => {
    const res = await aliceAgent.post('/api/networks').send({ name: 'incomplete' });
    expect(res.status).toBe(400);
  });

  // Creating a network is the explicit "Save & connect" action, so it connects
  // now whether or not autoconnect is set. autoconnect only governs automatic
  // connection at cold-start / un-pause resume, not this initial setup.
  it('starts the connection on create when autoconnect is true', async () => {
    const res = await makeNet(aliceAgent, { autoconnect: true, name: 'autoconn' });
    expect(res.status).toBe(201);
    expect(fakeManager.calls.some(([m]) => m === 'startNetwork')).toBe(true);
  });

  it('announces the new network before connecting it', async () => {
    const res = await makeNet(aliceAgent, { name: 'announced' });
    expect(res.status).toBe(201);
    const id = res.body.network.id;
    const methods = fakeManager.calls.map(([m]) => m);
    expect(fakeManager.calls).toContainEqual(['networkChanged', alice.id, id, true]);
    expect(methods.indexOf('networkChanged')).toBeLessThan(methods.indexOf('startNetwork'));
  });

  it('still starts the connection on create when autoconnect is false (#186)', async () => {
    fakeManager.reset();
    const res = await makeNet(aliceAgent, { autoconnect: false, name: 'no-autoconn' });
    expect(res.status).toBe(201);
    expect(fakeManager.calls.some(([m]) => m === 'startNetwork')).toBe(true);
  });

  // The body goes to createNetwork unvalidated, and a client that sends a
  // number is taken at its word: 0 is off (it read as on until #894 found
  // it), and a null is "unset", which is the default — on.
  it('stores a numeric 0 as off and a null as the default', async () => {
    const off = await makeNet(aliceAgent, { autoconnect: 0, name: 'num-off' });
    expect(off.status).toBe(201);
    expect(off.body.network.autoconnect).toBe(false);
    const unset = await makeNet(aliceAgent, { autoconnect: null, name: 'null-unset' });
    expect(unset.status).toBe(201);
    expect(unset.body.network.autoconnect).toBe(true);
  });

  // The same null on an update means "unchanged", for all three flags: the
  // old coercion read it as false, which for `tls` turned "leave it" into
  // "drop the encryption".
  it('a null flag on PATCH leaves that flag alone', async () => {
    const net = await makeNet(aliceAgent, { autoconnect: false, tls: true, name: 'null-patch' });
    expect(net.status).toBe(201);
    const id = net.body.network.id;
    const nulls = await aliceAgent
      .patch(`/api/networks/${id}`)
      .send({ autoconnect: null, tls: null, trusted_certificates: null, nick: 'renamed' });
    expect(nulls.status).toBe(200);
    expect(nulls.body.network.autoconnect).toBe(false);
    expect(nulls.body.network.tls).toBe(true);
    expect(nulls.body.network.nick).toBe('renamed');
    const on = await aliceAgent.patch(`/api/networks/${id}`).send({ autoconnect: true });
    expect(on.body.network.autoconnect).toBe(true);
    const off = await aliceAgent.patch(`/api/networks/${id}`).send({ autoconnect: 0 });
    expect(off.body.network.autoconnect).toBe(false);
  });

  // Flood protection (#1193): on unless asked off, a boolean in the payload,
  // and a null on PATCH leaves it alone like the other flags.
  it('flood_protection is on by default, off when asked, and a PATCH flips it', async () => {
    const dflt = await makeNet(aliceAgent, { name: 'flood-default' });
    expect(dflt.status).toBe(201);
    expect(dflt.body.network.flood_protection).toBe(true);
    const off = await makeNet(aliceAgent, { name: 'flood-off', flood_protection: false });
    expect(off.body.network.flood_protection).toBe(false);
    const id = off.body.network.id;
    const left = await aliceAgent.patch(`/api/networks/${id}`).send({ flood_protection: null });
    expect(left.body.network.flood_protection).toBe(false);
    const on = await aliceAgent.patch(`/api/networks/${id}`).send({ flood_protection: true });
    expect(on.body.network.flood_protection).toBe(true);
    const listed = await aliceAgent.get('/api/networks');
    const row = listed.body.networks.find((n: { id: number }) => n.id === id);
    expect(row.flood_protection).toBe(true);
    const zero = await aliceAgent.patch(`/api/networks/${id}`).send({ flood_protection: 0 });
    expect(zero.body.network.flood_protection).toBe(false);
  });

  it('500s and does not connect if createNetwork returns undefined', async () => {
    const networksDb = await import('../db/networks.js');
    const spy = vi.spyOn(networksDb, 'createNetwork').mockReturnValueOnce(undefined);
    fakeManager.reset();
    try {
      const res = await makeNet(aliceAgent, { name: 'doomed-create' });
      expect(res.status).toBe(500);
      // A failed creation must not leave a dangling connection attempt behind.
      expect(fakeManager.calls.some(([m]) => m === 'startNetwork')).toBe(false);
    } finally {
      // Restore in finally so a thrown assertion can't leak the spy into later tests.
      spy.mockRestore();
    }
  });

  it('upserts default_channel into the channels list', async () => {
    const created = await makeNet(aliceAgent, { name: 'with-default', default_channel: '#dev' });
    expect(
      created.body.network.channels.find((c: { name: string }) => c.name === '#dev'),
    ).toBeTruthy();
  });

  // default_channel is a channel *list* (IRC's own "JOIN #a,#b" syntax), which is
  // how the first-run flow (#300) joins several at once. Before this, a
  // comma-separated value produced a single channel literally named "#a,#b".
  it('splits a comma-separated default_channel into one channel each', async () => {
    const created = await makeNet(aliceAgent, {
      name: 'multi-default',
      default_channel: '#lurker,#libera',
    });
    const names = created.body.network.channels.map((c: { name: string }) => c.name);
    expect(names).toContain('#lurker');
    expect(names).toContain('#libera');
    expect(names).not.toContain('#lurker,#libera');
  });

  it('tolerates whitespace, blanks, and case-insensitive repeats in default_channel', async () => {
    const created = await makeNet(aliceAgent, {
      name: 'messy-default',
      default_channel: ' #lurker ,, #Dev  #lurker,#LURKER ',
    });
    const names = created.body.network.channels.map((c: { name: string }) => c.name).toSorted();
    // Whitespace separates too (it's what people type), empties are dropped, and
    // a channel repeated in another casing is the same channel — the first
    // spelling seen is the one stored. Sorted because listChannels() picks the
    // row order, which isn't what this test is about.
    expect(names).toStrictEqual(['#Dev', '#lurker']);
  });

  // The native apps' network forms send the Channels field as typed; Join Channel
  // adds the # there, so people expect it here too (client sweep L17).
  it('gives bare names in default_channel a #', async () => {
    const created = await makeNet(aliceAgent, {
      name: 'bare-default',
      default_channel: 'lurker, linux',
    });
    const names = created.body.network.channels.map((c: { name: string }) => c.name).toSorted();
    expect(names).toStrictEqual(['#linux', '#lurker']);
  });

  // IRC's own syntax puts a channel's key after it, so a bare word beside a channel may be
  // a secret: prefixed, it would autojoin a public channel named after the key.
  it('takes default_channel as typed once any name has a prefix', async () => {
    const created = await makeNet(aliceAgent, {
      name: 'keyed-default',
      default_channel: '#secret hunter2',
    });
    const names = created.body.network.channels.map((c: { name: string }) => c.name).toSorted();
    expect(names).toStrictEqual(['#secret', 'hunter2']);
  });

  it('creates no channels when default_channel is absent or blank', async () => {
    const blank = await makeNet(aliceAgent, { name: 'blank-default', default_channel: '   ' });
    expect(blank.body.network.channels).toStrictEqual([]);
    const absent = await makeNet(aliceAgent, { name: 'absent-default' });
    expect(absent.body.network.channels).toStrictEqual([]);
  });

  it('allows disabling trusted-cert verification on create', async () => {
    const res = await makeNet(aliceAgent, { name: 'self-signed-ok', trusted_certificates: false });
    expect(res.status).toBe(201);
    expect(res.body.network.trusted_certificates).toBe(false);
  });
});

describe('paused accounts are read-only', () => {
  it('blocks every write with 403 but still serves reads', async () => {
    const { createUser, setUserPaused } = await import('../db/users.js');
    const paula = createUser('net-paula');
    const paulaAgent = await createAuthedAgent(app, paula.id);

    // Create a network while still active, capture its id, then pause.
    const net = await makeNet(paulaAgent, { name: 'paula-net' });
    expect(net.status).toBe(201);
    const netId = net.body.network.id;
    setUserPaused(paula.id, true);
    fakeManager.reset();

    // Reads still work — the sidebar must render for read-only browsing.
    const list = await paulaAgent.get('/api/networks');
    expect(list.status).toBe(200);

    // Every mutation is blocked with a clean 403, and no IRC call leaks through.
    expect((await paulaAgent.post(`/api/networks/${netId}/connect`)).status).toBe(403);
    expect((await paulaAgent.post(`/api/networks/${netId}/reconnect`)).status).toBe(403);
    expect(
      (await paulaAgent.post(`/api/networks/${netId}/join`).send({ channel: '#x' })).status,
    ).toBe(403);
    expect((await makeNet(paulaAgent, { name: 'should-fail' })).status).toBe(403);
    expect(fakeManager.calls.length).toBe(0);

    // Un-pausing restores write access.
    setUserPaused(paula.id, false);
    expect((await paulaAgent.post(`/api/networks/${netId}/connect`)).status).toBe(200);
    expect(fakeManager.calls.some(([m]) => m === 'startNetwork')).toBe(true);
  });
});

describe('PATCH /api/networks/:id', () => {
  it("404s on someone else's network", async () => {
    const bobNet = await makeNet(bobAgent, { name: 'bobs' });
    const res = await aliceAgent
      .patch(`/api/networks/${bobNet.body.network.id}`)
      .send({ nick: 'hacked' });
    expect(res.status).toBe(404);
  });

  it('updates allowed fields', async () => {
    const net = await makeNet(aliceAgent, { name: 'patchable' });
    const res = await aliceAgent
      .patch(`/api/networks/${net.body.network.id}`)
      .send({ nick: 'newnick', trusted_certificates: false });
    expect(res.status).toBe(200);
    expect(res.body.network.nick).toBe('newnick');
    expect(res.body.network.trusted_certificates).toBe(false);
    expect(fakeManager.calls).toContainEqual([
      'networkChanged',
      alice.id,
      net.body.network.id,
      true,
    ]);
  });

  it('announces nothing for an edit it refuses', async () => {
    const bobNet = await makeNet(bobAgent, { name: 'bobs-quiet' });
    fakeManager.reset();
    await aliceAgent.patch(`/api/networks/${bobNet.body.network.id}`).send({ nick: 'x' });
    expect(fakeManager.calls.some(([m]) => m === 'networkChanged')).toBe(false);
  });
});

describe('DELETE /api/networks/:id', () => {
  it('disposes the connection and deletes the row', async () => {
    const net = await makeNet(aliceAgent, { name: 'doomed' });
    const res = await aliceAgent.delete(`/api/networks/${net.body.network.id}`);
    expect(res.status).toBe(200);
    expect(fakeManager.calls.some(([m]) => m === 'disposeNetwork')).toBe(true);
    // DCC chats end while the row is still there (the trailing `true`).
    expect(fakeManager.calls).toContainEqual([
      'endDccChats',
      alice.id,
      net.body.network.id,
      'network removed',
      true,
    ]);
    // Announced once the row is gone, so the bouncer reads it as deleted.
    expect(fakeManager.calls).toContainEqual([
      'networkChanged',
      alice.id,
      net.body.network.id,
      false,
    ]);
    const list = await aliceAgent.get('/api/networks');
    expect(
      list.body.networks.find((n: { id: number }) => n.id === net.body.network.id),
    ).toBeUndefined();
  });

  it("404s on a network you don't own", async () => {
    const bobNet = await makeNet(bobAgent, { name: 'mine' });
    const res = await aliceAgent.delete(`/api/networks/${bobNet.body.network.id}`);
    expect(res.status).toBe(404);
  });
});

describe('connect / disconnect / reconnect', () => {
  it('start, stop, restart all 404 for foreign networks', async () => {
    const bobNet = await makeNet(bobAgent, { name: 'bobs-conn' });
    expect((await aliceAgent.post(`/api/networks/${bobNet.body.network.id}/connect`)).status).toBe(
      404,
    );
    expect(
      (await aliceAgent.post(`/api/networks/${bobNet.body.network.id}/disconnect`)).status,
    ).toBe(404);
    expect(
      (await aliceAgent.post(`/api/networks/${bobNet.body.network.id}/reconnect`)).status,
    ).toBe(404);
  });

  it('start / stop / restart route into ircManager for an owned network', async () => {
    const net = await makeNet(aliceAgent, { name: 'flap' });
    const id = net.body.network.id;
    fakeManager.reset();
    await aliceAgent.post(`/api/networks/${id}/connect`);
    await aliceAgent.post(`/api/networks/${id}/disconnect`).send({ reason: 'bye' });
    await aliceAgent.post(`/api/networks/${id}/reconnect`);
    const methods = fakeManager.calls.map(([m]) => m);
    // Connect and reconnect are the user asking, which ends a disconnect they
    // asked for earlier (#1588).
    expect(methods).toEqual([
      'connectAsked',
      'startNetwork',
      'stopNetwork',
      'connectAsked',
      'restartNetwork',
    ]);
  });
});

describe('join / part', () => {
  it('requires a channel name', async () => {
    const net = await makeNet(aliceAgent, { name: 'jp' });
    const id = net.body.network.id;
    expect((await aliceAgent.post(`/api/networks/${id}/join`).send({})).status).toBe(400);
    expect((await aliceAgent.post(`/api/networks/${id}/part`).send({})).status).toBe(400);
  });

  it('forwards an optional channel key to ircManager', async () => {
    const net = await makeNet(aliceAgent, { name: 'keyed' });
    const id = net.body.network.id;
    fakeManager.calls = [];
    expect(
      (await aliceAgent.post(`/api/networks/${id}/join`).send({ channel: '#x', key: 'sekret' }))
        .status,
    ).toBe(200);
    const call = fakeManager.calls.find(([m]) => m === 'joinChannel');
    expect(call).toEqual(['joinChannel', expect.any(Number), id, '#x', 'sekret']);
  });

  it('returns 409 when ircManager reports not-connected', async () => {
    const net = await makeNet(aliceAgent, { name: 'offline' });
    const id = net.body.network.id;
    fakeManager.joinReturn = false;
    fakeManager.partReturn = false;
    expect((await aliceAgent.post(`/api/networks/${id}/join`).send({ channel: '#x' })).status).toBe(
      409,
    );
    expect((await aliceAgent.post(`/api/networks/${id}/part`).send({ channel: '#x' })).status).toBe(
      409,
    );
    fakeManager.joinReturn = undefined;
    fakeManager.partReturn = undefined;
  });
});

describe('POST /api/networks/reorder', () => {
  it('rejects when ids is not an array', async () => {
    const res = await aliceAgent.post('/api/networks/reorder').send({ ids: 'oops' });
    expect(res.status).toBe(400);
  });

  it('returns 409 + current state on mismatched ids', async () => {
    const n1 = await makeNet(aliceAgent, { name: 'r1' });
    const res = await aliceAgent
      .post('/api/networks/reorder')
      .send({ ids: [n1.body.network.id, 999999] });
    expect(res.status).toBe(409);
    expect(Array.isArray(res.body.networks)).toBe(true);
  });

  it('rewrites order on a valid set', async () => {
    const reorderAgent = await createAuthedAgent(
      app,
      (await import('../db/users.js')).createUser('reorder-only').id,
    );
    const a = await makeNet(reorderAgent, { name: 'a' });
    const b = await makeNet(reorderAgent, { name: 'b' });
    const c = await makeNet(reorderAgent, { name: 'c' });
    const res = await reorderAgent.post('/api/networks/reorder').send({
      ids: [c.body.network.id, a.body.network.id, b.body.network.id],
    });
    expect(res.status).toBe(200);
    expect(res.body.networks.map((n: { name: string }) => n.name)).toEqual(['c', 'a', 'b']);
  });
});

// The instance network lockdown (#298). The predicate itself is covered in
// services/networkPolicy.test.ts; what's tested here is that every route which
// could get a user onto an off-list host actually consults it. Each of these was
// a bypass before it was closed.
describe('instance network lockdown', () => {
  let lockdownAgent: LurkerTestAgent;
  let carol: User;

  beforeAll(async () => {
    const { createUser } = await import('../db/users.js');
    carol = createUser('net-carol');
    lockdownAgent = await createAuthedAgent(app, carol.id);
  });

  beforeEach(async () => {
    const dbMod = (await import('../db/index.js')).default;
    dbMod.prepare('DELETE FROM instance_network').run();
    const { setAllowUserDefinedNetworks } = await import('../db/instanceSettings.js');
    const { createInstanceNetwork } = await import('../db/instanceNetworks.js');
    createInstanceNetwork({ name: 'Corp', host: 'irc.corp.example' });
    setAllowUserDefinedNetworks(false);
  });

  afterAll(async () => {
    const dbMod = (await import('../db/index.js')).default;
    dbMod.prepare('DELETE FROM instance_network').run();
    const { setAllowUserDefinedNetworks } = await import('../db/instanceSettings.js');
    setAllowUserDefinedNetworks(true);
  });

  it('refuses to create a network on an unlisted host', async () => {
    const res = await makeNet(lockdownAgent, { name: 'libera', host: 'irc.libera.chat' });
    expect(res.status).toBe(403);
    expect(fakeManager.calls.some(([m]) => m === 'startNetwork')).toBe(false);
  });

  it('still allows creating a network on a listed host', async () => {
    const res = await makeNet(lockdownAgent, { name: 'corp', host: 'irc.corp.example' });
    expect(res.status).toBe(201);
    expect(res.body.network.blocked).toBe(false);
  });

  // The bypass that makes the whole thing a formality if it's missed: create an
  // approved network, then simply edit its host to wherever you actually wanted.
  it('refuses to repoint an approved network at an unlisted host', async () => {
    const created = await makeNet(lockdownAgent, { name: 'corp', host: 'irc.corp.example' });
    const res = await lockdownAgent
      .patch(`/api/networks/${created.body.network.id}`)
      .send({ host: 'irc.libera.chat' });
    expect(res.status).toBe(403);
  });

  it('still allows editing everything else on an approved network', async () => {
    const created = await makeNet(lockdownAgent, { name: 'corp', host: 'irc.corp.example' });
    const res = await lockdownAgent
      .patch(`/api/networks/${created.body.network.id}`)
      .send({ nick: 'newnick' });
    expect(res.status).toBe(200);
    expect(res.body.network.nick).toBe('newnick');
  });

  describe('a network that predates the lockdown', () => {
    // Created while the instance was still open, then locked down underneath it.
    // The row survives — the policy blocks connections, it doesn't confiscate
    // networks or (via ON DELETE CASCADE) destroy their history.
    async function makeStranded() {
      const { setAllowUserDefinedNetworks } = await import('../db/instanceSettings.js');
      setAllowUserDefinedNetworks(true);
      const created = await makeNet(lockdownAgent, { name: 'old', host: 'irc.libera.chat' });
      setAllowUserDefinedNetworks(false);
      fakeManager.reset();
      return created.body.network.id as number;
    }

    it('is reported as blocked, and survives', async () => {
      const id = await makeStranded();
      const res = await lockdownAgent.get('/api/networks');
      const row = res.body.networks.find((n: { id: number }) => n.id === id);
      expect(row).toBeTruthy();
      expect(row.blocked).toBe(true);
    });

    it('cannot be connected', async () => {
      const id = await makeStranded();
      const res = await lockdownAgent.post(`/api/networks/${id}/connect`);
      expect(res.status).toBe(403);
      expect(fakeManager.calls.some(([m]) => m === 'startNetwork')).toBe(false);
    });

    it('cannot be reconnected', async () => {
      const id = await makeStranded();
      const res = await lockdownAgent.post(`/api/networks/${id}/reconnect`);
      expect(res.status).toBe(403);
      expect(fakeManager.calls.some(([m]) => m === 'restartNetwork')).toBe(false);
    });

    // Blocked is not the same as owned-by-the-admin: the user can still get rid
    // of it, which is their only way out if they don't want it sitting there.
    it('can still be deleted by its owner', async () => {
      const id = await makeStranded();
      const res = await lockdownAgent.delete(`/api/networks/${id}`);
      expect(res.status).toBe(200);
    });
  });
});

// CertFP (#459). The cert deliberately does NOT ride the PATCH allowlist, so
// these routes are the whole write surface — and the private key must never
// leave through any of the read ones.
describe('client certificate', () => {
  async function netWithCert(agent: LurkerTestAgent = aliceAgent) {
    const id = (await makeNet(agent, { name: `cert-${Math.random()}`, nick: 'certnick' })).body
      .network.id;
    const res = await agent.post(`/api/networks/${id}/certificate`).send({ mode: 'generate' });
    expect(res.status).toBe(200);
    return { id, res };
  }

  it('generates a pair and reports its fingerprint', async () => {
    const { res } = await netWithCert();
    expect(res.body.certificate.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.network.client_cert.sha256).toBe(res.body.certificate.sha256);
    // CN borrows the nick so the cert is recognisable in another client's list.
    expect(res.body.certificate.subject).toContain('certnick');
  });

  it('never ships the private key with a network payload', async () => {
    const { id } = await netWithCert();
    const listing = await aliceAgent.get('/api/networks');
    const mine = listing.body.networks.find((n: { id: number }) => n.id === id);
    expect(mine.client_cert.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(mine.client_key).toBeUndefined();
    expect(JSON.stringify(listing.body)).not.toContain('PRIVATE KEY');
  });

  it('imports an existing pair, keeping the fingerprint services already know', async () => {
    const { generateClientCert, describeClientCert } = await import('../utils/clientCert.js');
    const pair = await generateClientCert('elsewhere');
    const id = (await makeNet(aliceAgent, { name: 'import-me' })).body.network.id;
    const res = await aliceAgent
      .post(`/api/networks/${id}/certificate`)
      .send({ mode: 'import', cert: pair.cert, key: pair.key });
    expect(res.status).toBe(200);
    expect(res.body.certificate.sha256).toBe(describeClientCert(pair.cert).sha256);
  });

  it('rejects a mismatched pair with a message, not a stack trace', async () => {
    const { generateClientCert } = await import('../utils/clientCert.js');
    const [mine, theirs] = await Promise.all([generateClientCert('a'), generateClientCert('b')]);
    const id = (await makeNet(aliceAgent, { name: 'bad-import' })).body.network.id;
    const res = await aliceAgent
      .post(`/api/networks/${id}/certificate`)
      .send({ mode: 'import', cert: mine.cert, key: theirs.key });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/doesn't match/);
    expect(
      (await aliceAgent.get('/api/networks')).body.networks.find((n: { id: number }) => n.id === id)
        .client_cert,
    ).toBe(null);
  });

  // A certificate is presented during a TLS handshake; a plaintext network has
  // none, so attaching one would hand the user a fingerprint to register that
  // the network is never shown.
  it('refuses to attach a certificate to a plaintext network', async () => {
    const id = (await makeNet(aliceAgent, { name: 'plaintext', tls: false, port: 6667 })).body
      .network.id;
    const res = await aliceAgent.post(`/api/networks/${id}/certificate`).send({ mode: 'generate' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/TLS/);
  });

  // Turning TLS off would strand the network: every dial is then refused
  // because the certificate can't be presented, and PATCH can't clear it.
  it('refuses to turn TLS off while a certificate is attached', async () => {
    const { id } = await netWithCert();
    const res = await aliceAgent.patch(`/api/networks/${id}`).send({ tls: false });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/remove/i);
    // Still TLS, still connectable.
    const after = (await aliceAgent.get('/api/networks')).body.networks.find(
      (n: { id: number }) => n.id === id,
    );
    expect(after.tls).toBe(true);
    // And the order that does work.
    expect((await aliceAgent.delete(`/api/networks/${id}/certificate`)).status).toBe(200);
    expect((await aliceAgent.patch(`/api/networks/${id}`).send({ tls: false })).status).toBe(200);
  });

  // Archive import writes both columns verbatim, so a stored certificate that
  // doesn't parse is reachable without anyone pasting one. Reading as "no
  // certificate" would leave the user looking at a network that claims to have
  // none and refuses to connect because of one.
  it('says a stored certificate is unusable rather than pretending there is none', async () => {
    const { id } = await netWithCert();
    const db = (await import('../db/index.js')).default;
    db.prepare('UPDATE networks SET client_cert = ? WHERE id = ?').run('not a pem', id);
    const listed = (await aliceAgent.get('/api/networks')).body.networks.find(
      (n: { id: number }) => n.id === id,
    );
    expect(listed.client_cert).toEqual({ unusable: true });
    expect(listed.client_key).toBeUndefined();
  });

  // Half a pair refuses every dial too, so it must not read as a healthy
  // fingerprint (a Download link that 404s, next to a network that won't
  // connect) or as no certificate at all (nothing on screen to remove).
  it('calls half a stored pair unusable, whichever half is missing', async () => {
    const db = (await import('../db/index.js')).default;
    const read = async (id: number) =>
      (await aliceAgent.get('/api/networks')).body.networks.find((n: { id: number }) => n.id === id)
        .client_cert;

    const { id } = await netWithCert();
    db.prepare('UPDATE networks SET client_key = NULL WHERE id = ?').run(id);
    expect(await read(id)).toEqual({ unusable: true });

    const other = await netWithCert();
    db.prepare('UPDATE networks SET client_cert = NULL WHERE id = ?').run(other.id);
    expect(await read(other.id)).toEqual({ unusable: true });
    // ...and the export route agrees there is nothing to hand over.
    expect((await aliceAgent.get(`/api/networks/${other.id}/certificate/export`)).status).toBe(404);
  });

  // The reason this exists: every network's instructions are "connect with the
  // certificate, then register it from that connection". A certificate attached
  // after the network is created misses the first connect, which is the one the
  // user is sitting in front of.
  it('mints one during create, and has it stored before the dial goes out', async () => {
    const res = await makeNet(aliceAgent, {
      name: 'born-with-cert',
      nick: 'certborn',
      generate_client_cert: true,
    });
    expect(res.status).toBe(201);
    expect(res.body.network.client_cert.sha512).toMatch(/^[0-9a-f]{128}$/);
    // The assertion that matters — not that the row has a certificate now, but
    // that it had one when startNetwork ran.
    expect(fakeManager.certAtDial).toBeTruthy();
    expect(fakeManager.certAtDial).toContain('BEGIN CERTIFICATE');
  });

  // Someone arriving from another client already has a pair, and their
  // fingerprint is already registered — making them create the network first,
  // connect once without it, then attach, wastes exactly the connect this is
  // all about.
  it('takes an existing pair at create, and has it stored before the dial', async () => {
    const { generateClientCert, describeClientCert } = await import('../utils/clientCert.js');
    const pair = await generateClientCert('from-elsewhere');
    const res = await makeNet(aliceAgent, {
      name: 'born-imported',
      client_cert: pair.cert,
      client_key: pair.key,
    });
    expect(res.status).toBe(201);
    expect(res.body.network.client_cert.sha512).toBe(describeClientCert(pair.cert).sha512);
    expect(fakeManager.certAtDial).toContain('BEGIN CERTIFICATE');
  });

  it('rejects a bad pair at create, and creates nothing', async () => {
    const { generateClientCert } = await import('../utils/clientCert.js');
    const [mine, theirs] = await Promise.all([generateClientCert('a'), generateClientCert('b')]);
    const before = (await aliceAgent.get('/api/networks')).body.networks.length;
    const res = await makeNet(aliceAgent, {
      name: 'bad-pair-born',
      client_cert: mine.cert,
      client_key: theirs.key,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/doesn't match/);
    expect((await aliceAgent.get('/api/networks')).body.networks).toHaveLength(before);
  });

  it('refuses to be told to both mint and import', async () => {
    const { generateClientCert } = await import('../utils/clientCert.js');
    const pair = await generateClientCert('both');
    const res = await makeNet(aliceAgent, {
      name: 'both-born',
      generate_client_cert: true,
      client_cert: pair.cert,
      client_key: pair.key,
    });
    expect(res.status).toBe(400);
  });

  it('refuses to mint one for a plaintext network, and creates nothing', async () => {
    const before = (await aliceAgent.get('/api/networks')).body.networks.length;
    const res = await makeNet(aliceAgent, {
      name: 'plaintext-born',
      tls: false,
      port: 6667,
      generate_client_cert: true,
    });
    expect(res.status).toBe(400);
    expect((await aliceAgent.get('/api/networks')).body.networks).toHaveLength(before);
  });

  it('leaves a network without one when it was not asked for', async () => {
    const res = await makeNet(aliceAgent, { name: 'no-cert-asked' });
    expect(res.body.network.client_cert).toBe(null);
    expect(fakeManager.certAtDial).toBe(null);
  });

  it('rejects an unknown mode rather than silently doing nothing', async () => {
    const id = (await makeNet(aliceAgent, { name: 'bad-mode' })).body.network.id;
    const res = await aliceAgent.post(`/api/networks/${id}/certificate`).send({ mode: 'rotate' });
    expect(res.status).toBe(400);
  });

  it('exports the pair as the single file other clients keep on disk', async () => {
    const { id, res: gen } = await netWithCert();
    const res = await aliceAgent.get(`/api/networks/${id}/certificate/export`);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('.pem');
    expect(res.text).toContain('BEGIN PRIVATE KEY');
    expect(res.text).toContain('BEGIN CERTIFICATE');
    const { describeClientCert } = await import('../utils/clientCert.js');
    const cert = res.text.slice(res.text.indexOf('-----BEGIN CERTIFICATE-----'));
    expect(describeClientCert(cert).sha256).toBe(gen.body.certificate.sha256);
  });

  it('has nothing to export before a cert is attached', async () => {
    const id = (await makeNet(aliceAgent, { name: 'no-cert' })).body.network.id;
    expect((await aliceAgent.get(`/api/networks/${id}/certificate/export`)).status).toBe(404);
  });

  it('clears the pair on delete', async () => {
    const { id } = await netWithCert();
    const res = await aliceAgent.delete(`/api/networks/${id}/certificate`);
    expect(res.status).toBe(200);
    expect(res.body.network.client_cert).toBe(null);
    expect((await aliceAgent.get(`/api/networks/${id}/certificate/export`)).status).toBe(404);
  });

  // Ownership, on every verb: a fingerprint identifies its owner to services,
  // and the key IS the credential.
  it("refuses another user's network on every verb", async () => {
    const { id } = await netWithCert();
    expect(
      (await bobAgent.post(`/api/networks/${id}/certificate`).send({ mode: 'generate' })).status,
    ).toBe(404);
    expect((await bobAgent.get(`/api/networks/${id}/certificate/export`)).status).toBe(404);
    expect((await bobAgent.delete(`/api/networks/${id}/certificate`)).status).toBe(404);
    // ...and alice still has hers.
    expect((await aliceAgent.get(`/api/networks/${id}/certificate/export`)).status).toBe(200);
  });

  it('ignores a cert smuggled through a PATCH body', async () => {
    const id = (await makeNet(aliceAgent, { name: 'patch-smuggle' })).body.network.id;
    const res = await aliceAgent
      .patch(`/api/networks/${id}`)
      .send({ client_cert: 'not a pem', client_key: 'not a key', name: 'renamed' });
    expect(res.status).toBe(200);
    expect(res.body.network.name).toBe('renamed');
    expect(res.body.network.client_cert).toBe(null);
    expect((await aliceAgent.get(`/api/networks/${id}/certificate/export`)).status).toBe(404);
  });
});

// Proxy support (#303). Three things are being pinned here: the payload never
// carries the password, the two write paths refuse identically, and a PATCH is
// validated against the row it will PRODUCE rather than the body it received.
describe('network proxy', () => {
  const PROXY = {
    proxy_enabled: true,
    proxy_type: 'socks5',
    proxy_host: '127.0.0.1',
    proxy_port: 9050,
    proxy_username: 'u',
    proxy_password: 'sup3rsecret',
  };

  it('returns the proxy as parts with the password reduced to a boolean', async () => {
    const res = await makeNet(aliceAgent, { name: 'proxied', ...PROXY });
    expect(res.status).toBe(201);
    expect(res.body.network.proxy).toEqual({
      enabled: true,
      type: 'socks5',
      host: '127.0.0.1',
      port: 9050,
      username: 'u',
      has_password: true,
    });
    // Parts, not a URL, is what makes "leave blank to keep" possible in the
    // form — and the password must not survive the trip in any shape.
    expect(JSON.stringify(res.body)).not.toContain('sup3rsecret');
    expect(res.body.network.proxy_password).toBeUndefined();
    expect(res.body.network.proxy_host).toBeUndefined();
  });

  it('reports no proxy as null', async () => {
    const res = await makeNet(aliceAgent, { name: 'direct' });
    expect(res.body.network.proxy).toBeNull();
  });

  it('refuses an unusable proxy on create', async () => {
    const res = await makeNet(aliceAgent, {
      name: 'bad-proxy',
      ...PROXY,
      proxy_type: 'socks4',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/SOCKS4|proxy type/i);
  });

  it('accepts proxy details while the network stays direct', async () => {
    // A half-finished proxy is not an error: proxy_enabled is what decides, so
    // saving the form with the box unticked must work like any other draft.
    const res = await makeNet(aliceAgent, {
      name: 'draft-proxy',
      proxy_enabled: false,
      proxy_type: 'socks5',
      proxy_host: '',
    });
    expect(res.status).toBe(201);
    expect(res.body.network.proxy?.enabled ?? false).toBe(false);
  });

  it('refuses an unusable proxy on PATCH too', async () => {
    // A rule enforced on create but not on edit is a rule you can edit your way
    // around — the same reasoning the host lockdown's PATCH arm exists for.
    const created = await makeNet(aliceAgent, { name: 'patch-proxy' });
    const id = created.body.network.id;
    const res = await aliceAgent
      .patch(`/api/networks/${id}`)
      .send({ proxy_enabled: true, proxy_type: 'socks5', proxy_host: 'has a space' });
    expect(res.status).toBe(400);
  });

  // ⚠ A PATCH is partial. Switching a configured proxy back on sends only the
  // flag, and validating the BODY alone would refuse it for having no type.
  it('validates the row a PATCH will produce, not the body it received', async () => {
    const created = await makeNet(aliceAgent, { name: 'toggle-proxy', ...PROXY });
    const id = created.body.network.id;
    expect(
      (await aliceAgent.patch(`/api/networks/${id}`).send({ proxy_enabled: false })).status,
    ).toBe(200);
    const back = await aliceAgent.patch(`/api/networks/${id}`).send({ proxy_enabled: true });
    expect(back.status).toBe(200);
    expect(back.body.network.proxy).toMatchObject({ enabled: true, host: '127.0.0.1' });
  });

  it('leaves the stored password alone when a PATCH omits it', async () => {
    // The whole reason the columns are parts rather than a URL: changing the
    // port must not mean retyping a password the client was never given.
    const created = await makeNet(aliceAgent, { name: 'keep-pw', ...PROXY });
    const id = created.body.network.id;
    const res = await aliceAgent.patch(`/api/networks/${id}`).send({ proxy_port: 1080 });
    expect(res.status).toBe(200);
    expect(res.body.network.proxy).toMatchObject({ port: 1080, has_password: true });
  });

  // ⚠⚠ The regression the first cut shipped: the form sends all six proxy
  // columns on every save (it must — that is the only way it can send
  // proxy_enabled:false), and gating the lockdown on key PRESENCE made every
  // save 403 on a locked instance. It also trapped anyone whose stored proxy
  // the connect path refuses, since turning it off is itself a body that
  // mentions a proxy.
  it('allows an unrelated save that repeats the stored proxy, even when locked down', async () => {
    const { setAllowUserDefinedNetworks } = await import('../db/instanceSettings.js');
    const created = await makeNet(aliceAgent, { name: 'locked-repeat', ...PROXY });
    const id = created.body.network.id;
    setAllowUserDefinedNetworks(false);
    try {
      const res = await aliceAgent.patch(`/api/networks/${id}`).send({
        name: 'renamed-under-lockdown',
        proxy_enabled: true,
        proxy_type: 'socks5',
        proxy_host: '127.0.0.1',
        proxy_port: 9050,
        proxy_username: 'u',
      });
      expect(res.status).toBe(200);
      expect(res.body.network.name).toBe('renamed-under-lockdown');
    } finally {
      setAllowUserDefinedNetworks(true);
    }
  });

  it('compares the proxy by meaning, so a restated port in another shape is not a change', async () => {
    // validateProxy accepts a string port and any case of type, so a client
    // may legitimately send either — and a raw !== would read that as a change
    // and 403 a save that altered nothing.
    const { setAllowUserDefinedNetworks } = await import('../db/instanceSettings.js');
    const created = await makeNet(aliceAgent, { name: 'locked-restate', ...PROXY });
    const id = created.body.network.id;
    setAllowUserDefinedNetworks(false);
    try {
      const res = await aliceAgent.patch(`/api/networks/${id}`).send({
        name: 'restated',
        proxy_enabled: true,
        proxy_type: 'SOCKS5',
        proxy_host: '127.0.0.1',
        proxy_port: '9050',
        proxy_username: 'u',
      });
      expect(res.status).toBe(200);
    } finally {
      setAllowUserDefinedNetworks(true);
    }
  });

  it('always allows turning a proxy OFF, even when locked down', async () => {
    // Otherwise the network is both unconnectable and uneditable.
    const { setAllowUserDefinedNetworks } = await import('../db/instanceSettings.js');
    const created = await makeNet(aliceAgent, { name: 'locked-off', ...PROXY });
    const id = created.body.network.id;
    setAllowUserDefinedNetworks(false);
    try {
      const res = await aliceAgent.patch(`/api/networks/${id}`).send({ proxy_enabled: false });
      expect(res.status).toBe(200);
      expect(res.body.network.proxy?.enabled).toBe(false);
    } finally {
      setAllowUserDefinedNetworks(true);
    }
  });

  it('allows creating an ordinary network under lockdown with empty proxy fields', async () => {
    // What the add form sends for a network with no proxy configured.
    const { setAllowUserDefinedNetworks } = await import('../db/instanceSettings.js');
    setAllowUserDefinedNetworks(false);
    try {
      const res = await makeNet(aliceAgent, {
        name: 'irc.libera.chat',
        host: 'irc.libera.chat',
        proxy_enabled: false,
        proxy_type: 'socks5',
        proxy_host: '',
        proxy_port: 1080,
      });
      // Under lockdown with no presets the HOST allowlist refuses this first,
      // which is correct and unrelated. The claim under test is that the empty
      // proxy fields did NOT add a refusal of their own, so assert on WHICH
      // refusal came back rather than on the status alone.
      expect(res.body.error ?? '').not.toMatch(/proxy/i);
    } finally {
      setAllowUserDefinedNetworks(true);
    }
  });

  it('refuses a user-set proxy on a locked-down instance', async () => {
    // On a locked instance a proxy is a second, unapproved destination that
    // nothing else gates — the escape hatch the lockdown exists to close.
    const { setAllowUserDefinedNetworks } = await import('../db/instanceSettings.js');
    const created = await makeNet(aliceAgent, { name: 'locked-proxy' });
    const id = created.body.network.id;
    setAllowUserDefinedNetworks(false);
    try {
      const patched = await aliceAgent.patch(`/api/networks/${id}`).send({ proxy_enabled: true });
      expect(patched.status).toBe(403);
      const posted = await makeNet(aliceAgent, { name: 'locked-new', ...PROXY });
      expect(posted.status).toBe(403);
      // A body that says nothing about the proxy is unaffected by the switch.
      const renamed = await aliceAgent
        .patch(`/api/networks/${id}`)
        .send({ name: 'still-editable' });
      expect(renamed.status).toBe(200);
    } finally {
      setAllowUserDefinedNetworks(true);
    }
  });
});

describe('own metadata (#1189)', () => {
  it('saves the keys named, leaves the rest, and reconciles a live network', async () => {
    const net = (await makeNet(aliceAgent, { name: 'meta-net' })).body.network;
    fakeManager.liveNetworkId = net.id;
    const put = await aliceAgent.put(`/api/networks/${net.id}/metadata`).send({
      values: { 'display-name': ' Alice ', avatar: 'https://example.org/a/{size}.png' },
    });
    expect(put.status).toBe(200);
    expect(put.body.values).toEqual({
      'display-name': 'Alice',
      avatar: 'https://example.org/a/{size}.png',
    });
    expect(put.body.live).toEqual({ 'display-name': 'On The Server' });
    // The user's own act: its FAILs reach the user.
    expect(fakeManager.calls).toContainEqual(['reconcile', alice.id, net.id, 'user']);

    // An empty value unsets one key; the other stays.
    const unset = await aliceAgent
      .put(`/api/networks/${net.id}/metadata`)
      .send({ values: { avatar: '' } });
    expect(unset.body.values).toEqual({ 'display-name': 'Alice' });

    const got = await aliceAgent.get(`/api/networks/${net.id}/metadata`);
    expect(got.body.values).toEqual({ 'display-name': 'Alice' });
    expect(got.body.unset).toEqual(['avatar']);
    expect(got.body.avatarPreview).toBeNull();

    const cleared = await aliceAgent.delete(`/api/networks/${net.id}/metadata`);
    expect(cleared.body.values).toEqual({});
    expect(cleared.body.unset.toSorted()).toEqual([
      'avatar',
      'color',
      'display-name',
      'homepage',
      'pronouns',
      'status',
      'timezone',
    ]);
  });

  it('refuses a change unless it can go now, and saves nothing', async () => {
    const net = (await makeNet(aliceAgent, { name: 'meta-down' })).body.network;
    const put = await aliceAgent
      .put(`/api/networks/${net.id}/metadata`)
      .send({ values: { pronouns: 'they/them' } });
    expect(put.status).toBe(409);
    expect(put.body.error).toBe('not connected');
    expect((await aliceAgent.delete(`/api/networks/${net.id}/metadata`)).status).toBe(409);
    const got = await aliceAgent.get(`/api/networks/${net.id}/metadata`);
    expect(got.body.values).toEqual({});
    expect(got.body.unset).toEqual([]);
    expect(got.body.live).toBeNull();
  });

  it('refuses a value Lurker would not show, and saves nothing of that request', async () => {
    const net = (await makeNet(aliceAgent, { name: 'meta-bad' })).body.network;
    fakeManager.liveNetworkId = net.id;
    const res = await aliceAgent.put(`/api/networks/${net.id}/metadata`).send({
      values: { pronouns: 'they/them', homepage: 'javascript:alert(1)' },
    });
    expect(res.status).toBe(400);
    expect(res.body.key).toBe('homepage');
    const got = await aliceAgent.get(`/api/networks/${net.id}/metadata`);
    expect(got.body.values).toEqual({});
  });

  it('keeps a key named like an Object property', async () => {
    const net = (await makeNet(aliceAgent, { name: 'meta-proto' })).body.network;
    fakeManager.liveNetworkId = net.id;
    const res = await aliceAgent
      .put(`/api/networks/${net.id}/metadata`)
      .set('Content-Type', 'application/json')
      .send('{"values":{"__proto__":"a value","constructor":"another"}}');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.values).toSorted()).toEqual(['__proto__', 'constructor']);
  });

  it("is the network owner's only", async () => {
    const net = (await makeNet(aliceAgent, { name: 'meta-mine' })).body.network;
    expect((await bobAgent.get(`/api/networks/${net.id}/metadata`)).status).toBe(404);
    expect(
      (await bobAgent.put(`/api/networks/${net.id}/metadata`).send({ values: {} })).status,
    ).toBe(404);
    expect((await bobAgent.delete(`/api/networks/${net.id}/metadata`)).status).toBe(404);
  });
});

// An account held to a host list (shared/accountRestrictions.ts) on an
// otherwise open instance: the same gates as the lockdown, per account.
describe('account network restrictions', () => {
  let heldAgent: LurkerTestAgent;
  let held: User;

  beforeAll(async () => {
    const { createUser, setUserRestrictions } = await import('../db/users.js');
    held = createUser('net-held');
    setUserRestrictions(held.id, { networks: ['irc.lurker.chat'], uploads: true });
    heldAgent = await createAuthedAgent(app, held.id);
  });

  beforeEach(() => fakeManager.reset());

  it('refuses to create a network off the list, naming the account as the reason', async () => {
    const res = await makeNet(heldAgent, { name: 'libera', host: 'irc.libera.chat' });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/this account/);
    expect(fakeManager.calls.some(([m]) => m === 'startNetwork')).toBe(false);
  });

  it('creates a network on the list', async () => {
    const res = await makeNet(heldAgent, { name: 'home', host: 'IRC.Lurker.Chat' });
    expect(res.status).toBe(201);
    expect(res.body.network.blocked).toBe(false);
  });

  // A proxy of the user's own is a destination the list never named: an
  // older proxied row on an allowed host reads as blocked and Connect says
  // why, rather than answering ok and failing at the dial.
  it('marks a proxied row blocked and refuses to connect it, naming the proxy', async () => {
    const { createNetwork } = await import('../db/networks.js');
    const row = createNetwork(held.id, {
      name: 'home-via-proxy',
      host: 'irc.lurker.chat',
      port: 6697,
      tls: true,
      nick: 'n',
      proxy_enabled: true,
      proxy_type: 'socks5',
      proxy_host: '127.0.0.1',
      proxy_port: 1080,
    })!;
    const list = await heldAgent.get('/api/networks');
    const mine = list.body.networks.find((n: { id: number }) => n.id === row.id);
    expect(mine.blocked).toBe(true);
    const connect = await heldAgent.post(`/api/networks/${row.id}/connect`);
    expect(connect.status).toBe(403);
    expect(connect.body.error).toMatch(/proxy/);
    expect(fakeManager.calls.some(([m]) => m === 'startNetwork')).toBe(false);
  });

  it('refuses to repoint a listed network off the list', async () => {
    const created = await makeNet(heldAgent, { name: 'home2', host: 'irc.lurker.chat' });
    const res = await heldAgent
      .patch(`/api/networks/${created.body.network.id}`)
      .send({ host: 'irc.libera.chat' });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/this account/);
  });

  it("refuses a proxy of the account's own", async () => {
    const created = await makeNet(heldAgent, { name: 'home3', host: 'irc.lurker.chat' });
    const res = await heldAgent.patch(`/api/networks/${created.body.network.id}`).send({
      proxy_enabled: true,
      proxy_type: 'socks5',
      proxy_host: '127.0.0.1',
      proxy_port: 9050,
    });
    expect(res.status).toBe(403);
  });

  // Restricted after the fact: the row survives, reads as blocked, and cannot
  // connect — the lockdown's contract, per account.
  describe('a network the account owned before it was restricted', () => {
    async function makeStranded(): Promise<number> {
      const { setUserRestrictions } = await import('../db/users.js');
      setUserRestrictions(held.id, { networks: null, uploads: true });
      const created = await makeNet(heldAgent, { name: 'old', host: 'irc.libera.chat' });
      setUserRestrictions(held.id, { networks: ['irc.lurker.chat'], uploads: true });
      fakeManager.reset();
      return created.body.network.id as number;
    }

    it('is reported as blocked, and survives', async () => {
      const id = await makeStranded();
      const res = await heldAgent.get('/api/networks');
      const row = res.body.networks.find((n: { id: number }) => n.id === id);
      expect(row).toBeTruthy();
      expect(row.blocked).toBe(true);
    });

    it('cannot be connected or reconnected', async () => {
      const id = await makeStranded();
      expect((await heldAgent.post(`/api/networks/${id}/connect`)).status).toBe(403);
      expect((await heldAgent.post(`/api/networks/${id}/reconnect`)).status).toBe(403);
      expect(fakeManager.calls.some(([m]) => m === 'startNetwork')).toBe(false);
      expect(fakeManager.calls.some(([m]) => m === 'restartNetwork')).toBe(false);
    });

    it('is not blocked for a different, unrestricted account', async () => {
      const res = await makeNet(aliceAgent, { name: 'alice-libera', host: 'irc.libera.chat' });
      expect(res.status).toBe(201);
      expect(res.body.network.blocked).toBe(false);
    });
  });
});
