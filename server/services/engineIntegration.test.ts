// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The whole stack in one process: a real IrcConnection and scratch database,
// through the engine, against the fake ircd; then a second IrcConnection attached
// to the socket the first left behind, which is what a redeploy is to the engine.

// Must be imported first: redirects DATABASE_PATH before anything opens the db.
import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import db from '../db/index.js';
import * as messagesDb from '../db/messages.js';
import { createUser } from '../db/users.js';
import { createNetwork, setNetworkUserDisconnected } from '../db/networks.js';
import { getBuffer } from '../db/buffers.js';
import { CHANNEL_RENAME_CAP } from '../../shared/channelRename.js';
import { setUserPaused } from '../db/users.js';
import type { Network } from '../db/networks.js';
import { IrcConnection } from './irc/ircConnection.js';
import ircManager from './irc/ircManager.js';
import type { EngineServer } from '../engine/server.js';
import { DEFAULT_CAPS } from '../test-utils/fakeIrcd.js';
import type { FakeIrcd } from '../test-utils/fakeIrcd.js';
import { startEngineHarness } from '../test-utils/engineHarness.js';
import type { EngineHarness } from '../test-utils/engineHarness.js';
import { until as poll } from '../test-utils/until.js';
import { TestLink } from '../test-utils/engineLink.js';
import { instanceId } from '../db/instanceId.js';
import { EngineLink, engineConnectionId, isOurConnectionId } from './engineLink.js';
import { EngineTransport } from './engineTransport.js';
import { EventEmitter } from 'node:events';

// Spied so a test can ask whether the content probe was consulted (#1068).
vi.mock('../db/messages.js', { spy: true });

const SECRET = 'integration-secret';

let harness: EngineHarness;
let ircd: FakeIrcd;
let engine: EngineServer;
let network: Network;
let userId: number;
let engineId: string;

type Ev = Record<string, unknown>;
const managerEvents: Ev[] = [];

interface Row {
  id: number;
  type: string;
  target: string;
  text: string | null;
  nick: string | null;
}
const rows = (): Row[] =>
  db
    .prepare('SELECT id, type, target, text, nick FROM messages WHERE network_id = ? ORDER BY id')
    .all(network.id) as Row[];

const until = (pred: () => boolean, ms = 5000, what = 'condition') =>
  poll(pred, ms, what, () => {
    const conn = ircManager.getConnection(userId, network.id);
    return `conn.state=${conn?.state} link=${EngineLink.shared().state} states=${JSON.stringify(stateEvents(managerEvents))} held=${engine.held()}`;
  });

beforeAll(async () => {
  harness = await startEngineHarness({
    secret: SECRET,
    // Caps nothing requests at registration, for a later app version to discover
    // on an already-registered socket: one granted, one advertised then refused (#888).
    ircd: {
      caps: [
        ...DEFAULT_CAPS,
        'draft/channel-rename',
        'draft/unasked',
        'draft/refused',
        'draft/granted',
      ],
      refuse: ['draft/refused'],
    },
  });
  ircd = harness.ircd;
  engine = harness.engine;

  const user = createUser('engine-int');
  userId = user.id;
  network = createNetwork(user.id, {
    name: 'engine-int',
    host: '127.0.0.1',
    port: ircd.port,
    tls: 0,
    nick: 'lurk',
    autoconnect: 0,
    // A raw line the fake ircd answers harmlessly and that shows in what the client sent.
    connect_commands: 'PING connectcmd',
  })!;
  engineId = engineConnectionId(userId, network.id);
  ircManager.on('event', (e: Ev) => managerEvents.push(e));
});

afterAll(async () => {
  await harness.stop();
});

const sentBy = (nick: string) => ircd.client(nick)?.sent ?? [];
const stateEvents = (events: Ev[]) =>
  events.filter((e) => e.type === 'state').map((e) => e.state as string);

