// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The outbound queue on a connection (#1149).

// Must be first: redirects DATABASE_PATH before the imports below open the real database.
import '../test-utils/isolateDb.js';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { IrcConnection } from './irc/ircConnection.js';
import { PENDING_ECHO_WAIT_MS } from './irc/events.js';
import { withSendKey } from './irc/sendKey.js';
import { TYPING_FORGET_MS, TYPING_MIN_GAP_MS } from './irc/outbound.js';
import { BURST_BUDGET_MS, EMPTY_HOLD_MS } from './irc/sendPacer.js';
import type { ReplyClient } from './irc/replyRouter.js';
import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';
import db from '../db/index.js';
import { invalidateCasemappingCache } from '../db/buffers.js';
import settingsService from './settingsService.js';

beforeAll(() => {
  createUser('queue-alice'); // id 1
  createNetwork(1, { name: 'n', host: 'h', port: 6697, tls: true, nick: 'alice' }); // network id 1
});

// Pacing is off for the suite (test-utils/setup.ts); this file is about it.
beforeEach(() => {
  process.env.LURKER_SEND_PACING = '1';
  // The queue keeps time on the monotonic clock.
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
  });
});
afterEach(() => {
  process.env.LURKER_SEND_PACING = '0';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeConn(flood_protection = 1): IrcConnection {
  return new IrcConnection({
    network: {
      flood_protection,
      client_cert: null,
      client_key: null,
      proxy_enabled: 0,
      proxy_type: null,
      proxy_host: null,
      proxy_port: null,
      proxy_username: null,
      proxy_password: null,
      id: 1,
      user_id: 1,
      name: 'n',
      host: 'irc.example.test',
      port: 6697,
      tls: 1,
      trusted_certificates: 1,
      nick: 'alice',
      username: null,
      realname: null,
      server_password: null,
      autoconnect: 1,
      sasl_account: null,
      sasl_password: null,
      connect_commands: null,
      position: 0,
      casemapping: null,
      user_modes: null,
      created_at: new Date().toISOString(),
    },
    onEvent: () => {},
  });
}

interface Wire {
  conn: IrcConnection;
  lines: string[];
  published: Array<Record<string, unknown>>;
  /** The connection's registered flag, as a link drop and a 001 set it. */
  registered(on: boolean): void;
}

// A registered connection with its wire captured and the 10 s budget spent by
// five short lines, so the next line waits 2 s. Joining the `join` channels
// sends a line or two, which count toward the five.
function backlog(
  opts: { state?: string; join?: string[]; peers?: string[]; flood_protection?: number } = {},
): Wire {
  const conn = makeConn(opts.flood_protection);
  conn.state = opts.state ?? 'connected';
  const lines: string[] = [];
  const published: Array<Record<string, unknown>> = [];
  conn.publish = (event: Record<string, unknown>) => {
    published.push(event);
    return undefined;
  };
  const c = conn.client.connection as unknown as {
    connected: boolean;
    registered: number | false;
    transport: unknown;
  };
  c.connected = true;
  c.registered = Date.now();
  c.transport = { writeLine: (line: string) => lines.push(line) };
  if (opts.join) {
    conn.client.user.nick = 'alice';
    for (const channel of opts.join) {
      conn.client.emit('join', { channel, nick: 'alice' });
      for (const peer of opts.peers ?? []) {
        conn.client.emit('join', {
          channel,
          nick: peer,
          ident: peer[0],
          hostname: `${peer[0]}.host`,
        });
      }
    }
  }
  expect(lines.length).toBeLessThanOrEqual(5);
  for (let i = lines.length; i < 5; i++) conn.say('#fill', `line ${i}`);
  expect(lines).toHaveLength(5);
  return {
    conn,
    lines,
    published,
    registered: (on) => {
      c.registered = on ? Date.now() : false;
    },
  };
}

describe('resume on registration', () => {
  it('sends the held lines once the framework has marked the connection registered', () => {
    const { conn, lines, registered } = backlog();
    conn.say('#c', 'held');
    // The link drops before the line's turn. The real 001 path runs 'all'
    // first, then the listener that sets `registered`.
    registered(false);
    vi.advanceTimersByTime(2000);
    expect(lines).toHaveLength(5);
    // What the framework's own 'registered' listener reads on a 001.
    (conn.client as unknown as { options: unknown }).options = { ping_interval: 0 };
    conn.client.connection.addReadBuffer(':irc.example.test 001 alice :Welcome');
    // The handler's own lag PING went first and is charged: 2 s more.
    expect(lines).not.toContain('PRIVMSG #c :held');
    vi.advanceTimersByTime(2000);
    expect(lines).toContain('PRIVMSG #c :held');
    conn.dispose();
  });
});

describe('every timer starts at send', () => {
  function client(): ReplyClient & { aborted: string[]; replies: string[] } {
    return {
      aborted: [],
      replies: [],
      replyFromCache() {},
      replyAborted(numeric) {
        this.aborted.push(numeric);
      },
      onReply(command) {
        this.replies.push(command);
      },
    };
  }

  it("a query's timeout, and its claim on replies, count from when it went", () => {
    const { conn, lines } = backlog();
    const asker = client();
    conn.raw('WHOIS bob', asker);
    expect(lines).toHaveLength(5);
    // A 311 for bob before the WHOIS has gone is nobody's: not this query's.
    conn.client.connection.addReadBuffer(':irc.example.test 311 alice bob b b.host * :Bob');
    expect(asker.replies).toEqual([]);
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('WHOIS bob');
    conn.client.connection.addReadBuffer(':irc.example.test 311 alice bob b b.host * :Bob');
    expect(asker.replies).toEqual(['311']);
    // 30 s of silence from when the line went, not from when it was queued.
    vi.advanceTimersByTime(29_000);
    expect(asker.aborted).toEqual([]);
    vi.advanceTimersByTime(1001);
    expect(asker.aborted).toEqual(['318']);
    conn.dispose();
  });

  it('a WAIT between connect commands holds from when the line before it went', () => {
    const { conn, lines } = backlog();
    conn.network.connect_commands = 'PRIVMSG NickServ :IDENTIFY pw\nWAIT 5\nJOIN #a';
    conn.runConnectCommands();
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('PRIVMSG NickServ :IDENTIFY pw');
    // Only the connect commands wait on it; a line of the user's goes on.
    conn.say('#c', 'meanwhile');
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('PRIVMSG #c :meanwhile');
    vi.advanceTimersByTime(2999);
    expect(lines.at(-1)).toBe('PRIVMSG #c :meanwhile');
    vi.advanceTimersByTime(1);
    expect(lines.at(-1)).toBe('JOIN #a');
    conn.dispose();
  });

  it('what the registered handler itself writes is charged, its connect commands ahead of held chat', () => {
    // The 'registered' handler runs before the framework marks the connection
    // registered; without its own flag its connect commands would bypass the
    // queue uncharged. They go in the high lane, ahead of held chat.
    const { conn, lines, registered } = backlog();
    conn.say('#c', 'held');
    registered(false);
    vi.advanceTimersByTime(2000);
    conn.network.connect_commands = 'PRIVMSG NickServ :IDENTIFY pw\nWAIT 5\nJOIN #a';
    (conn.client as unknown as { options: unknown }).options = { ping_interval: 0 };
    conn.client.connection.addReadBuffer(':irc.example.test 001 alice :Welcome');
    // The handler's lag PING goes at once (unpaced, charged); the IDENTIFY queues.
    expect(lines.at(-1)).toMatch(/^PING lurker-lag-/);
    vi.advanceTimersByTime(1999);
    expect(lines).not.toContain('PRIVMSG NickServ :IDENTIFY pw');
    vi.advanceTimersByTime(1);
    expect(lines.at(-1)).toBe('PRIVMSG NickServ :IDENTIFY pw');
    // Charged: the held line goes 2 s later, not at once.
    vi.advanceTimersByTime(1999);
    expect(lines).not.toContain('PRIVMSG #c :held');
    vi.advanceTimersByTime(1);
    expect(lines.at(-1)).toBe('PRIVMSG #c :held');
    // The JOIN 5 s after the IDENTIFY went.
    vi.advanceTimersByTime(2999);
    expect(lines).not.toContain('JOIN #a');
    vi.advanceTimersByTime(1);
    expect(lines.at(-1)).toBe('JOIN #a');
    conn.dispose();
  });

  it('the kept user modes go ahead of the connect commands, under the nick of the moment', () => {
    // #1181: a connect command can override a kept mode, and a NICK that went
    // first (a regain) does not leave the MODE naming the old nick.
    const { conn, lines, registered } = backlog();
    registered(false);
    conn.network.user_modes = '+g';
    conn.network.connect_commands = 'MODE alice -g';
    (conn.client as unknown as { options: unknown }).options = { ping_interval: 0 };
    conn.client.connection.addReadBuffer(':irc.example.test 001 alice :Welcome');
    conn.currentNick = 'alice2';
    vi.advanceTimersByTime(20_000);
    const modes = lines.filter((l) => l.startsWith('MODE '));
    expect(modes).toEqual(['MODE alice2 +g', 'MODE alice -g']);
    conn.dispose();
  });

  it("a restore step's deadline and quiet window count from its last request", () => {
    process.env.LURKER_RESTORE_STEP_DEADLINE_MS = '50';
    process.env.LURKER_RESTORE_QUIET_MS = '10000';
    try {
      const { conn, lines } = backlog({ join: ['#a', '#b'] });
      const priv = conn as unknown as {
        onEnginePhase(phase: string, info: Record<string, unknown>): void;
        restoreStep: { key: string } | null;
        restoreQuiet: Map<string, { until: number }>;
      };
      priv.onEnginePhase('restored', {});
      // The umode MODE goes at once (unpaced). The AWAY waits on the spent
      // budget; #a's three unpaced requests wait behind it and go with it.
      expect(lines).toHaveLength(6);
      expect(lines.at(-1)).toBe('MODE alice');
      vi.advanceTimersByTime(2000);
      expect(lines.slice(-4)).toEqual(['AWAY', 'NAMES #a', 'TOPIC #a', 'MODE #a']);
      // The deadline has not run from the start of the step: it is #a's still.
      expect(priv.restoreStep?.key).toBe('#a');
      expect(priv.restoreQuiet.get('#a')?.until).toBe(Date.now() + 10_000);
      vi.advanceTimersByTime(50);
      expect(priv.restoreStep?.key).toBe('#b');
      conn.dispose();
    } finally {
      delete process.env.LURKER_RESTORE_STEP_DEADLINE_MS;
      delete process.env.LURKER_RESTORE_QUIET_MS;
    }
  });

  it('a restore step gives its slot back after the cap, and waits for its own requests to go', () => {
    process.env.LURKER_RESTORE_STEP_SLOT_CAP_MS = '100';
    process.env.LURKER_RESTORE_STEP_DEADLINE_MS = '500';
    process.env.LURKER_RESTORE_QUIET_MS = '10000';
    try {
      const { conn, lines } = backlog({ join: ['#a', '#b'] });
      const priv = conn as unknown as {
        onEnginePhase(phase: string, info: Record<string, unknown>): void;
        restoreStep: { key: string } | null;
        restoreSlot: object | null;
        restoreQuiet: Map<string, { until: number }>;
      };
      // A paste ahead of the walk in the queue: six more lines on a spent budget.
      for (let i = 0; i < 6; i++) conn.say('#fill', `paste ${i}`);
      priv.onEnginePhase('restored', {});
      expect(priv.restoreStep?.key).toBe('#a');
      expect(priv.restoreSlot).not.toBeNull();
      // The cap gives the shared slot back, but the walk stays on #a: #b's
      // requests queued now would go with #a's in one burst after the paste.
      vi.advanceTimersByTime(100);
      expect(lines).not.toContain('NAMES #a');
      expect(priv.restoreSlot).toBeNull();
      expect(priv.restoreStep?.key).toBe('#a');
      // Six pasted lines and the AWAY, 2 s each; #a's requests go with the AWAY, unpaced.
      vi.advanceTimersByTime(7 * 2000);
      // Nothing of #b's walk yet (its join-time MODE is the join's, not the walk's).
      expect(lines.filter((l) => /^(NAMES|TOPIC) #b$/.test(l))).toEqual([]);
      expect(lines.slice(-3)).toEqual(['NAMES #a', 'TOPIC #a', 'MODE #a']);
      // The quiet window moves with the last request; the one set when the
      // restore began is already past.
      expect(priv.restoreQuiet.get('#a')?.until).toBeGreaterThan(Date.now() + 9_000);
      // Unanswered, the deadline moves the walk on to #b, under a new slot.
      vi.advanceTimersByTime(500);
      expect(priv.restoreStep?.key).toBe('#b');
      expect(priv.restoreSlot).not.toBeNull();
      conn.dispose();
    } finally {
      delete process.env.LURKER_RESTORE_STEP_SLOT_CAP_MS;
      delete process.env.LURKER_RESTORE_STEP_DEADLINE_MS;
      delete process.env.LURKER_RESTORE_QUIET_MS;
    }
  });

  it('a send is attributed a rejection only once it has gone', () => {
    const { conn, lines, published } = backlog();
    conn.say('bob', 'hi');
    expect(conn.recentUserSend('bob')).toBe(false);
    conn.client.emit('irc error', { error: 'cannot_send_to_user', nick: 'bob', reason: 'nope' });
    expect(published.some((e) => e.type === 'error' && e.target === 'bob')).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('PRIVMSG bob :hi');
    expect(conn.recentUserSend('bob')).toBe(true);
    conn.client.emit('irc error', { error: 'cannot_send_to_user', nick: 'bob', reason: 'nope' });
    expect(published.some((e) => e.type === 'error' && e.target === 'bob')).toBe(true);
    conn.dispose();
  });

  it('a bare CTCP PING carries the time it went, so the reply reads as a round trip', () => {
    const { conn, lines } = backlog();
    conn.publishEphemeral = () => {};
    const wrote = Date.now();
    conn.sendCtcpRequest('#c', 'bob', 'PING', '');
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe(`PRIVMSG bob :\u0001PING ${wrote + 2000}\u0001`);
    conn.dispose();
  });

  it("a command's claim on a 401 is the wire's order, not the queue's", () => {
    const { conn, lines, published } = backlog();
    conn.upsertChannel('#anime');
    conn.say('bob', 'you there?');
    conn.raw('KICK #anime bob');
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('PRIVMSG bob :you there?');
    // The message went, the kick is still queued: a 401 now answers the message.
    conn.client.emit('irc error', { error: 'no_such_nick', nick: 'bob' });
    expect(published.some((e) => e.type === 'error' && e.target === '#anime')).toBe(false);
    conn.dispose();
  });
});

describe('units', () => {
  it('sends a draft/multiline batch back to back and charges for it after', () => {
    const { conn, lines } = backlog();
    vi.spyOn(conn, 'multilineLimits').mockReturnValue({ maxBytes: 4096, maxLines: 100 });
    conn.sendMultiline('#c', 'a\nb\nc');
    conn.say('#c', 'after');
    vi.advanceTimersByTime(2000);
    const batch = lines.slice(5);
    expect(batch[0]).toMatch(/^BATCH \+\w+ draft\/multiline #c$/);
    expect(batch.slice(1, 4).map((l) => l.replace(/^@batch=\w+ /, ''))).toEqual([
      'PRIVMSG #c :a',
      'PRIVMSG #c :b',
      'PRIVMSG #c :c',
    ]);
    expect(batch[4]).toMatch(/^BATCH -\w+$/);
    expect(batch).toHaveLength(5);
    // Five lines, 10 s: the line after waits for all of it.
    vi.advanceTimersByTime(9999);
    expect(lines).toHaveLength(10);
    vi.advanceTimersByTime(1);
    expect(lines.at(-1)).toBe('PRIVMSG #c :after');
    conn.dispose();
  });
});

describe('what the user sees', () => {
  it('reports a line dropped with its socket in the buffer it was for', () => {
    const { conn, published } = backlog();
    conn.say('#c', 'going');
    conn.action('bob', 'waves');
    conn.raw('PRIVMSG carol :typed raw');
    conn.client.emit('close');
    expect(published.filter((e) => e.type === 'error')).toEqual([
      expect.objectContaining({ target: '#c', text: 'not sent (connection dropped): going' }),
      expect.objectContaining({ target: 'bob', text: 'not sent (connection dropped): /me waves' }),
      expect.objectContaining({
        target: ':server:1',
        text: 'not sent (connection dropped): PRIVMSG carol :typed raw',
      }),
    ]);
    conn.dispose();
  });

  it('reports a line typed after /disconnect as not sent, rather than writing it behind the QUIT', () => {
    // #1259. The framework silently drops a line once its QUIT has gone, and
    // one that gets out first reaches a server that has already read the QUIT.
    const { conn, lines, published } = backlog();
    conn.disconnect();
    expect(lines.at(-1)).toMatch(/^QUIT\b/);
    // The first is refused at its turn and reported; the drain stops there,
    // and the second is reported once, at the close.
    conn.say('#c', 'late');
    conn.raw('PRIVMSG carol :late raw');
    vi.advanceTimersByTime(2000);
    expect(published.filter((e) => e.type === 'error')).toEqual([
      expect.objectContaining({ target: '#c', text: 'not sent (connection dropped): late' }),
    ]);
    vi.advanceTimersByTime(10_000);
    expect(published.filter((e) => e.type === 'error')).toHaveLength(1);
    conn.client.emit('close');
    expect(published.filter((e) => e.type === 'error')).toEqual([
      expect.objectContaining({ target: '#c', text: 'not sent (connection dropped): late' }),
      expect.objectContaining({
        target: ':server:1',
        text: 'not sent (connection dropped): PRIVMSG carol :late raw',
      }),
    ]);
    expect(lines.filter((l) => l.includes('late'))).toEqual([]);
    conn.dispose();
  });

  it('reports what was still waiting when the app lets go of an engine-held socket', () => {
    // An engine-mode shutdown detaches: the socket lives on in the engine, but
    // the queue dies with this process.
    const { conn, published } = backlog();
    conn.say('#c', 'held');
    conn.detach();
    expect(published).toContainEqual(
      expect.objectContaining({
        type: 'error',
        target: '#c',
        text: 'not sent (connection dropped): held',
      }),
    );
    conn.dispose();
  });

  it('reports what was still waiting when the connection is disposed', () => {
    const { conn, published } = backlog();
    conn.say('#c', 'going');
    conn.dispose();
    expect(published.filter((e) => e.type === 'error')).toEqual([
      expect.objectContaining({ target: '#c', text: 'not sent (connection dropped): going' }),
    ]);
  });

  it('publishes the queue depth as it changes, and carries it on the snapshot', () => {
    const { conn, published: all } = backlog();
    const published = { at: (i: number) => all.filter((e) => e.type === 'send-queue').at(i) };
    conn.say('#c', 'one');
    conn.say('#c', 'two');
    vi.advanceTimersByTime(1);
    expect(published.at(-1)).toMatchObject({ type: 'send-queue', waiting: 2 });
    expect(conn.snapshot().sendQueueWaiting).toBe(2);
    vi.advanceTimersByTime(2000);
    expect(published.at(-1)).toMatchObject({ type: 'send-queue', waiting: 1 });
    vi.advanceTimersByTime(2000);
    // Empty is reported only after EMPTY_HOLD_MS of staying empty, so a walk
    // that sends one line at a time does not blink.
    expect(published.at(-1)).toMatchObject({ type: 'send-queue', waiting: 1 });
    vi.advanceTimersByTime(EMPTY_HOLD_MS);
    expect(published.at(-1)).toMatchObject({ type: 'send-queue', waiting: 0 });
    expect(conn.snapshot().sendQueueWaiting).toBe(0);
    conn.dispose();
  });
});

describe('an engine restore', () => {
  it('keeps a held NICK waiting while the transport would swallow it, whatever is written meanwhile', () => {
    // The replayed 001 registers the Client, so ready() is true; the MONITOR
    // seed the replayed 005 triggers must not drain a held NICK into the
    // swallowing transport. What waits behind the NICK waits with it.
    const { conn, lines } = backlog();
    conn.raw('NICK bob', 'user');
    conn.say('#c', 'held');
    (conn as unknown as { restoring: boolean }).restoring = true;
    vi.advanceTimersByTime(2000);
    expect(lines).toHaveLength(5);
    conn.raw('MONITOR + bob', 'lurker');
    vi.advanceTimersByTime(4000);
    expect(lines).toHaveLength(5);
    (conn as unknown as { restoring: boolean }).restoring = false;
    (conn as unknown as { sendPacer: { resume(): void } }).sendPacer.resume();
    expect(lines.slice(5)).toEqual(['NICK bob', 'PRIVMSG #c :held']);
    conn.dispose();
  });

  it('sends what the transport passes during a restore: the replay reconciles with PARTs', () => {
    const { conn, lines } = backlog();
    (conn as unknown as { restoring: boolean }).restoring = true;
    conn.part('#c');
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('PART #c');
    conn.dispose();
  });
});

describe('lanes', () => {
  it("the autojoin's JOIN goes ahead of chat waiting; a user's /join waits its turn", () => {
    const { conn, lines } = backlog();
    conn.say('#c', 'one');
    conn.join('#auto', undefined, 'high');
    conn.join('#mine');
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('JOIN #auto');
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('PRIVMSG #c :one');
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('JOIN #mine');
    conn.dispose();
  });

  it('the presence list rebuilt on a re-attach waits behind what the user says', () => {
    const { conn, lines } = backlog();
    (conn as unknown as { monitor: { sync(n: string[], l: number): unknown } }).monitor.sync(
      ['bob'],
      10,
    );
    conn.say('#c', 'hi');
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('PRIVMSG #c :hi');
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('MONITOR + bob');
    conn.dispose();
  });

  it("the restore's own MODE asks about the nick we have when it goes", () => {
    // A NICK goes ahead of it in the high lane. Built when queued, the MODE
    // would name the old nick and get a 502. Unpaced, it goes with the NICK.
    const { conn, lines } = backlog();
    conn.raw('NICK bob');
    (conn as unknown as { requestOwnModes(): void }).requestOwnModes();
    (conn as unknown as { currentNick: string }).currentNick = 'bob';
    expect(lines).toHaveLength(5);
    vi.advanceTimersByTime(2000);
    expect(lines.slice(-2)).toEqual(['NICK bob', 'MODE bob']);
    conn.dispose();
  });

  it('a NOTICE or a /me never arms an XDCC request; a PRIVMSG does', () => {
    const { conn } = backlog();
    const arm = vi
      .spyOn(
        (conn as unknown as { dcc: { maybeArmDcc(t: string, x: string): void } }).dcc,
        'maybeArmDcc',
      )
      .mockImplementation(() => {});
    conn.notice('bot', 'xdcc send #5');
    conn.action('bot', 'xdcc send #5');
    vi.advanceTimersByTime(4000);
    expect(arm).not.toHaveBeenCalled();
    conn.say('bot', 'xdcc send #5');
    vi.advanceTimersByTime(2000);
    expect(arm).toHaveBeenCalledWith('bot', 'xdcc send #5');
    conn.dispose();
  });

  it("Lurker's own MODE after a join waits behind what the user says", () => {
    const { conn, lines } = backlog();
    conn.client.user.nick = 'alice';
    conn.client.emit('join', { channel: '#x', nick: 'alice' });
    conn.say('#c', 'hi');
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('PRIVMSG #c :hi');
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('MODE #x');
    conn.dispose();
  });
});

describe('flood protection off (#1193)', () => {
  it('sends a burst at once on a network the user turned it off for, and reports nothing waiting', () => {
    const { conn, lines, published } = backlog({ flood_protection: 0 });
    for (let i = 0; i < 10; i++) conn.say('#c', `burst ${i}`);
    expect(lines).toHaveLength(15);
    expect(lines.at(-1)).toBe('PRIVMSG #c :burst 9');
    vi.advanceTimersByTime(EMPTY_HOLD_MS);
    expect(published.filter((e) => e.type === 'send-queue' && e.waiting !== 0)).toEqual([]);
    conn.dispose();
  });

  it('turned off while lines wait, the edit applies to them at once', () => {
    const { conn, lines } = backlog();
    conn.say('#c', 'waiting');
    conn.say('#c', 'too');
    expect(lines).toHaveLength(5);
    conn.networkEdited({ ...conn.network, flood_protection: 0 });
    expect(lines.slice(-2)).toEqual(['PRIVMSG #c :waiting', 'PRIVMSG #c :too']);
    expect(conn.network.flood_protection).toBe(0);
    // What the backlog was charged before the flip still stands, so once
    // that has decayed five go and the sixth waits.
    conn.networkEdited({ ...conn.network, flood_protection: 1 });
    vi.advanceTimersByTime(BURST_BUDGET_MS);
    for (let i = 0; i < 6; i++) conn.say('#c', `again ${i}`);
    expect(lines).toHaveLength(12);
    vi.advanceTimersByTime(2000);
    expect(lines).toHaveLength(13);
    conn.dispose();
  });

  it('an edit that leaves protection as it was changes nothing about a wait', () => {
    const { conn, lines } = backlog();
    conn.say('#c', 'waiting');
    conn.networkEdited({ ...conn.network, flood_protection: 1, nick: 'renamed' });
    expect(lines).toHaveLength(5);
    vi.advanceTimersByTime(2000);
    expect(lines).toHaveLength(6);
    conn.dispose();
  });
});

describe('a held message shows as pending (#1326)', () => {
  const pendingFrames = (published: Array<Record<string, unknown>>) =>
    published.filter((e) => String(e.type).startsWith('send-pending'));
  const heldOf = (published: Array<Record<string, unknown>>) =>
    pendingFrames(published)
      .filter((e) => e.type === 'send-pending')
      .map((e) => e.pending as { id: string; target: string; kind: string; text: string });
  const ownRow = (target: string, text: string, type = 'message') => ({
    type,
    target,
    text,
    self: true,
  });

  it('announces nothing for a message that goes at once', () => {
    const { conn, published } = backlog();
    expect(pendingFrames(published)).toEqual([]);
    expect(conn.snapshot().sendPending).toEqual([]);
    conn.dispose();
  });

  it('announces a message the queue holds, on the server buffer, naming its own', () => {
    const { conn, published } = backlog();
    conn.say('#c', 'held');
    // Not addressed to the buffer itself: the hub drops frames for a closed
    // buffer, and the end of the wait must arrive.
    expect(pendingFrames(published)).toEqual([
      {
        type: 'send-pending',
        target: expect.stringMatching(/^:server:/),
        pending: {
          id: expect.any(String),
          target: '#c',
          kind: 'privmsg',
          text: 'held',
          at: expect.any(String),
        },
      },
    ]);
    expect(conn.snapshot().sendPending).toEqual([heldOf(published)[0]]);
    conn.dispose();
  });

  // backlog() replaces publish(), so the echo's row is handed to what the
  // real one calls after publishing.
  const echoed = (conn: IrcConnection, event: ReturnType<typeof ownRow>) => {
    conn.publish(event);
    (conn as unknown as { settlePendingEcho(e: object): void }).settlePendingEcho(event);
  };

  it('has every row of our own looked at, once it is out', async () => {
    const { conn } = backlog();
    conn.say('#c', 'held');
    vi.advanceTimersByTime(2000);
    const settle = vi.fn<(e: object) => void>();
    (conn as unknown as { settlePendingEcho: typeof settle }).settlePendingEcho = settle;
    const event = { type: 'typing', target: '#c', nick: 'alice', state: 'done', self: true };
    IrcConnection.prototype.publish.call(conn, event);
    expect(settle).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(settle).toHaveBeenCalledWith(event);
    conn.dispose();
  });

  it("ends the wait as the echo's row is published, where the echo is the row", () => {
    const { conn, lines, published } = backlog();
    conn.say('#c', 'held');
    const { id } = heldOf(published)[0];
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('PRIVMSG #c :held');
    // Sent, and still pending until the echo's row.
    expect(pendingFrames(published)).toHaveLength(1);
    expect(conn.snapshot().sendPending).toHaveLength(1);
    echoed(conn, ownRow('#c', 'something else'));
    echoed(conn, ownRow('#d', 'held'));
    echoed(conn, ownRow('#c', 'held', 'notice'));
    expect(pendingFrames(published)).toHaveLength(1);
    echoed(conn, ownRow('#C', 'held'));
    expect(pendingFrames(published).at(-1)).toEqual({
      type: 'send-pending-done',
      target: expect.stringMatching(/^:server:/),
      pendingId: id,
      sent: true,
    });
    const types = published.map((e) => e.type);
    expect(types.lastIndexOf('send-pending-done')).toBeGreaterThan(types.lastIndexOf('message'));
    expect(conn.snapshot().sendPending).toEqual([]);
    conn.dispose();
  });

  it('ends the wait after a while when no echo comes', () => {
    const { conn, published } = backlog();
    conn.say('#c', 'held');
    vi.advanceTimersByTime(2000);
    vi.advanceTimersByTime(PENDING_ECHO_WAIT_MS - 1);
    expect(pendingFrames(published)).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(pendingFrames(published).at(-1)).toMatchObject({
      type: 'send-pending-done',
      sent: true,
    });
    conn.dispose();
  });

  it("publishes the sender's row when the line goes, ahead of the end of the wait", () => {
    const { conn, published } = backlog();
    const row = () => conn.publish(ownRow('#c', 'held'));
    conn.say('#c', 'held', null, { row });
    expect(published.some((e) => e.type === 'message')).toBe(false);
    vi.advanceTimersByTime(2000);
    const types = published.map((e) => e.type);
    expect(types.indexOf('message')).toBeGreaterThan(types.indexOf('send-pending'));
    expect(types.indexOf('send-pending-done')).toBeGreaterThan(types.indexOf('message'));
    expect(pendingFrames(published).at(-1)).toMatchObject({ sent: true });
    conn.dispose();
  });

  // The client shows a keyed line from the keypress, and the end of the wait
  // is how it learns the row has landed.
  it('announces a keyed message that goes at once, and ends the wait after its row', () => {
    const conn = backlog({ flood_protection: 0 }).conn;
    const published: Array<Record<string, unknown>> = [];
    conn.publish = (event: Record<string, unknown>) => {
      published.push(event);
      return undefined;
    };
    withSendKey('key-1', () =>
      conn.say('#c', 'now', null, { row: () => conn.publish(ownRow('#c', 'now')) }),
    );
    expect(published.map((e) => e.type)).toEqual(['send-pending', 'message', 'send-pending-done']);
    expect(published[0]!.pending).toMatchObject({ target: '#c', text: 'now', key: 'key-1' });
    expect(published[2]).toMatchObject({ sent: true });
    conn.dispose();
  });

  it('holds a keyed message that went at once until its echo', () => {
    const conn = backlog({ flood_protection: 0 }).conn;
    const published: Array<Record<string, unknown>> = [];
    const publish = conn.publish.bind(conn);
    conn.publish = (event: Record<string, unknown>) => {
      published.push(event);
      return publish(event as never);
    };
    withSendKey('key-2', () => conn.say('#c', 'echoed'));
    expect(pendingFrames(published).map((e) => e.type)).toEqual(['send-pending']);
    echoed(conn, ownRow('#c', 'echoed'));
    expect(pendingFrames(published).at(-1)).toMatchObject({
      type: 'send-pending-done',
      sent: true,
    });
    conn.dispose();
  });

  // Colours stripped under +c: the echo is the line, with other text.
  it('ends a keyed wait on an echo the server rewrote, oldest first', () => {
    const conn = backlog({ flood_protection: 0 }).conn;
    const published: Array<Record<string, unknown>> = [];
    const publish = conn.publish.bind(conn);
    conn.publish = (event: Record<string, unknown>) => {
      published.push(event);
      return publish(event as never);
    };
    withSendKey('key-a', () => conn.say('#c', '\x02one\x02'));
    withSendKey('key-b', () => conn.say('#c', 'two'));
    const [one, two] = heldOf(published);
    echoed(conn, ownRow('#d', 'one'));
    echoed(conn, ownRow('#c', 'one', 'notice'));
    expect(pendingFrames(published).filter((e) => e.type === 'send-pending-done')).toEqual([]);
    echoed(conn, ownRow('#c', 'one'));
    echoed(conn, ownRow('#c', 'two'));
    expect(
      pendingFrames(published)
        .filter((e) => e.type === 'send-pending-done')
        .map((e) => e.pendingId),
    ).toEqual([one!.id, two!.id]);
    conn.dispose();
  });

  it('keeps the key to the send it was given for', () => {
    const conn = backlog({ flood_protection: 0 }).conn;
    const published: Array<Record<string, unknown>> = [];
    conn.publish = (event: Record<string, unknown>) => {
      published.push(event);
      return undefined;
    };
    withSendKey('key-3', () => conn.say('#c', 'one'));
    conn.say('#c', 'two');
    expect(heldOf(published).map((p) => p.text)).toEqual(['one']);
    conn.dispose();
  });

  it('publishes the row at once for a message that does not wait', () => {
    const conn = backlog({ flood_protection: 0 }).conn;
    const published: Array<Record<string, unknown>> = [];
    conn.publish = (event: Record<string, unknown>) => {
      published.push(event);
      return undefined;
    };
    conn.say('#c', 'now', null, { row: () => conn.publish(ownRow('#c', 'now')) });
    expect(published.map((e) => e.type)).toEqual(['message']);
    conn.dispose();
  });

  it('ends the wait even when the hook of whoever sent it throws', () => {
    const { conn, published } = backlog();
    const row = vi.fn<() => void>();
    conn.say('#c', 'held', null, {
      row,
      onSent: () => {
        throw new Error('hook');
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.advanceTimersByTime(2000);
    warn.mockRestore();
    expect(row).toHaveBeenCalledTimes(1);
    expect(pendingFrames(published).at(-1)).toMatchObject({
      type: 'send-pending-done',
      sent: true,
    });
    expect(conn.snapshot().sendPending).toEqual([]);
    conn.dispose();
  });

  it('shows a /me as the action it is, without its CTCP wrapping', () => {
    const { conn, published } = backlog();
    conn.action('#c', 'waves');
    conn.notice('#c', 'psst');
    expect(heldOf(published)).toMatchObject([
      { target: '#c', kind: 'action', text: 'waves' },
      { target: '#c', kind: 'notice', text: 'psst' },
    ]);
    conn.dispose();
  });

  it('holds a notice where chat.notice_buffer will put its row, and its echo ends the wait', () => {
    // The echo is matched by buffer and text: a wait named for the nick would
    // sit out the whole echo timeout under a row already drawn (#1174).
    settingsService.update(1, { 'chat.notice_buffer': 'auto' });
    try {
      const { conn, published, lines } = backlog();
      conn.notice('nobuffer', 'psst');
      expect(heldOf(published)).toMatchObject([
        { target: ':server:1', kind: 'notice', text: '→ nobuffer: psst' },
      ]);
      vi.advanceTimersByTime(2000);
      expect(lines.at(-1)).toBe('NOTICE nobuffer :psst');
      // Matched on the line as sent, the nick case-folded.
      const row = (to: string, text: string) => ({
        ...ownRow(':server:1', `→ ${to}: ${text}`, 'notice'),
        sentTo: { target: to, text },
      });
      echoed(conn, row('nobuffer', 'other'));
      expect(pendingFrames(published)).toHaveLength(1);
      echoed(conn, row('NoBuffer', 'psst'));
      expect(pendingFrames(published).at(-1)).toMatchObject({
        type: 'send-pending-done',
        sent: true,
      });
      conn.dispose();
    } finally {
      settingsService.reset(1, 'chat.notice_buffer');
    }
  });

  it('a notice held for the server buffer is ended by the echo in their buffer, opened since', () => {
    settingsService.update(1, { 'chat.notice_buffer': 'auto' });
    try {
      const { conn, published } = backlog();
      conn.notice('opened', 'psst');
      vi.advanceTimersByTime(2000);
      echoed(conn, ownRow('Opened', 'psst', 'notice'));
      expect(pendingFrames(published).at(-1)).toMatchObject({ type: 'send-pending-done' });
      conn.dispose();
    } finally {
      settingsService.reset(1, 'chat.notice_buffer');
    }
  });

  it('a notice held in their buffer is ended by the echo in the server buffer, closed since', () => {
    const { conn, published } = backlog();
    conn.notice('closed', 'psst', undefined, null);
    expect(heldOf(published)).toMatchObject([{ target: 'closed', text: 'psst' }]);
    vi.advanceTimersByTime(2000);
    const moved = {
      ...ownRow(':server:1', '→ Closed: psst', 'notice'),
      sentTo: { target: 'Closed', text: 'psst' },
    };
    echoed(conn, moved);
    expect(pendingFrames(published).at(-1)).toMatchObject({ type: 'send-pending-done' });
    conn.dispose();
  });

  it('says a notice kept in the server buffer was not sent there, naming who it was for', () => {
    settingsService.update(1, { 'chat.notice_buffer': 'server' });
    try {
      const { conn, published } = backlog();
      conn.notice('nobody', 'psst');
      expect(conn.flushSendQueue()).toBe(1);
      expect(published.filter((e) => e.type === 'error')).toMatchObject([
        { target: ':server:1', text: expect.stringMatching(/^not sent \(.*\): → nobody: psst$/) },
      ]);
      conn.dispose();
    } finally {
      settingsService.reset(1, 'chat.notice_buffer');
    }
  });

  it('ends the wait unsent, with no row, for a message taken back', () => {
    const { conn, published } = backlog();
    const row = vi.fn<() => void>();
    conn.say('#c', 'never', null, { row });
    const { id } = heldOf(published)[0];
    expect(conn.flushSendQueue()).toBe(1);
    expect(pendingFrames(published).at(-1)).toEqual({
      type: 'send-pending-done',
      target: expect.stringMatching(/^:server:/),
      pendingId: id,
      sent: false,
    });
    expect(row).not.toHaveBeenCalled();
    expect(conn.snapshot().sendPending).toEqual([]);
    conn.dispose();
  });

  it('keeps the row, and the wait, until a re-attach that stores nothing is over', () => {
    const { conn, published } = backlog();
    const row = vi.fn<() => void>();
    conn.say('#c', 'held', null, { row });
    const c = conn as unknown as { restoring: boolean; onEnginePhase(p: string, d: object): void };
    c.restoring = true;
    vi.advanceTimersByTime(2000);
    // Sent, but a restore cannot store its row: it stays pending so no
    // device loses the dimmed row before the stored one exists.
    expect(row).not.toHaveBeenCalled();
    expect(pendingFrames(published)).toHaveLength(1);
    expect(conn.snapshot().sendPending).toHaveLength(1);
    c.restoring = false;
    c.onEnginePhase('live', {});
    expect(row).toHaveBeenCalledTimes(1);
    expect(pendingFrames(published).at(-1)).toMatchObject({
      type: 'send-pending-done',
      sent: true,
    });
    conn.dispose();
  });

  it('stores the row when the re-attach is abandoned instead', () => {
    const { conn, published } = backlog();
    const row = vi.fn<() => void>();
    conn.say('#c', 'held', null, { row });
    const c = conn as unknown as { restoring: boolean; resetRestoreState(): void };
    c.restoring = true;
    vi.advanceTimersByTime(2000);
    expect(row).not.toHaveBeenCalled();
    c.resetRestoreState();
    expect(row).toHaveBeenCalledTimes(1);
    expect(pendingFrames(published).at(-1)).toMatchObject({
      type: 'send-pending-done',
      sent: true,
    });
    conn.dispose();
  });

  it('tells the sender why a message was taken back, and nothing for a lost socket', () => {
    const { conn } = backlog();
    const onDropped = vi.fn<(why?: string) => void>();
    conn.say('#c', 'taken back', null, { onDropped });
    conn.flushSendQueue();
    expect(onDropped.mock.calls).toEqual([['send queue cleared']]);
    conn.say('#c', 'lost', null, { onDropped });
    conn.dispose();
    expect(onDropped.mock.calls).toEqual([['send queue cleared'], [undefined]]);
  });

  it('gives a batch the same account: a reason only when taken back', () => {
    const { conn } = backlog();
    vi.spyOn(conn, 'multilineLimits').mockReturnValue({ maxBytes: 4096, maxLines: 100 });
    const dropped = vi.fn<(text: string, why?: string) => void>();
    conn.sendMultiline('#c', 'a\nb', null, { dropped });
    conn.flushSendQueue();
    expect(dropped.mock.calls).toEqual([['a\nb', 'send queue cleared']]);
    dropped.mockClear();
    conn.sendMultiline('#c', 'c\nd', null, { dropped });
    conn.dispose();
    expect(dropped.mock.calls).toEqual([['c\nd', undefined]]);
  });

  it('ends what was waiting for its echo when the connection is disposed', () => {
    const { conn, published } = backlog();
    conn.say('#c', 'gone');
    conn.say('#c', 'queued');
    vi.advanceTimersByTime(2000);
    const [gone, queued] = heldOf(published);
    conn.dispose();
    const done = pendingFrames(published).filter((e) => e.type === 'send-pending-done');
    expect(done).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pendingId: gone.id, sent: true }),
        expect.objectContaining({ pendingId: queued.id, sent: false }),
      ]),
    );
    expect(done).toHaveLength(2);
  });
});

describe('taking back what waits (#1322)', () => {
  it("/flushq drops the user's waiting messages, marks each not sent, and keeps Lurker's own lines", () => {
    const { conn, lines, published } = backlog();
    conn.say('#c', 'one');
    conn.action('bob', 'waves');
    vi.spyOn(conn, 'multilineLimits').mockReturnValue({ maxBytes: 4096, maxLines: 100 });
    conn.sendMultiline('#c', 'a\nb');
    const replies = (
      conn as unknown as { replies: { send: (asker: 'lurker', line: string) => void } }
    ).replies;
    replies.send('lurker', 'AWAY :gone');
    expect(conn.flushSendQueue()).toBe(3);
    expect(published.filter((e) => e.type === 'error')).toEqual([
      expect.objectContaining({ target: '#c', text: 'not sent (send queue cleared): one' }),
      expect.objectContaining({ target: 'bob', text: 'not sent (send queue cleared): /me waves' }),
      expect.objectContaining({ target: '#c', text: 'not sent (send queue cleared): a\nb' }),
    ]);
    vi.advanceTimersByTime(30_000);
    expect(lines.slice(5)).toEqual(['AWAY :gone']);
    expect(conn.flushSendQueue()).toBe(0);
    conn.dispose();
  });

  it('drops what waits for a channel we are kicked from, and nothing else', () => {
    const { conn, lines, published } = backlog({ join: ['#c', '#d'] });
    conn.say('#C', 'to the channel');
    conn.say('#d', 'elsewhere');
    conn.client.emit('kick', { channel: '#c', nick: 'op', kicked: 'alice', message: 'out' });
    expect(published.filter((e) => e.type === 'error')).toEqual([
      expect.objectContaining({
        target: '#C',
        text: 'not sent (no longer in the channel): to the channel',
      }),
    ]);
    vi.advanceTimersByTime(30_000);
    expect(lines).toContain('PRIVMSG #d :elsewhere');
    expect(lines).not.toContain('PRIVMSG #C :to the channel');
    conn.dispose();
  });

  it("drops a line to the channel's ops (STATUSMSG) with it", () => {
    const { conn, lines, published } = backlog({ join: ['#c'] });
    conn.say('@#c', 'ops only');
    conn.client.emit('kick', { channel: '#c', nick: 'op', kicked: 'alice', message: 'out' });
    expect(published.filter((e) => e.type === 'error')).toEqual([
      expect.objectContaining({ text: 'not sent (no longer in the channel): ops only' }),
    ]);
    vi.advanceTimersByTime(30_000);
    expect(lines).not.toContain('PRIVMSG @#c :ops only');
    conn.dispose();
  });

  it('drops them on a PART we did not send, too', () => {
    const { conn, lines, published } = backlog({ join: ['#c'] });
    conn.say('#c', 'too late');
    conn.client.emit('part', { channel: '#c', nick: 'alice' });
    expect(published.filter((e) => e.type === 'error')).toEqual([
      expect.objectContaining({ text: 'not sent (no longer in the channel): too late' }),
    ]);
    vi.advanceTimersByTime(30_000);
    expect(lines).not.toContain('PRIVMSG #c :too late');
    conn.dispose();
  });

  it('keeps what waits behind a PART of our own: a /cycle, then a line', () => {
    const { conn, lines, published } = backlog({ join: ['#c'] });
    conn.part('#c');
    conn.join('#c');
    conn.say('#c', 'back');
    // The PART goes at its turn, and its echo comes back before the JOIN's.
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toMatch(/^PART #c/);
    conn.client.emit('part', { channel: '#c', nick: 'alice' });
    expect(published.filter((e) => e.type === 'error')).toEqual([]);
    vi.advanceTimersByTime(30_000);
    expect(lines).toContain('PRIVMSG #c :back');
    conn.dispose();
  });

  it('a kick that beats our own PART to the server is still a kick', () => {
    const { conn, lines, published } = backlog({ join: ['#c'] });
    conn.say('#c', 'bye');
    conn.part('#c');
    conn.client.emit('kick', { channel: '#c', nick: 'op', kicked: 'alice', message: 'out' });
    expect(published.filter((e) => e.type === 'error')).toEqual([
      expect.objectContaining({ text: 'not sent (no longer in the channel): bye' }),
    ]);
    vi.advanceTimersByTime(30_000);
    expect(lines).not.toContain('PRIVMSG #c :bye');
    conn.dispose();
  });

  it('drops a line to a list of recipients that names the channel', () => {
    const { conn, lines } = backlog({ join: ['#c', '#d'] });
    conn.say('#d,#c', 'both');
    conn.client.emit('kick', { channel: '#c', nick: 'op', kicked: 'alice', message: 'out' });
    vi.advanceTimersByTime(30_000);
    expect(lines).not.toContain('PRIVMSG #d,#c :both');
    conn.dispose();
  });

  it('says so once a re-attach is over, when the channel went with one', () => {
    const { conn, published } = backlog({ join: ['#c'] });
    conn.say('#c', 'held');
    conn.restoring = true;
    conn.client.emit('kick', { channel: '#c', nick: 'op', kicked: 'alice', message: 'out' });
    expect(published.filter((e) => e.type === 'error')).toEqual([]);
    // The replay is done and the backlog read: the engine's 'live' phase.
    conn.restoring = false;
    (conn as unknown as { onEnginePhase: (phase: string, info: object) => void }).onEnginePhase(
      'live',
      {},
    );
    expect(published.filter((e) => e.type === 'error')).toEqual([
      expect.objectContaining({ text: 'not sent (no longer in the channel): held' }),
    ]);
    conn.dispose();
  });

  it('leaves the queue alone when someone else is kicked', () => {
    const { conn, lines } = backlog({ join: ['#c'], peers: ['bob'] });
    conn.say('#c', 'still going');
    conn.client.emit('kick', { channel: '#c', nick: 'op', kicked: 'bob', message: 'out' });
    vi.advanceTimersByTime(2000);
    expect(lines).toContain('PRIVMSG #c :still going');
    conn.dispose();
  });
});

describe('SAFERATE (#1320)', () => {
  // The 005 as the server sends it, through the framework's own parser.
  function isupport(conn: IrcConnection, tokens: string): void {
    conn.client.connection.addReadBuffer(
      `:irc.example.test 005 alice ${tokens} :are supported by this server`,
    );
  }

  it.each(['SAFERATE', 'soju.im/SAFERATE'])(
    'stops pacing once the server advertises %s, and sends what was waiting',
    (token) => {
      const { conn, lines } = backlog();
      conn.say('#c', 'waiting');
      conn.say('#c', 'too');
      expect(lines).toHaveLength(5);
      isupport(conn, `CHANTYPES=# ${token} NETWORK=Example`);
      expect(lines.slice(-2)).toEqual(['PRIVMSG #c :waiting', 'PRIVMSG #c :too']);
      const before = lines.length;
      for (let i = 0; i < 10; i++) conn.say('#c', `burst ${i}`);
      expect(lines).toHaveLength(before + 10);
      conn.dispose();
    },
  );

  it('keeps pacing a server whose 005 does not say it', () => {
    const { conn, lines } = backlog();
    conn.say('#c', 'waiting');
    isupport(conn, 'CHANTYPES=# SAFELIST NETWORK=Example');
    expect(lines).not.toContain('PRIVMSG #c :waiting');
    vi.advanceTimersByTime(2000);
    expect(lines).toContain('PRIVMSG #c :waiting');
    conn.dispose();
  });

  it("keeps pacing Lurker's own lines there, so they never crowd the server ahead of chat", () => {
    const { conn, lines } = backlog();
    isupport(conn, 'SAFERATE');
    const replies = (
      conn as unknown as { replies: { send: (asker: 'lurker', line: string) => void } }
    ).replies;
    for (let i = 0; i < 3; i++) replies.send('lurker', `AWAY :gone ${i}`);
    expect(lines.filter((l) => l.startsWith('AWAY'))).toHaveLength(0);
    conn.say('#c', 'typed');
    expect(lines.at(-1)).toBe('PRIVMSG #c :typed');
    vi.advanceTimersByTime(2000);
    expect(lines.filter((l) => l.startsWith('AWAY'))).toHaveLength(1);
    conn.dispose();
  });

  it('takes the token however it is written, and gives it up when the server takes it back', () => {
    const { conn, lines } = backlog();
    isupport(conn, 'CHANTYPES=# SAFERATE= NETWORK=Example');
    conn.say('#c', 'at once');
    expect(lines.at(-1)).toBe('PRIVMSG #c :at once');
    isupport(conn, '-SAFERATE');
    // The budget is as full as the backlog left it: this one waits again.
    conn.say('#c', 'paced again');
    expect(lines).not.toContain('PRIVMSG #c :paced again');
    conn.dispose();
  });

  it('keeps what the socket said through an engine link drop, over the replayed burst', () => {
    const { conn, lines } = backlog();
    isupport(conn, 'SAFERATE');
    isupport(conn, '-SAFERATE');
    // Only our link to the engine went; the engine still holds the socket.
    const held = conn as unknown as { engineSocketAlive: boolean; restoring: boolean };
    held.engineSocketAlive = true;
    conn.client.emit('close');
    // The re-attach replays the burst as recorded, before the withdrawal.
    held.restoring = true;
    isupport(conn, 'SAFERATE');
    held.restoring = false;
    conn.say('#c', 'still paced');
    expect(lines).not.toContain('PRIVMSG #c :still paced');
    conn.dispose();
  });

  it('forgets it with the socket: the next server speaks for itself', () => {
    const { conn, lines, registered } = backlog();
    isupport(conn, 'SAFERATE');
    conn.client.emit('close');
    lines.length = 0;
    registered(true);
    // The framework keeps the last socket's tokens in its options, so they
    // are not read from there.
    isupport(conn, 'CHANTYPES=# NETWORK=Example');
    for (let i = 0; i < 6; i++) conn.say('#c', `again ${i}`);
    expect(lines.filter((l) => l.startsWith('PRIVMSG #c :again'))).toHaveLength(5);
    conn.dispose();
  });
});

describe('typing notifications (#1301)', () => {
  // Speaks message-tags; the advance leaves the burst budget unspent.
  function typist(join = ['#c', '#d']): Wire & { typing(): string[] } {
    const wire = backlog({ join });
    (wire.conn.client as unknown as { network: { cap: { enabled: string[] } } }).network = {
      cap: { enabled: ['message-tags'] },
    };
    vi.advanceTimersByTime(BURST_BUDGET_MS);
    wire.lines.length = 0;
    return { ...wire, typing: () => wire.lines.filter((l) => l.includes('TAGMSG')) };
  }

  it('typing a letter and erasing it, over and over, sends one line and holds nothing up', () => {
    const { conn, lines, typing, published } = typist();
    for (let i = 0; i < 20; i++) {
      conn.sendTyping('#c', 'active');
      conn.sendTyping('#c', 'done');
    }
    expect(typing()).toEqual(['@+typing=active TAGMSG #c']);
    conn.say('#c', 'hello');
    expect(lines.at(-1)).toBe('PRIVMSG #c :hello');
    // The message ended the typing for its readers: no `done` follows it.
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS * 3);
    expect(typing()).toHaveLength(1);
    expect(published.filter((e) => e.type === 'send-queue' && e.waiting)).toEqual([]);
    conn.dispose();
  });

  it('carries the newest state once the gap has passed, and only that one', () => {
    const { conn, typing } = typist();
    conn.sendTyping('#c', 'active');
    conn.sendTyping('#c', 'done');
    conn.sendTyping('#c', 'active');
    conn.sendTyping('#c', 'done');
    expect(typing()).toHaveLength(1);
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS - 1);
    expect(typing()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(typing()).toEqual(['@+typing=active TAGMSG #c', '@+typing=done TAGMSG #c']);
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS * 3);
    expect(typing()).toHaveLength(2);
    conn.dispose();
  });

  it('keeps the gap after a done: typing and erasing at leisure is one line per gap', () => {
    const { conn, lines, typing } = typist();
    // Each word is erased after 1 s; the next begins 0.1 s after the `done` went.
    conn.sendTyping('#c', 'active');
    for (let t = 0; t < 60_000; t += 3100) {
      vi.advanceTimersByTime(1000);
      conn.sendTyping('#c', 'done');
      vi.advanceTimersByTime(2100);
      conn.sendTyping('#c', 'active');
    }
    const sent = typing();
    expect(sent.length).toBeLessThanOrEqual(22);
    // The typing left the burst budget: the messages go at once.
    const before = lines.length;
    conn.say('#c', 'one');
    conn.say('#c', 'two');
    conn.say('#c', 'three');
    expect(lines.slice(before)).toEqual([
      'PRIVMSG #c :one',
      'PRIVMSG #c :two',
      'PRIVMSG #c :three',
    ]);
    conn.dispose();
  });

  it('an active right after a done was sent still waits out the gap', () => {
    const { conn, typing } = typist();
    conn.sendTyping('#c', 'active');
    conn.sendTyping('#c', 'done');
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS);
    expect(typing()).toHaveLength(2);
    conn.sendTyping('#c', 'active');
    expect(typing()).toHaveLength(2);
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS - 1);
    expect(typing()).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(typing()).toHaveLength(3);
    conn.dispose();
  });

  it('never sends a done to a target that was not told we were typing', () => {
    const { conn, typing } = typist();
    conn.sendTyping('#c', 'done');
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS * 2);
    expect(typing()).toEqual([]);
    conn.dispose();
  });

  it('keeps each target to its own gap', () => {
    const { conn, typing } = typist();
    conn.sendTyping('#c', 'active');
    conn.sendTyping('#d', 'active');
    expect(typing()).toEqual(['@+typing=active TAGMSG #c', '@+typing=active TAGMSG #d']);
    conn.dispose();
  });

  it('keeps one target to one gap under every spelling the network folds together', () => {
    // An rfc1459 network: [ ] fold to { }.
    db.prepare('UPDATE networks SET casemapping = ? WHERE id = 1').run('rfc1459');
    invalidateCasemappingCache(1);
    try {
      const { conn, lines, typing } = typist(['#c', '#[x]']);
      conn.sendTyping('#[x]', 'active');
      conn.sendTyping('#{X}', 'paused');
      expect(typing()).toEqual(['@+typing=active TAGMSG #[x]']);
      // A message under one spelling takes back the typing owed under the other.
      conn.say('#[x]', 'hello');
      vi.advanceTimersByTime(TYPING_MIN_GAP_MS * 2);
      expect(typing()).toHaveLength(1);
      expect(lines.at(-1)).toBe('PRIVMSG #[x] :hello');
      conn.dispose();
    } finally {
      db.prepare('UPDATE networks SET casemapping = NULL WHERE id = 1').run();
      invalidateCasemappingCache(1);
    }
  });

  it('a minute of typing in fits and starts leaves the budget for the message', () => {
    const { conn, lines, typing } = typist();
    // The web client reports `active` at the first key and `paused` 3 s after the last.
    for (let i = 0; i < 20; i++) {
      conn.sendTyping('#c', 'active');
      vi.advanceTimersByTime(3000);
      conn.sendTyping('#c', 'paused');
      vi.advanceTimersByTime(100);
    }
    // One line per gap at most (as reported: 40 lines in 62 s).
    expect(typing().length).toBeLessThanOrEqual(21);
    const before = lines.length;
    conn.say('#c', 'one');
    conn.say('#c', 'two');
    conn.say('#c', 'three');
    expect(lines.slice(before)).toEqual([
      'PRIVMSG #c :one',
      'PRIVMSG #c :two',
      'PRIVMSG #c :three',
    ]);
    conn.dispose();
  });

  it('behind a backlog, the message takes back the typing queued ahead of it, at no cost', () => {
    const { conn, lines, typing } = typist();
    for (let i = 0; i < 5; i++) conn.say('#fill', `line ${i}`);
    conn.sendTyping('#c', 'active');
    expect(typing()).toEqual([]);
    conn.say('#c', 'hello');
    // The message goes when the first line would have: the typing ahead cost nothing.
    vi.advanceTimersByTime(2000);
    expect(lines.at(-1)).toBe('PRIVMSG #c :hello');
    vi.advanceTimersByTime(BURST_BUDGET_MS);
    expect(typing()).toEqual([]);
    conn.dispose();
  });

  it('takes back a line already made, when the message is written while it waits for the clock', () => {
    // A long channel name: its line costs 3 s, so it is made when 2 s would
    // fit and then waits a second more.
    const long = `#${'x'.repeat(90)}`;
    const { conn, lines, typing } = typist(['#c', long]);
    for (let i = 0; i < 5; i++) conn.say('#fill', `line ${i}`);
    conn.sendTyping(long, 'active');
    vi.advanceTimersByTime(2000);
    expect(typing()).toEqual([]);
    conn.say(long, 'hello');
    vi.advanceTimersByTime(BURST_BUDGET_MS);
    expect(typing()).toEqual([]);
    expect(lines.at(-1)).toBe(`PRIVMSG ${long} :hello`);
    conn.dispose();
  });

  it('a burst of reports arriving at once (a stalled event loop) is one line', () => {
    const { conn, typing } = typist();
    for (const state of ['active', 'paused', 'active', 'paused', 'active', 'paused', 'active'])
      conn.sendTyping('nick', state);
    expect(typing()).toEqual(['@+typing=active TAGMSG nick']);
    // The newest report, another `active`, keeps the reader's six-second indicator alive.
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS);
    expect(typing()).toHaveLength(2);
    conn.dispose();
  });

  it('a done still waiting out its gap is not sent to a channel we have left', () => {
    const { conn, typing } = typist();
    conn.sendTyping('#c', 'active');
    conn.sendTyping('#c', 'done');
    conn.client.emit('part', { channel: '#c', nick: 'alice' });
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS * 2);
    expect(typing()).toEqual(['@+typing=active TAGMSG #c']);
    conn.dispose();
  });

  it('sends nothing, and records nothing as told, while the connection is not registered', () => {
    const { conn, typing, registered } = typist();
    registered(false);
    conn.sendTyping('#c', 'active');
    registered(true);
    conn.sendTyping('#c', 'done');
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS * 2);
    expect(typing()).toEqual([]);
    conn.dispose();
  });

  it('a state waiting out its gap is dropped if the link goes meanwhile, not sent into it', () => {
    const { conn, typing, registered } = typist();
    conn.sendTyping('#c', 'active');
    conn.sendTyping('#c', 'paused');
    registered(false);
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS);
    registered(true);
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS * 2);
    expect(typing()).toEqual(['@+typing=active TAGMSG #c']);
    conn.dispose();
  });

  it('a report the gate refuses takes back the state an earlier report left owed', () => {
    const { conn, typing } = typist();
    conn.sendTyping('#c', 'active');
    conn.sendTyping('#c', 'paused');
    // The server refuses lines to #c; the composer is then emptied.
    conn.unsendableTargets.add('#c');
    conn.sendTyping('#c', 'done');
    conn.unsendableTargets.delete('#c');
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS * 2);
    expect(typing()).toEqual(['@+typing=active TAGMSG #c']);
    conn.dispose();
  });

  it('forgets a target once nothing has been owed it for a while', () => {
    const { conn } = typist();
    const records = () => (conn as unknown as { typingOut: Map<string, unknown> }).typingOut.size;
    conn.sendTyping('#c', 'active');
    conn.say('#c', 'hello');
    conn.sendTyping('#d', 'active');
    conn.sendTyping('#d', 'done');
    expect(records()).toBe(2);
    vi.advanceTimersByTime(TYPING_MIN_GAP_MS + TYPING_FORGET_MS);
    expect(records()).toBe(0);
    conn.dispose();
  });

  it('refuses a target that is not one target', () => {
    const { conn, typing } = typist();
    conn.sendTyping('#c\r\nQUIT', 'active');
    conn.sendTyping('#c #d', 'active');
    conn.sendTyping('#c,#d', 'active');
    conn.sendTyping('#c', 'bogus');
    expect(typing()).toEqual([]);
    conn.dispose();
  });
});
