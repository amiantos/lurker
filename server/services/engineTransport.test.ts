// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Must be first: the engine link reads this instance's id from the database,
// so importing it opens one.
import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import IRC from 'irc-framework';
import type { Client, ConnectOptions } from 'irc-framework';
import { EngineServer } from '../engine/server.js';
import { FakeIrcd } from '../test-utils/fakeIrcd.js';
import { EngineLink } from './engineLink.js';
import { until as poll } from '../test-utils/until.js';
import {
  ENGINE_CLOSE,
  EngineTransport,
  engineCloseCode,
  sanitizeReplay,
} from './engineTransport.js';
import type { EnginePhase, EnginePhaseInfo } from './engineTransport.js';

const SECRET = 'transport-secret';

let ircd: FakeIrcd;
let engine: EngineServer;
let enginePort: number;
const links: EngineLink[] = [];
const clients: Client[] = [];

beforeAll(async () => {
  ircd = await FakeIrcd.start();
  engine = new EngineServer({
    secret: SECRET,
    bufferBytes: 4096,
    bufferTotalBytes: 64 * 1024,
    version: 'test',
    log: () => {},
  });
  enginePort = (await engine.listen(0, '127.0.0.1')).port;
});

afterAll(async () => {
  await engine.shutdown('tests done', 500);
  await ircd.close();
});

afterEach(async () => {
  for (const c of clients.splice(0)) {
    try {
      c.connection.end();
    } catch {
      /* already gone */
    }
  }
  await Promise.all(links.splice(0).map((l) => l.stop()));
});

function newLink(secret = SECRET, port = enginePort): EngineLink {
  // Long heartbeat: a starved event loop in a full-suite run could drop an idle
  // link on a 15 s beat.
  const l = new EngineLink({
    host: '127.0.0.1',
    port,
    secret,
    retryBaseMs: 100,
    heartbeatMs: 600_000,
    log: () => {},
  });
  links.push(l);
  return l;
}

interface Timeline {
  events: string[];
  phases: Array<{ phase: EnginePhase; info: EnginePhaseInfo }>;
  closes: unknown[];
  transport: EngineTransport | null;
  // Server lines between `restored` and `live`: the backlog `live` counts.
  catchUpLines: number;
  // transport.deliveringSeq as each server line's handlers saw it.
  seqs: Array<number | null>;
  // Server lines delivered with transport.deliveringKept set.
  kept: string[];
}

let counter = 0;

function makeClient(
  link: EngineLink,
  id: string,
  nick: string,
  opts: { timeoutMs?: number; keepLimits?: { batches: number; ranges: number } } = {},
) {
  const t: Timeline = {
    events: [],
    phases: [],
    closes: [],
    transport: null,
    catchUpLines: 0,
    seqs: [],
    kept: [],
  };
  const client = new IRC.Client();
  clients.push(client);
  client.requestCap('message-tags');
  client.requestCap('batch');
  client.on('registered', (e) => t.events.push(`registered:${e.nick}`));
  client.on('join', (e) => t.events.push(`join:${e.nick}:${e.channel}`));
  client.on('nick', (e) => t.events.push(`nick:${e.nick}>${e.new_nick}`));
  client.on('privmsg', (e) => t.events.push(`privmsg:${e.target}:${e.message}`));
  client.on('topic', (e) => t.events.push(`topic:${e.channel}:${e.topic}`));
  client.on('raw', (e: { from_server: boolean; line: string }) => {
    if (e.from_server && t.transport?.deliveringKept) t.kept.push(e.line.trim());
    const last = t.phases.at(-1)?.phase;
    if (e.from_server && (last === 'restored' || last === 'gap')) t.catchUpLines++;
    if (e.from_server) t.seqs.push(t.transport?.deliveringSeq ?? null);
  });
  client.on('socket close', (err) => {
    t.events.push(`socket close:${engineCloseCode(err) ?? (err ? 'error' : 'clean')}`);
    t.closes.push(err);
  });
  client.connect({
    host: '127.0.0.1',
    port: ircd.port,
    tls: false,
    nick,
    username: nick,
    gecos: 'transport test',
    auto_reconnect: false,
    version: false,
    transport: EngineTransport,
    engineConnId: id,
    engineLink: link,
    engineConnectTimeoutMs: opts.timeoutMs ?? 3000,
    ...(opts.keepLimits ? { engineKeepLimits: opts.keepLimits } : {}),
    engineHooks: {
      onTransport: (tr: unknown) => {
        t.transport = tr as EngineTransport;
      },
      onPhase: (phase: string, info: Record<string, unknown>) => {
        t.events.push(`phase:${phase}`);
        t.phases.push({ phase: phase as EnginePhase, info: info as EnginePhaseInfo });
      },
    },
  } as ConnectOptions);
  return { client, t };
}