describe('IrcConnection through the engine', () => {
  let rowsBeforeDetach = 0;
  let sentBeforeDetach = 0;

  it('connects, persists, joins and runs its connect commands like a socket would', async () => {
    const events: Ev[] = [];
    const conn = new IrcConnection({ network, onEvent: (e) => events.push(e as Ev) });
    conn.connect();
    await until(() => conn.state === 'connected', 5000, 'connected');
    await until(() => sentBy('lurk').includes('PING connectcmd'), 5000, 'connect command');
    conn.join('#stay');
    conn.join('#gone');
    await until(
      () => conn.isChannelJoined('#stay') && conn.isChannelJoined('#gone'),
      5000,
      'joins',
    );
    const types = rows().map((r) => r.type);
    expect(types).toContain('notice');
    expect(types).toContain('motd');
    expect(rows().filter((r) => r.type === 'join' && r.nick === 'lurk')).toHaveLength(2);
    expect(
      rows().some((r) => r.type === 'notice' && (r.text ?? '').startsWith('Connecting to ')),
    ).toBe(true);
    expect(ircd.registrations.filter((r) => r.nick === 'lurk')).toHaveLength(1);
    expect(stateEvents(events)).toContain('connected');

    // A join provokes MODE #chan and, after 366, WHO #chan, the WHOs a round trip
    // apart. Wait for the last to reach the ircd before sampling the wire, or it counts as sent
    // after the detach, and a late MODE #stay as a fourth #stay state request on re-attach.
    // The socket is ordered, so WHO #gone implies the rest.
    await until(
      () => ['WHO #stay', 'WHO #gone'].every((l) => sentBy('lurk').includes(l)),
      5000,
      'join MODEs and WHOs on the wire',
    );

    rowsBeforeDetach = rows().length;
    sentBeforeDetach = sentBy('lurk').length;
    conn.detach();
    await until(() => conn.state === 'disconnected', 5000, 'detached');
    // The link is ordered, so once the engine has read the detach every ack is in;
    // the next test counts what the engine buffers from here (#1474).
    await until(() => engine.info(engineId)?.attached === false, 5000, 'the engine saw the detach');
    expect(engine.held()).toContain(engineId);
    expect(ircd.client('lurk')).toBeDefined();
    // A detach sends nothing, in particular no QUIT.
    expect(sentBy('lurk').slice(sentBeforeDetach)).toEqual([]);
  }, 30000);

  it('a new IrcConnection re-attaches with no new history and no re-registration', async () => {
    // The gap's traffic has to reach the engine before the re-attach, or it is live
    // traffic rather than backlog. A socket can hold small writes back (Nagle, ~40 ms
    // on Linux), so poll the engine's buffer instead of sleeping.
    const buffered = () => engine.info(engineId)?.bufferedLines ?? 0;
    const bufferedBefore = buffered();
    ircd.kick('#gone', 'lurk');
    ircd.say('peer', '#stay', 'while away');
    ircd.say('peer', 'lurk', 'dm while away');
    await until(() => buffered() >= bufferedBefore + 3, 5000, 'the engine buffered the gap');
    managerEvents.length = 0;

    // Through ircManager, so the autojoin listener is on.
    const conn = ircManager.startNetwork(userId, network.id)!;
    expect(conn).toBeTruthy();
    await until(() => conn.state === 'connected', 5000, 'reattached');
    await until(() => rows().length >= rowsBeforeDetach + 3, 5000, 'backlog persisted');

    // Not pinned, because they race: whether the restore's MODE/WHO replies surface
    // as transient `motd` rows, and whether the self-KICK for #gone persists a row
    // (the engine may already have reconciled #gone out of the replay).
    const added = rows().slice(rowsBeforeDetach);
    const messages = added.filter((r) => r.type === 'message');
    expect(messages.map((r) => [r.target, r.text])).toEqual([
      ['#stay', 'while away'],
      ['peer', 'dm while away'],
    ]);
    // The hand-over is at-least-once; no line may be stored twice (#829).
    const keys = added
      .filter((r) => r.type === 'message' || r.type === 'kick')
      .map((r) => `${r.type}:${r.target}:${r.text}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(added.filter((r) => r.type === 'kick').every((r) => r.target === '#gone')).toBe(true);

    expect(conn.currentNick).toBe('lurk');
    expect(conn.isChannelJoined('#stay')).toBe(true);
    expect(conn.isChannelJoined('#gone')).toBe(false);
    expect(stateEvents(managerEvents)).toContain('connected');
    expect(stateEvents(managerEvents)).not.toContain('disconnected');

    // Wait for the ircd to receive the restore's channel-state requests, three socket
    // hops away, not for a clock. The PRIVMSG is written once `live` has run its callbacks
    // (the manager's rejoin), so after anything a regression could send on the same
    // ordered socket; its arrival bounds the negative checks.
    const since = () => sentBy('lurk').slice(sentBeforeDetach);
    const stateRequests = () => since().filter((l) => /^(MODE|NAMES|TOPIC) #stay$/.test(l));
    await until(() => stateRequests().length >= 3, 5000, 'channel-state requests on the wire');
    await until(() => !conn.catchingUp, 5000, 'live');
    conn.say('#stay', 'back');
    await ircd.waitForLine((l) => /^PRIVMSG #stay :?back$/.test(l));

    expect(ircd.registrations.filter((r) => r.nick === 'lurk')).toHaveLength(1);
    expect(since().some((l) => /^(NICK|USER|CAP|JOIN) /.test(l))).toBe(false);
    expect(stateRequests().sort()).toEqual(['MODE #stay', 'NAMES #stay', 'TOPIC #stay']);
    expect(since().filter((l) => l === 'PING connectcmd')).toHaveLength(0);
    expect(ircd.client('lurk')!.channels.has('#gone')).toBe(false);
  }, 30000);

  it('losing the link to the engine re-attaches without a disconnect', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    managerEvents.length = 0;
    const rowsBefore = rows().length;
    const sentBefore = sentBy('lurk').length;
    // Caps read at the moment 'connected' fires, as the bouncer reads them.
    let capsAtConnected: string[] = [];
    const watchCaps = (e: Ev) => {
      if (e.type === 'state' && e.state === 'connected') {
        capsAtConnected = [...conn.client.network.cap.enabled].toSorted();
      }
    };
    ircManager.on('event', watchCaps);
    EngineLink.shared().simulateLoss();
    // The whole cycle can finish inside one poll interval, so read the trail of
    // state events instead of sampling conn.state.
    await until(
      () => {
        const trail = stateEvents(managerEvents);
        return (
          trail.includes('reconnecting') &&
          trail.lastIndexOf('connected') > trail.indexOf('reconnecting')
        );
      },
      5000,
      'reconnecting → connected',
    );
    expect(conn.state).toBe('connected');
    await new Promise((r) => setTimeout(r, 50));
    expect(stateEvents(managerEvents)).not.toContain('disconnected');
    // Every state on the way back is flagged as the engine link's, so an attached IRC
    // client is told nothing (bouncer.ts). The final 'connected' needs no flag: it
    // re-asserts the state the client was already in.
    const midway = managerEvents.filter((e) => e.type === 'state' && e.state !== 'connected');
    expect(midway.length).toBeGreaterThan(0);
    expect(midway.every((e) => e.engineLink === true)).toBe(true);
    // The replayed CAP exchange runs ahead of the 001, so the caps are back when
    // 'connected' fires. Otherwise the bouncer would withdraw and re-offer every
    // attached client's pass-through caps on each engine blip.
    expect(capsAtConnected.length).toBeGreaterThan(0);
    expect(capsAtConnected).toEqual([...conn.client.network.cap.enabled].toSorted());
    ircManager.off('event', watchCaps);
    expect(
      rows()
        .slice(rowsBefore)
        .filter((r) => r.type === 'error' || r.type === 'notice'),
    ).toEqual([]);
    expect(ircd.registrations.filter((r) => r.nick === 'lurk')).toHaveLength(1);
    expect(
      sentBy('lurk')
        .slice(sentBefore)
        .some((l) => /^(NICK|USER|CAP|QUIT) /.test(l)),
    ).toBe(false);
    ircd.say('peer', '#stay', 'after link loss');
    await until(
      () => rows().some((r) => r.text === 'after link loss'),
      5000,
      'message after re-attach',
    );
  }, 20000);

  it('skips a msgid it already has, in catch-up and after', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    const feed = (msgid: string, text: string) =>
      conn.client.connection.addReadBuffer(
        `@msgid=${msgid} :peer!~peer@peer.fake PRIVMSG #stay :${text}`,
      );
    const count = (text: string) => rows().filter((r) => r.text === text).length;
    conn.catchingUp = true;
    feed('dup-1', 'seen twice in catch-up');
    feed('dup-1', 'seen twice in catch-up');
    expect(count('seen twice in catch-up')).toBe(1);
    // A server can send a line twice with the same msgid.
    conn.catchingUp = false;
    feed('dup-2', 'steady state');
    feed('dup-2', 'steady state');
    expect(count('steady state')).toBe(1);
    // Catch-up must not drop an unseen line.
    conn.catchingUp = true;
    feed('fresh-1', 'new in catch-up');
    expect(count('new in catch-up')).toBe(1);
    conn.catchingUp = false;
  });

  it('skips a re-delivered line by its engine seq, with no content probe (#1068)', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    const probe = vi.mocked(messagesDb.hasRecentMessageLike);
    probe.mockClear();
    const count = (text: string) => rows().filter((r) => r.text === text).length;
    const buffered = () => engine.info(engineId)?.bufferedLines ?? 0;

    // The process dies between the row and the ack: the link is destroyed on the next
    // tick, ahead of the microtask that sends the ack, so the engine re-delivers the
    // line. A second line sent in that tick is backlog above the mark: the positive control.
    const untagged = (text: string) =>
      ircd.sendRaw('lurk', `:peer!~peer@peer.fake PRIVMSG #stay :${text}`);
    const onEvent = (e: Ev) => {
      if (e.type !== 'message' || e.text !== 'ack lost') return;
      ircManager.off('event', onEvent);
      process.nextTick(() => {
        untagged('while cut');
        EngineLink.shared().simulateLoss();
      });
    };
    ircManager.on('event', onEvent);
    managerEvents.length = 0;
    // Untagged, as Libera or ZNC send it: a msgid would settle the repeat through the index seek.
    untagged('ack lost');
    await until(() => count('ack lost') === 1, 5000, 'the line was stored once');
    await until(() => buffered() >= 2, 5000, 'the engine kept both unacked lines');
    const marks = () =>
      db
        .prepare('SELECT socket, seq FROM engine_marks WHERE network_id = ?')
        .all(network.id) as Array<{
        socket: string;
        seq: number;
      }>;
    expect(marks()).toHaveLength(1);
    expect(marks()[0].seq).toBeGreaterThan(0);

    await until(
      () => {
        const trail = stateEvents(managerEvents);
        return (
          trail.includes('reconnecting') &&
          trail.lastIndexOf('connected') > trail.indexOf('reconnecting')
        );
      },
      5000,
      'reconnecting → connected',
    );
    await until(() => !conn.catchingUp, 5000, 'live');
    await until(() => buffered() === 0, 5000, 'the backlog was acked');

    // The stored line is settled by the mark without the probe; the one above the
    // mark goes through the probe.
    expect(count('ack lost')).toBe(1);
    expect(count('while cut')).toBe(1);
    expect(probe.mock.calls.some((c) => c[4] === 'while cut')).toBe(true);
    expect(probe.mock.calls.some((c) => c[4] === 'ack lost')).toBe(false);
    // The only mark row is this socket's.
    expect(marks()).toHaveLength(1);
    ircd.sendRaw('lurk', ':peer!~peer@peer.fake PRIVMSG #stay :after the mark');
    await until(() => count('after the mark') === 1, 5000, 'a live line after re-attach');
  }, 20000);

  it('a link lost mid-batch brings back the batch and nothing beside it (#1286)', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    const count = (text: string) => rows().filter((r) => r.text === text).length;
    const buffered = () => engine.info(engineId)?.bufferedLines ?? 0;
    await until(() => buffered() === 0, 5000, 'nothing unacked before the batch');
    const peer = ':peer!~peer@peer.fake';
    // Every line the engine delivers, across however many transports.
    const delivered: string[] = [];
    const emit = vi.spyOn(EngineTransport.prototype, 'emit').mockImplementation(function (
      this: EngineTransport,
      name: string | symbol,
      ...args: unknown[]
    ) {
      if (name === 'line' && typeof args[0] === 'string') delivered.push(args[0]);
      return EventEmitter.prototype.emit.call(this, name, ...args);
    });
    const times = (text: string) => delivered.filter((l) => l.endsWith(`:${text}`)).length;

    // A plain line arrives mid-batch and is stored at once, while irc-framework still
    // holds the batch's first line. The link dies 50 ms later, once every pending ack
    // has been sent, and the batch ends with nobody attached.
    const onEvent = (e: Ev) => {
      if (e.type !== 'message' || e.text !== 'plain mid-batch') return;
      ircManager.off('event', onEvent);
      setTimeout(() => {
        EngineLink.shared().simulateLoss();
        ircd.sendRaw('lurk', `@batch=ml ${peer} PRIVMSG #stay :batched two`);
        ircd.sendRaw('lurk', ':fake.server BATCH -ml');
      }, 50);
    };
    ircManager.on('event', onEvent);
    managerEvents.length = 0;
    // A metadata value inside the batch, then a newer one outside it. Both are read
    // as they arrive, not when the batch ends.
    ircd.sendRaw('lurk', `${peer} BATCH +ml draft/multiline #stay`);
    ircd.sendRaw('lurk', '@batch=ml :fake.server METADATA lurk display-name * :Old');
    ircd.sendRaw('lurk', `@batch=ml ${peer} PRIVMSG #stay :batched one`);
    ircd.sendRaw('lurk', ':fake.server METADATA lurk display-name * :New');
    ircd.sendRaw('lurk', `${peer} PRIVMSG #stay :plain mid-batch`);

    await until(
      () => {
        const trail = stateEvents(managerEvents);
        return (
          trail.includes('reconnecting') &&
          trail.lastIndexOf('connected') > trail.indexOf('reconnecting')
        );
      },
      5000,
      'reconnecting → connected',
    );
    await until(() => !conn.catchingUp, 5000, 'live');
    await until(() => buffered() === 0, 5000, 'the backlog was acked');

    emit.mockRestore();
    // The batch's first line is delivered twice (the engine kept it), the plain line once.
    expect(count('batched one\nbatched two')).toBe(1);
    expect(count('plain mid-batch')).toBe(1);
    expect(times('batched one')).toBe(2);
    expect(times('batched two')).toBe(1);
    expect(times('plain mid-batch')).toBe(1);
    // The batch's metadata line is delivered twice and read once: the later value stands.
    expect(times('Old')).toBe(2);
    expect(conn.userMetadataRecord('lurk')?.['display-name']).toBe('New');
  }, 20000);

  it('restartNetwork dials afresh: no restore of the quitting session, no reconnect row', async () => {
    const before = ircManager.getConnection(userId, network.id)!;
    expect(before.state).toBe('connected');
    const rowsBefore = rows().length;
    managerEvents.length = 0;
    const conn = ircManager.restartNetwork(userId, network.id, 'restart in test')!;
    expect(conn).not.toBe(before);
    await until(() => conn.state === 'connected', 5000, 'reconnected after restart');
    await until(
      () => ircd.registrations.filter((r) => r.nick === 'lurk').length === 2,
      5000,
      'second registration',
    );
    const trail = stateEvents(managerEvents);
    expect(trail).not.toContain('reconnecting');
    const since = rows().slice(rowsBefore);
    expect(
      since.some((r) => r.type === 'notice' && (r.text ?? '').startsWith('Connecting to ')),
    ).toBe(true);
    expect(since.some((r) => (r.text ?? '').startsWith('Reconnecting in '))).toBe(false);
    expect(since.some((r) => r.type === 'error')).toBe(false);
    conn.join('#stay');
    await until(() => conn.isChannelJoined('#stay'), 5000, 'rejoined #stay');
  }, 20000);

  it('a disconnect during a link outage ends our side and does not come back when the link does', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    EngineLink.shared().simulateLoss();
    await until(() => conn.state !== 'connected', 5000, 'noticed the loss');
    ircManager.stopNetwork(userId, network.id, 'user clicked disconnect');
    expect(ircManager.getConnection(userId, network.id)).toBeNull();
    expect(conn.state).toBe('disconnected');
    await until(() => EngineLink.shared().state === 'ready', 5000, 'link back');
    // The close deferred by the outage goes out when the link returns, before
    // reconcile could adopt the socket.
    await until(() => !engine.held().includes(engineId), 5000, 'deferred close delivered');
    expect(ircManager.getConnection(userId, network.id)).toBeNull();
    const registrationsBefore = ircd.registrations.length;
    // The user clicking Connect, as the route does it (#1588).
    ircManager.connectAsked(userId, network.id);
    const again = ircManager.startNetwork(userId, network.id)!;
    await until(() => again.state === 'connected', 5000, 'redialed after user disconnect');
    expect(ircd.registrations.length).toBe(registrationsBefore + 1);
    again.join('#stay');
    await until(() => again.isChannelJoined('#stay'), 5000, 'back in #stay');
  }, 20000);

  it('a held connection nobody autoconnects is adopted on boot; a paused account gets closed', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    // A deploy: shutdown detaches, and a fresh process boots with a fresh link.
    ircManager.shutdown();
    expect(engine.held()).toContain(engineId);
    EngineLink.resetForTests();
    EngineLink.shared().start();
    await until(() => EngineLink.shared().state === 'ready', 5000, 'new link ready');
    managerEvents.length = 0;
    const rowsBefore = rows().length;
    expect(network.autoconnect).toBe(0);
    ircManager.initAll();
    // With autoconnect 0, initAll starts nothing itself; reconcile adopts what the engine kept.
    const adopted = ircManager.getConnection(userId, network.id);
    expect(adopted).not.toBeNull();
    await until(() => adopted!.state === 'connected', 5000, 'adopted connection attached');
    expect(
      rows()
        .slice(rowsBefore)
        .some((r) => (r.text ?? '').startsWith('Connecting to ')),
    ).toBe(false);

    ircManager.shutdown();
    expect(engine.held()).toContain(engineId);
    setUserPaused(userId, true);
    try {
      EngineLink.resetForTests();
      EngineLink.shared().start();
      await until(() => EngineLink.shared().state === 'ready', 5000, 'link ready again');
      ircManager.initAll();
      expect(ircManager.getConnection(userId, network.id)).toBeNull();
      await until(
        () => !engine.held().includes(engineId),
        5000,
        "engine closed the paused account's socket",
      );
      await until(() => ircd.client('lurk') === undefined, 5000, 'ircd saw it go');
    } finally {
      setUserPaused(userId, false);
    }
    const fresh = ircManager.startNetwork(userId, network.id)!;
    await until(() => fresh.state === 'connected', 5000, 'fresh connection for the next test');
  }, 30000);

  // The hello lists only what no other link claims, and a link the engine has not
  // yet seen die still claims what it held; the engine offers the session once that
  // link is gone. The corpse is a bare link that died silently, as a crashed process does.
  it('a session released after hello is adopted, or closed, without a restart (#894)', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    const corpse = async (): Promise<TestLink> => {
      const c = await TestLink.connect(EngineLink.shared().opts.port, SECRET, {
        instance: instanceId(),
      });
      c.send({
        op: 'connect',
        id: engineId,
        host: '127.0.0.1',
        port: ircd.port,
        tls: false,
        rejectUnauthorized: false,
      });
      await c.waitFor((f) => f.op === 'attached' && f.id === engineId);
      return c;
    };
    ircManager.shutdown();
    await until(() => engine.held().includes(engineId), 5000, 'engine holds the detached socket');
    let c = await corpse();
    EngineLink.resetForTests();
    EngineLink.shared().start();
    await until(() => EngineLink.shared().state === 'ready', 5000, 'new link ready');
    // The hello does not list it while the corpse still claims it.
    expect(EngineLink.shared().held).not.toContain(engineId);
    const rowsBefore = rows().length;
    const registrations = ircd.registrations.filter((r) => r.nick === 'lurk').length;
    ircManager.initAll();
    expect(ircManager.getConnection(userId, network.id)).toBeNull();
    c.kill();
    await until(
      () => ircManager.getConnection(userId, network.id)?.state === 'connected',
      5000,
      'adopted once the corpse was gone',
    );
    expect(
      rows()
        .slice(rowsBefore)
        .some((r) => (r.text ?? '').startsWith('Connecting to ')),
    ).toBe(false);
    expect(ircd.registrations.filter((r) => r.nick === 'lurk')).toHaveLength(registrations);

    ircManager.shutdown();
    await until(() => engine.held().includes(engineId), 5000, 'engine holds it again');
    c = await corpse();
    setUserPaused(userId, true);
    try {
      EngineLink.resetForTests();
      EngineLink.shared().start();
      await until(() => EngineLink.shared().state === 'ready', 5000, 'link ready again');
      ircManager.initAll();
      expect(ircManager.getConnection(userId, network.id)).toBeNull();
      c.kill();
      await until(
        () => !engine.held().includes(engineId),
        5000,
        "engine closed the paused account's socket",
      );
      await until(() => ircd.client('lurk') === undefined, 5000, 'ircd saw it go');
    } finally {
      setUserPaused(userId, false);
    }
    const fresh = ircManager.startNetwork(userId, network.id)!;
    await until(() => fresh.state === 'connected', 5000, 'fresh connection for the next test');
  }, 30000);

  it('a buffer closed while the link was down is PARTed on re-attach, not re-armed', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    conn.join('#leaving');
    await until(() => conn.isChannelJoined('#leaving'), 5000, 'joined #leaving');
    EngineLink.shared().simulateLoss();
    await until(() => conn.state !== 'connected', 5000, 'noticed the loss');
    // irc-framework's disconnected write() silently drops this PART.
    ircManager.partChannel(userId, network.id, '#leaving');
    await until(() => conn.state === 'connected', 8000, 'reattached');
    await until(() => !ircd.client('lurk')!.channels.has('#leaving'), 5000, 'the late PART landed');
    // The app's view settles after the ircd's: the join's 353/366 can replay from
    // the engine backlog after the PART went out, and upsertChannel puts the
    // channel back until the PART's echo removes it.
    await until(() => !conn.isChannelJoined('#leaving'), 5000, 'the app saw its PART');
    expect(conn.isChannelJoined('#stay')).toBe(true);
  }, 20000);

  // #1149
  it('holds queued lines across a link loss, and reports those dropped with the socket', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    process.env.LURKER_SEND_PACING = '1';
    try {
      const bursts = (from: number) =>
        sentBy('lurk')
          .slice(from)
          .filter((l) => l.includes('burst '))
          .map((l) => l.slice(l.indexOf('burst ')));
      const sentBefore = sentBy('lurk').length;
      // Five short lines fill the 10 s budget; the next two wait.
      for (let i = 0; i < 7; i++) ircManager.send(userId, network.id, '#stay', `burst ${i}`);
      await until(() => bursts(sentBefore).length >= 5, 5000, 'the burst went');
      expect(bursts(sentBefore).length).toBeLessThan(7);
      const atLoss = sentBy('lurk').length;
      EngineLink.shared().simulateLoss();
      await until(() => conn.state !== 'connected', 5000, 'noticed the loss');
      await until(() => conn.state === 'connected', 8000, 'reattached');
      await until(() => bursts(sentBefore).length === 7, 8000, 'the held lines went');
      expect(bursts(sentBefore)).toEqual(Array.from({ length: 7 }, (_, i) => `burst ${i}`));
      // MONITOR waits in the low lane (sendPacer.ts), so the held chat goes first.
      const after = () => sentBy('lurk').slice(atLoss);
      await until(
        () => after().some((l) => l.startsWith('MONITOR ')),
        8000,
        'the presence list was rebuilt',
      );
      const monitor = after().findIndex((l) => l.startsWith('MONITOR '));
      expect(after().findIndex((l) => l.includes('burst 5'))).toBeLessThan(monitor);

      const rowsBefore = rows().length;
      for (let i = 0; i < 8; i++) ircManager.send(userId, network.id, '#stay', `again ${i}`);
      ircd.drop('lurk');
      await until(
        () =>
          rows()
            .slice(rowsBefore)
            .some(
              (r) =>
                r.type === 'error' && !!r.text?.startsWith('not sent (connection dropped): again '),
            ),
        15000,
        'the dropped lines were reported',
      );
      await until(() => conn.state === 'connected', 15000, 'registered on the new socket');
    } finally {
      process.env.LURKER_SEND_PACING = '0';
    }
  }, 60000);

  // #829: the link can die inside reconcileEngine, after its ready check.
  // simulateLoss() destroys the socket synchronously while `state` is still
  // 'ready', and nothing here calls initAll(), so no second reconcile covers a
  // lost close.
  it('a reconcile close issued as the link dies is queued, not lost', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    ircManager.shutdown();
    await until(() => engine.held().includes(engineId), 5000, 'engine holds the detached socket');

    setUserPaused(userId, true);
    try {
      EngineLink.resetForTests();
      const link = EngineLink.shared();
      link.start();
      await until(() => link.state === 'ready', 5000, 'link ready');
      expect(link.held).toContain(engineId);

      link.simulateLoss();
      expect(link.state).toBe('ready'); // still inside the window
      ircManager.reconcileEngine();

      await until(() => link.state === 'ready', 8000, 'link back');
      await until(
        () => !engine.held().includes(engineId),
        8000,
        'the queued close reached the engine',
      );
      await until(() => ircd.client('lurk') === undefined, 5000, 'ircd saw it go');
    } finally {
      setUserPaused(userId, false);
    }
    const fresh = ircManager.startNetwork(userId, network.id)!;
    await until(() => fresh.state === 'connected', 8000, 'fresh connection for the next test');
  }, 30000);

  // #1588: a QUIT issued while the link was down never reached the engine, which
  // still holds the socket.
  it('closes, not adopts, a held socket for a network the user disconnected', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    ircManager.shutdown();
    await until(() => engine.held().includes(engineId), 5000, 'engine holds the detached socket');

    setNetworkUserDisconnected(network.id, userId, true);
    try {
      EngineLink.resetForTests();
      const link = EngineLink.shared();
      link.start();
      await until(() => link.state === 'ready', 5000, 'link ready');
      expect(link.held).toContain(engineId);

      ircManager.reconcileEngine();
      expect(ircManager.getConnection(userId, network.id)).toBeNull();
      await until(() => !engine.held().includes(engineId), 8000, 'the engine let it go');
      await until(() => ircd.client('lurk') === undefined, 5000, 'ircd saw it go');
    } finally {
      setNetworkUserDisconnected(network.id, userId, false);
    }
    const fresh = ircManager.startNetwork(userId, network.id)!;
    await until(() => fresh.state === 'connected', 8000, 'fresh connection for the next test');
  }, 30000);

  it('namespaces connection ids by instance and never adopts a foreign one', async () => {
    // Not `1:1`, the bare rowid pair every other Lurker would also mint.
    expect(engineId).toMatch(/^[0-9a-f]{32}:\d+:\d+$/);
    expect(engineId.endsWith(`:${userId}:${network.id}`)).toBe(true);
    expect(isOurConnectionId(engineId)).toBe(true);

    // Same rowids, different database.
    const foreign = `${'f'.repeat(32)}:${userId}:${network.id}`;
    expect(isOurConnectionId(foreign)).toBe(false);

    const link = EngineLink.shared();
    const heldSet = (link as unknown as { heldSet: Set<string> }).heldSet;
    heldSet.add(foreign);
    try {
      const before = ircManager.getConnection(userId, network.id);
      ircManager.reconcileEngine();
      // Neither adopted nor closed: the foreign id stays on the engine's books.
      expect(ircManager.getConnection(userId, network.id)).toBe(before);
      expect(heldSet.has(foreign)).toBe(true);
    } finally {
      heldSet.delete(foreign);
    }
  });

  // #858 (draft/channel-rename): the engine follows the rename too, or the next
  // app to attach is told it sits in a channel that no longer exists.
  it('follows a channel rename, and a restarted app finds the channel under its new name', async () => {
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    // Requested in the registration burst: a cap taken after the 001 comes back
    // late on every re-attach, and an attached IRC client sees it lost and regained.
    const asked = sentBy('lurk').filter(
      (l) => l.startsWith('CAP REQ') && l.includes(CHANNEL_RENAME_CAP),
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('server-time');

    conn.join('#before');
    await until(() => conn.isChannelJoined('#before'), 5000, 'joined #before');
    const id = getBuffer(userId, network.id, '#before')!.id;
    // ergo sends RENAME without a reason: two parameters.
    ircd.sendRaw('lurk', ':oper!o@peer.fake RENAME #before #after');
    await until(() => conn.isChannelJoined('#after'), 5000, 'followed the rename');
    expect(conn.isChannelJoined('#before')).toBe(false);
    expect(getBuffer(userId, network.id, '#before')).toBeUndefined();
    expect(getBuffer(userId, network.id, '#after')!.id).toBe(id);

    // A deploy: another app attaches to the held socket.
    ircManager.shutdown();
    await until(() => engine.held().includes(engineId), 5000, 'engine holds it');
    const next = ircManager.startNetwork(userId, network.id)!;
    await until(() => next.state === 'connected', 8000, 'reattached');
    await until(() => !next.catchingUp, 8000, 'live');
    expect(next.isChannelJoined('#after')).toBe(true);
    expect(next.isChannelJoined('#before')).toBe(false);
    // The replay names the channel as it is, so no second buffer row is minted.
    expect(getBuffer(userId, network.id, '#before')).toBeUndefined();
    expect(getBuffer(userId, network.id, '#after')!.id).toBe(id);
  }, 30000);

  // #888: the engine holds sockets across deploys, so a newly wanted cap would
  // otherwise wait for the next real reconnect.
  it('a newer app negotiates a cap on the held socket, and the engine keeps it', async () => {
    const CAP = 'draft/unasked';
    const conn = ircManager.getConnection(userId, network.id)!;
    expect(conn.state).toBe('connected');
    // The ircd advertises it, but this socket registered without it.
    expect(conn.client.network.cap.enabled).not.toContain(CAP);
    const registrations = ircd.registrations.filter((r) => r.nick === 'lurk').length;

    // A deploy: the replacing app wants one more cap than the socket negotiated.
    ircManager.shutdown();
    await until(() => engine.held().includes(engineId), 5000, 'engine holds it');
    const next = new IrcConnection({ network, onEvent: () => {} });
    next.client.requestCap(CAP);
    next.connect();
    await until(() => next.state === 'connected', 8000, 'reattached');
    await until(
      () => next.client.network.cap.enabled.includes(CAP),
      8000,
      'the cap was REQd and ACKed on the held socket',
    );
    expect(ircd.client('lurk')!.caps.has(CAP)).toBe(true);
    // Negotiated without reconnecting.
    expect(ircd.registrations.filter((r) => r.nick === 'lurk')).toHaveLength(registrations);

    // A third app that never asks still finds it on: the engine recorded the live
    // ACK and the replay carries it.
    next.detach();
    await until(() => next.state === 'disconnected', 5000, 'detached');
    const third = new IrcConnection({ network, onEvent: () => {} });
    third.connect();
    await until(() => third.state === 'connected', 8000, 'reattached again');
    expect(third.client.request_extra_caps).not.toContain(CAP);
    expect(third.client.network.cap.enabled).toContain(CAP);
    third.detach();
    await until(() => third.state === 'disconnected', 5000, 'detached again');

    const fresh = ircManager.startNetwork(userId, network.id)!;
    await until(() => fresh.state === 'connected', 8000, 'fresh connection for the next test');
  }, 30000);

  it('takes a NAK for an answer instead of re-asking on every re-attach (#888)', async () => {
    ircManager.shutdown();
    await until(() => engine.held().includes(engineId), 5000, 'engine holds it');
    const conn = new IrcConnection({ network, onEvent: () => {} });
    conn.client.requestCap('draft/refused');
    // A REQ is all-or-nothing: batching the two would NAK both and put this
    // grantable one in the refusal set for good.
    conn.client.requestCap('draft/granted');
    conn.connect();
    await until(() => conn.state === 'connected', 8000, 'reattached');
    await until(
      () => sentBy('lurk').includes('CAP REQ :draft/refused'),
      5000,
      'asked for the cap once',
    );
    await until(
      () => conn.client.network.cap.enabled.includes('draft/granted'),
      5000,
      'the grantable one was granted',
    );
    // Available but never enabled: the shape that would otherwise be re-asked forever.
    expect(conn.client.network.cap.available.has('draft/refused')).toBe(true);
    expect(conn.client.network.cap.enabled).not.toContain('draft/refused');
    const asked = () => sentBy('lurk').filter((l) => l.startsWith('CAP REQ')).length;
    const before = asked();

    // A link blip re-attaches this same connection object; the refusal set survives it.
    EngineLink.shared().simulateLoss();
    await until(() => conn.state !== 'connected', 5000, 'noticed the loss');
    await until(() => conn.state === 'connected', 8000, 'reattached again');
    // Bounds the negative: anything the restore sent precedes this PING on the
    // same ordered socket.
    conn.raw('PING capbound');
    await until(() => sentBy('lurk').includes('PING capbound'), 5000, 'the bound landed');
    expect(asked()).toBe(before);

    conn.detach();
    await until(() => conn.state === 'disconnected', 5000, 'detached');
    const fresh = ircManager.startNetwork(userId, network.id)!;
    await until(() => fresh.state === 'connected', 8000, 'fresh connection for the next test');
  }, 30000);

  it('ircManager.shutdown() detaches; dispose still QUITs', async () => {
    ircManager.shutdown();
    await new Promise((r) => setTimeout(r, 50));
    expect(engine.held()).toContain(engineId);
    expect(ircd.client('lurk')).toBeDefined();
    expect(sentBy('lurk').some((l) => l.startsWith('QUIT'))).toBe(false);

    const conn = ircManager.startNetwork(userId, network.id)!;
    await until(() => conn.state === 'connected', 5000, 'reattached after shutdown');
    // Hold the record: once the socket is gone, client() no longer finds it.
    const record = ircd.client('lurk')!;
    ircManager.disposeNetwork(userId, network.id, 'removed in test');
    await until(() => !engine.held().includes(engineId), 5000, 'engine released the socket');
    expect(record.sent.some((l) => l === 'QUIT :removed in test')).toBe(true);
    await until(() => ircd.client('lurk') === undefined, 5000, 'ircd saw the quit');
  }, 20000);
});