const until = (pred: () => boolean, what: string, dump?: () => unknown, ms = 4000) =>
  poll(pred, ms, what, () => `timeline: ${JSON.stringify(dump?.() ?? null)}`);

describe('EngineTransport', () => {
  it('dials fresh through the engine and registers like a socket would', async () => {
    const link = newLink();
    const id = `t:${++counter}`;
    const { client, t } = makeClient(link, id, 'fresh');
    await until(
      () => t.events.includes('registered:fresh'),
      't.events.includes("registered:fresh")',
      () => t.events,
    );
    expect(t.phases.map((p) => p.phase)).toEqual(['dialing']);
    // ISUPPORT (005) lands after 001, so poll for it.
    await until(
      () => client.network.options.NETWORK === 'FakeNet',
      'NETWORK from ISUPPORT',
      () => client.network.options,
    );
    expect(ircd.registrations.filter((r) => r.nick === 'fresh')).toHaveLength(1);
  });

  it('restores a new Client onto a socket a dead process registered', async () => {
    const id = `t:${++counter}`;
    const linkA = newLink();
    const a = makeClient(linkA, id, 'orig');
    await until(
      () => a.t.events.includes('registered:orig'),
      'a.t.events.includes("registered:orig")',
      () => a.t.events,
    );
    a.client.join('#one');
    a.client.join('#two');
    await until(
      () => a.t.events.includes('join:orig:#two'),
      'a.t.events.includes("join:orig:#two")',
      () => a.t.events,
    );
    a.client.changeNick('moved');
    await until(
      () => a.t.events.includes('nick:orig>moved'),
      'a.t.events.includes("nick:orig>moved")',
      () => a.t.events,
    );
    a.client.part('#one');
    await until(
      () => ircd.client('moved')!.channels.size === 1,
      'ircd.client("moved")!.channels.size === 1',
      undefined,
    );
    const capsA = [...a.client.network.cap.enabled].toSorted();
    expect(capsA.length).toBeGreaterThan(0);
    const sentBefore = ircd.client('moved')!.sent.length;

    // Process A dies: no detach, no QUIT.
    linkA.simulateLoss();
    await until(
      () => a.t.events.some((e) => e.startsWith('socket close:')),
      'a.t.events.some((e) => e.startsWith("socket close:"))',
      () => a.t.events,
    );
    expect(a.t.events.at(-1)).toBe(`socket close:${ENGINE_CLOSE.LINK_LOST}`);
    linkA.stop();

    // The lines must reach the engine before B attaches, or they are live traffic
    // rather than backlog: Nagle can hold small writes back.
    const buffered = () => engine.info(id)?.bufferedLines ?? 0;
    const bufferedBefore = buffered();
    ircd.say('peer', '#two', 'while away 1');
    ircd.say('peer', 'moved', 'dm while away');
    ircd.setTopic('peer', '#two', 'set while away');
    ircd.say('peer', '#two', 'while away 2');
    await until(
      () => buffered() >= bufferedBefore + 4,
      'the engine buffered the four lines',
      () => [`buffered ${buffered()} (was ${bufferedBefore})`],
    );

    // B is configured with the stale nick.
    const linkB = newLink();
    const b = makeClient(linkB, id, 'orig');
    await until(
      () => b.t.events.includes('phase:live'),
      'b.t.events.includes("phase:live")',
      () => b.t.events,
    );

    expect(b.client.user.nick).toBe('moved');
    expect([...b.client.network.cap.enabled].toSorted()).toEqual(capsA);
    expect(b.client.network.options.NETWORK).toBe('FakeNet');
    expect(b.client.network.options.CASEMAPPING).toBe('ascii');

    const attached = b.t.phases.find((p) => p.phase === 'attached')!;
    expect(attached.info.nick).toBe('moved');
    expect(attached.info.channels).toEqual(['#two']);
    const restored = b.t.phases.find((p) => p.phase === 'restored')!;
    expect(restored.info.swallowed!.map((l) => l.split(' ')[0])).toEqual([
      'CAP',
      'NICK',
      'USER',
      'CAP',
      'CAP',
    ]);

    const ev = b.t.events;
    const idx = (s: string) => ev.indexOf(s);
    expect(idx('phase:attached')).toBeLessThan(idx('registered:orig'));
    expect(idx('registered:orig')).toBeLessThan(idx('nick:orig>moved'));
    expect(idx('nick:orig>moved')).toBeLessThan(idx('join:moved:#two'));
    expect(idx('join:moved:#two')).toBeLessThan(idx('phase:restored'));
    const backlog = ev.filter((e) => e.startsWith('privmsg:') || e.startsWith('topic:'));
    expect(backlog).toEqual([
      'privmsg:#two:while away 1',
      'privmsg:moved:dm while away',
      'topic:#two:set while away',
      'privmsg:#two:while away 2',
    ]);
    expect(idx('phase:restored')).toBeLessThan(idx(backlog[0]));
    expect(idx(backlog.at(-1)!)).toBeLessThan(idx('phase:live'));
    expect(ev.filter((e) => e === 'phase:dialing')).toHaveLength(0);
    // At least four: the engine may have held other lines too (#1069).
    const live = b.t.phases.find((p) => p.phase === 'live')!;
    expect(live.info.backlog).toBeGreaterThanOrEqual(4);
    expect(live.info.backlog).toBe(b.t.catchUpLines);

    // Since the kill the network saw only the NAMES/MODE from the new Client's
    // synthesised JOIN.
    expect(ircd.registrations.filter((r) => r.nick === 'orig')).toHaveLength(1);
    const since = ircd.client('moved')!.sent.slice(sentBefore);
    expect(since.some((l) => /^(NICK|USER|CAP) /.test(l))).toBe(false);

    b.client.say('#two', 'back');
    // irc-framework omits the colon when the text has no spaces.
    await ircd.waitForLine((l) => /^PRIVMSG #two :?back$/.test(l));
  }, 20000);

  it('hands each line’s seq to its handlers, and names the socket they run on (#1068)', async () => {
    const id = `t:${++counter}`;
    const linkA = newLink();
    const a = makeClient(linkA, id, 'seqer');
    await until(
      () => a.t.events.includes('registered:seqer'),
      'a.t.events.includes("registered:seqer")',
      () => a.t.events,
    );
    ircd.say('peer', 'seqer', 'one');
    await until(
      () => a.t.events.includes('privmsg:seqer:one'),
      'a.t.events.includes("privmsg:seqer:one")',
      () => a.t.events,
    );
    expect(a.t.seqs.length).toBeGreaterThan(0);
    expect(a.t.seqs.every((s) => typeof s === 'number')).toBe(true);
    expect(a.t.seqs).toEqual([...a.t.seqs].toSorted((x, y) => (x as number) - (y as number)));
    expect(a.t.transport!.deliveringSeq).toBeNull();
    const socket = a.t.transport!.socket;
    expect(typeof socket).toBe('string');
    expect(socket).not.toBe('');

    linkA.simulateLoss();
    await until(
      () => a.t.events.some((e) => e.startsWith('socket close:')),
      'a.t.events.some((e) => e.startsWith("socket close:"))',
      () => a.t.events,
    );
    linkA.stop();
    const linkB = newLink();
    const b = makeClient(linkB, id, 'seqer');
    await until(
      () => b.t.events.includes('phase:live'),
      'b.t.events.includes("phase:live")',
      () => b.t.events,
    );
    expect(b.t.phases.find((p) => p.phase === 'attached')!.info.socket).toBe(socket);
    expect(b.t.transport!.socket).toBe(socket);
  });

  it('has the engine keep an open batch’s lines, so the next process is given the whole batch (#1286)', async () => {
    const id = `t:${++counter}`;
    const linkA = newLink();
    const a = makeClient(linkA, id, 'batcher');
    await until(
      () => a.t.events.includes('registered:batcher'),
      'a.t.events.includes("registered:batcher")',
      () => a.t.events,
    );
    const buffered = () => engine.info(id)?.bufferedLines ?? 0;
    const peer = ':peer!~peer@peer.fake';

    // irc-framework runs the plain line at once and parks the batched one until
    // the batch ends.
    ircd.sendRaw('batcher', ':fake.server BATCH +hold example.org/test');
    ircd.sendRaw('batcher', `@batch=hold ${peer} PRIVMSG batcher :batched 1`);
    ircd.sendRaw('batcher', `${peer} PRIVMSG batcher :plain`);
    await until(
      () => a.t.events.includes('privmsg:batcher:plain'),
      'a ran the plain line',
      () => a.t.events,
    );
    expect(a.t.events).not.toContain('privmsg:batcher:batched 1');
    // Two: the batch start and its one line.
    await until(
      () => buffered() === 2,
      'only the batch is kept',
      () => [`buffered ${buffered()}`],
    );

    linkA.simulateLoss();
    await until(
      () => a.t.events.some((e) => e.startsWith('socket close:')),
      'a closed',
      () => a.t.events,
    );
    linkA.stop();
    ircd.sendRaw('batcher', `@batch=hold ${peer} PRIVMSG batcher :batched 2`);
    ircd.sendRaw('batcher', ':fake.server BATCH -hold');
    // At least 4: nobody is acking, so a stray line would stay buffered too.
    await until(
      () => buffered() >= 4,
      'the engine buffered the rest',
      () => [`buffered ${buffered()}`],
    );

    const linkB = newLink();
    const b = makeClient(linkB, id, 'batcher');
    await until(
      () => b.t.events.includes('phase:live'),
      'b.t.events.includes("phase:live")',
      () => b.t.events,
    );
    expect(b.t.events.filter((e) => e.startsWith('privmsg:'))).toEqual([
      'privmsg:batcher:batched 1',
      'privmsg:batcher:batched 2',
    ]);
    // Kept lines are the ones A had already been given.
    expect(a.t.kept).toEqual([]);
    expect(b.t.kept).toEqual([
      ':fake.server BATCH +hold example.org/test',
      `@batch=hold ${peer} PRIVMSG batcher :batched 1`,
    ]);
    await until(
      () => buffered() === 0,
      'b acked the backlog',
      () => [`buffered ${buffered()}`],
    );
  });

  it('keeps a batch across a second death, and a batch that is still open after the attach (#1286)', async () => {
    const id = `t:${++counter}`;
    const peer = ':peer!~peer@peer.fake';
    const buffered = () => engine.info(id)?.bufferedLines ?? 0;
    const attach = async (nick = 'twice') => {
      const link = newLink();
      const c = makeClient(link, id, nick);
      return { link, ...c };
    };
    const die = async (p: Awaited<ReturnType<typeof attach>>) => {
      p.link.simulateLoss();
      await until(
        () => p.t.events.some((e) => e.startsWith('socket close:')),
        'closed',
        () => p.t.events,
      );
      p.link.stop();
    };

    const a = await attach();
    await until(
      () => a.t.events.includes('registered:twice'),
      'registered',
      () => a.t.events,
    );
    ircd.sendRaw('twice', ':fake.server BATCH +long example.org/test');
    ircd.sendRaw('twice', `@batch=long ${peer} PRIVMSG twice :one`);
    await until(
      () => buffered() === 2,
      'a: the batch is kept',
      () => [`buffered ${buffered()}`],
    );
    await die(a);

    const b = await attach();
    await until(
      () => b.t.events.includes('phase:live'),
      'b live',
      () => b.t.events,
    );
    ircd.sendRaw('twice', `${peer} PRIVMSG twice :plain for b`);
    ircd.sendRaw('twice', `@batch=long ${peer} PRIVMSG twice :two`);
    await until(
      () => b.t.events.includes('privmsg:twice:plain for b'),
      'b ran its plain line',
      () => b.t.events,
    );
    await until(
      () => buffered() === 3,
      'b: the batch is kept, grown by one',
      () => [`buffered ${buffered()}`],
    );
    await die(b);

    const c = await attach();
    await until(
      () => c.t.events.includes('phase:live'),
      'c live',
      () => c.t.events,
    );
    ircd.sendRaw('twice', ':fake.server BATCH -long');
    await until(
      () => c.t.events.includes('privmsg:twice:two'),
      'c ran the batch',
      () => c.t.events,
    );
    expect(c.t.events.filter((e) => e.startsWith('privmsg:'))).toEqual([
      'privmsg:twice:one',
      'privmsg:twice:two',
    ]);
    await until(
      () => buffered() === 0,
      'nothing kept',
      () => [`buffered ${buffered()}`],
    );
  }, 20000);

  it('keeps exactly the open batches’ lines: interleaved, nested, and not a look-alike (#1286)', async () => {
    const id = `t:${++counter}`;
    const link = newLink();
    const a = makeClient(link, id, 'nester');
    await until(
      () => a.t.events.includes('registered:nester'),
      'a.t.events.includes("registered:nester")',
      () => a.t.events,
    );
    const buffered = () => engine.info(id)?.bufferedLines ?? 0;
    const peer = ':peer!~peer@peer.fake';
    let n = 0;
    // A plain line as a barrier: once the Client has run it, everything sent
    // before it was delivered, so the buffered count is the keep.
    const kept = async (count: number, what: string) => {
      const text = `barrier ${++n}`;
      ircd.sendRaw('nester', `${peer} PRIVMSG nester :${text}`);
      await until(
        () => a.t.events.includes(`privmsg:nester:${text}`),
        `a ran "${text}"`,
        () => a.t.events,
      );
      await until(
        () => buffered() === count,
        what,
        () => [`buffered ${buffered()}, wanted ${count}`],
      );
    };

    ircd.sendRaw('nester', ':fake.server BATCH +one example.org/test');
    ircd.sendRaw('nester', ':fake.server BATCH +two example.org/test');
    ircd.sendRaw('nester', `@batch=one ${peer} PRIVMSG nester :in one`);
    await kept(3, 'both starts and the line of `one`');
    ircd.sendRaw('nester', ':fake.server BATCH -one');
    await kept(1, '`one` ended: only the start of `two`');

    // Words in a message that look like a batch end end nothing; a tag naming no
    // open batch keeps nothing.
    ircd.sendRaw('nester', `${peer} PRIVMSG nester :BATCH -two`);
    ircd.sendRaw('nester', `@batch=one ${peer} PRIVMSG nester :late for one`);
    await kept(1, 'still only the start of `two`');

    // irc-framework never opens a nested batch: the inner start and end are lines
    // of `two`, and lines tagged `inner` are dropped.
    ircd.sendRaw('nester', '@batch=two :fake.server BATCH +inner example.org/test');
    ircd.sendRaw('nester', `@batch=inner ${peer} PRIVMSG nester :in inner`);
    await kept(2, 'the start of `two` and the start of `inner`');
    ircd.sendRaw('nester', '@batch=two :fake.server BATCH -inner');
    await kept(3, 'and the end of `inner`');

    ircd.sendRaw('nester', '@time=2026-01-01T00:00:00.000Z :fake.server BATCH -two');
    await kept(0, 'everything ended');
    expect(a.t.events.filter((e) => /:in (one|inner)$|late for one/.test(e))).toEqual([
      'privmsg:nester:in one',
    ]);
  });

  it('lets go of the oldest batch past its limits, and keeps the rest (#1286)', async () => {
    const id = `t:${++counter}`;
    const link = newLink();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const a = makeClient(link, id, 'hoarder', { keepLimits: { batches: 2, ranges: 3 } });
      await until(
        () => a.t.events.includes('registered:hoarder'),
        'a.t.events.includes("registered:hoarder")',
        () => a.t.events,
      );
      const buffered = () => engine.info(id)?.bufferedLines ?? 0;
      const peer = ':peer!~peer@peer.fake';
      let n = 0;
      const kept = async (count: number, what: string) => {
        const text = `barrier ${++n}`;
        ircd.sendRaw('hoarder', `${peer} PRIVMSG hoarder :${text}`);
        await until(
          () => a.t.events.includes(`privmsg:hoarder:${text}`),
          `a ran "${text}"`,
          () => a.t.events,
        );
        await until(
          () => buffered() === count,
          what,
          () => [`buffered ${buffered()}, wanted ${count}`],
        );
      };

      ircd.sendRaw('hoarder', ':fake.server BATCH +b1 example.org/test');
      ircd.sendRaw('hoarder', ':fake.server BATCH +b2 example.org/test');
      await kept(2, 'two open batches');
      expect(warn).not.toHaveBeenCalled();
      ircd.sendRaw('hoarder', ':fake.server BATCH +b3 example.org/test');
      await kept(2, 'b1 was let go of');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('(b1)');

      // A barrier separates these lines, so each is its own range: b2's start,
      // b3's start and a line of b3 make three.
      ircd.sendRaw('hoarder', `@batch=b3 ${peer} PRIVMSG hoarder :b3 one`);
      await kept(3, 'three ranges');
      // A fourth range is one over the limit, so the older batch (b2) goes.
      ircd.sendRaw('hoarder', `@batch=b3 ${peer} PRIVMSG hoarder :b3 two`);
      await kept(3, 'b2 was let go of: b3 alone, in three ranges');
      // b3 alone now exceeds the range limit, and it is the oldest.
      ircd.sendRaw('hoarder', `@batch=b3 ${peer} PRIVMSG hoarder :b3 three`);
      await kept(0, 'b3 was let go of');
      // The warning fires once per attach.
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('acks plainly to an engine that predates `keep` (#1286)', async () => {
    const id = `t:${++counter}`;
    const link = newLink();
    const a = makeClient(link, id, 'older');
    await until(
      () => a.t.events.includes('registered:older'),
      'a.t.events.includes("registered:older")',
      () => a.t.events,
    );
    const sent: Array<Record<string, unknown>> = [];
    const send = link.send.bind(link);
    link.send = ((frame: Record<string, unknown>) => {
      sent.push(frame);
      return send(frame as never);
    }) as typeof link.send;
    const peer = ':peer!~peer@peer.fake';
    const ackAfter = async (text: string) => {
      sent.length = 0;
      ircd.sendRaw('older', `${peer} PRIVMSG older :${text}`);
      await until(
        () => a.t.events.includes(`privmsg:older:${text}`),
        `a ran "${text}"`,
        () => a.t.events,
      );
      await until(
        () => sent.some((f) => f.op === 'ack'),
        'an ack went out',
        () => sent,
      );
      return sent.findLast((f) => f.op === 'ack')!;
    };

    ircd.sendRaw('older', ':fake.server BATCH +b example.org/test');
    // Positive control: a current engine is told what to keep.
    expect((await ackAfter('to a current engine')).keep).toEqual([
      [expect.any(Number), expect.any(Number)],
    ]);
    link.engineMinor = 6;
    expect(await ackAfter('to an older engine')).not.toHaveProperty('keep');
  });

  it('reports a takeover to the old process without a socket close', async () => {
    const id = `t:${++counter}`;
    const a = makeClient(newLink(), id, 'shared');
    await until(
      () => a.t.events.includes('registered:shared'),
      'a registered',
      () => a.t.events,
    );
    // Wait until the engine holds a's session, so b takes it over rather than
    // fresh-dialing.
    await until(
      () => engine.held().includes(id),
      'engine holds a',
      () => engine.held(),
    );
    const b = makeClient(newLink(), id, 'shared');
    await until(
      () => a.t.events.some((e) => e.startsWith('socket close:')),
      'a hears the takeover',
      () => ({ a: a.t.events, b: b.t.events }),
    );
    expect(a.t.events.at(-1)).toBe(`socket close:${ENGINE_CLOSE.TAKEN_OVER}`);
    expect(ircd.client('shared')).toBeDefined();
    expect(engine.held()).toContain(id);
  });

  it('detach() leaves the socket in the engine and ends cleanly for irc-framework', async () => {
    const id = `t:${++counter}`;
    const a = makeClient(newLink(), id, 'leaver');
    await until(
      () => a.t.events.includes('registered:leaver'),
      'a.t.events.includes("registered:leaver")',
      () => a.t.events,
    );
    a.t.transport!.detach();
    await until(
      () => a.t.events.some((e) => e.startsWith('socket close:')),
      'a.t.events.some((e) => e.startsWith("socket close:"))',
      () => a.t.events,
    );
    expect(a.t.events.at(-1)).toBe(`socket close:${ENGINE_CLOSE.DETACHED}`);
    // The engine processes the detach asynchronously, so poll.
    await until(
      () => engine.held().includes(id),
      'engine holds after detach',
      () => engine.held(),
    );
    expect(ircd.client('leaver')).toBeDefined();
    // close() after detach must not reach the engine.
    a.client.connection.end();
    await new Promise((r) => setTimeout(r, 50));
    expect(engine.held()).toContain(id);
    const b = makeClient(newLink(), id, 'leaver');
    await until(
      () => b.t.events.includes('phase:live'),
      'b.t.events.includes("phase:live")',
      () => b.t.events,
    );
    expect(b.client.user.nick).toBe('leaver');
  });

  it('a gap arrives after the replay and before the surviving backlog', async () => {
    const id = `t:${++counter}`;
    const linkA = newLink();
    const a = makeClient(linkA, id, 'gapper');
    await until(
      () => a.t.events.includes('registered:gapper'),
      'a.t.events.includes("registered:gapper")',
      () => a.t.events,
    );
    linkA.simulateLoss();
    await new Promise((r) => setTimeout(r, 30));
    for (let i = 0; i < 100; i++) ircd.say('peer', 'gapper', `line ${i} ${'x'.repeat(50)}`);
    await new Promise((r) => setTimeout(r, 50));
    const b = makeClient(newLink(), id, 'gapper');
    await until(
      () => b.t.events.includes('phase:live'),
      'b.t.events.includes("phase:live")',
      () => b.t.events,
    );
    const ev = b.t.events;
    expect(ev.indexOf('phase:restored')).toBeLessThan(ev.indexOf('phase:gap'));
    expect(ev.indexOf('phase:gap')).toBeLessThan(ev.findIndex((e) => e.startsWith('privmsg:')));
    expect(ev.filter((e) => e.startsWith('privmsg:')).at(-1)).toMatch(/line 99 /);
    // `live` counts what survived the gap, not the 100 sent.
    const live = b.t.phases.find((p) => p.phase === 'live')!;
    expect(live.info.backlog).toBe(b.t.catchUpLines);
    expect(live.info.backlog).toBeGreaterThan(0);
    expect(live.info.backlog).toBeLessThan(100);
  }, 20000);

  it('fails with UNREACHABLE when no engine answers, and REFUSED on a bad secret', async () => {
    const dead = newLink(SECRET, 1);
    const a = makeClient(dead, `t:${++counter}`, 'nobody', { timeoutMs: 300 });
    await until(
      () => a.t.events.some((e) => e.startsWith('socket close:')),
      'a.t.events.some((e) => e.startsWith("socket close:"))',
      () => a.t.events,
      3000,
    );
    expect(a.t.events.at(-1)).toBe(`socket close:${ENGINE_CLOSE.UNREACHABLE}`);

    const wrong = newLink('not-the-secret');
    const b = makeClient(wrong, `t:${++counter}`, 'nobody2', { timeoutMs: 2000 });
    await until(
      () => b.t.events.some((e) => e.startsWith('socket close:')),
      'b.t.events.some((e) => e.startsWith("socket close:"))',
      () => b.t.events,
      3000,
    );
    expect(b.t.events.at(-1)).toBe(`socket close:${ENGINE_CLOSE.REFUSED}`);
    expect(wrong.state).toBe('refused');
  }, 20000);
});

describe('sanitizeReplay', () => {
  it('drops the SASL exchange and the sasl cap, keeps everything else verbatim', () => {
    const replay = [
      ':irc.x CAP * LS * :sasl=PLAIN,EXTERNAL multi-prefix',
      ':irc.x CAP * LS :server-time',
      ':irc.x CAP me ACK :sasl multi-prefix server-time',
      'AUTHENTICATE +',
      ':irc.x 900 me me!u@h acct :You are now logged in as acct',
      ':irc.x 903 me :SASL authentication successful',
      ':irc.x 001 me :Welcome',
      ':irc.x CAP me ACK :sasl',
    ];
    expect(sanitizeReplay(replay)).toEqual([
      ':irc.x CAP * LS * :multi-prefix',
      ':irc.x CAP * LS :server-time',
      ':irc.x CAP me ACK :multi-prefix server-time',
      ':irc.x 001 me :Welcome',
    ]);
  });
});

describe('engine answers to a bad CONNECT', () => {
  it('surface as a failed dial, not a Client stuck in connecting', async () => {
    const l = newLink();
    const id = `t:${++counter}`;
    const { t } = makeClient(l, id, 'badport');
    (t.transport as unknown as { options: { port: number } }).options.port = 70000;
    await until(
      () => t.events.some((e) => e.startsWith('socket close:')),
      'a failed dial',
      () => t.events,
    );
    expect(String((t.closes[0] as Error)?.message)).toMatch(/invalid port/);
  });

  // CertFP (#459): an engine below minor 2 silently ignores the certificate
  // field. ircConnection's earlier refusal can lose a cold-start race with the
  // engine's hello; the transport's check runs once the link is ready.
  it('does not send a certificate to an engine that predates the field', async () => {
    const l = newLink();
    const id = `t:${++counter}`;
    const { t } = makeClient(l, id, 'skewy');
    // The hello sets engineMinor, so pinning it before the link is ready would be
    // overwritten.
    await until(
      () => l.state === 'ready',
      'the link to be ready',
      () => t.events,
    );
    const opts = (t.transport as unknown as { options: Record<string, unknown> }).options;
    opts.client_certificate = { certificate: 'cert-pem', private_key: 'key-pem' };
    l.engineMinor = 1;
    (t.transport as unknown as { connect(): void }).connect();
    await until(
      () => t.events.some((e) => e.startsWith('socket close:')),
      'a refused dial',
      () => t.events,
    );
    expect(String((t.closes[0] as Error)?.message)).toMatch(/cannot present a client certificate/);
  });
});
