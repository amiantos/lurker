// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { setupTestDb, TEST_SESSION_SECRET } from '../../test-utils/testApp.js';
import { sign as signCookie } from 'cookie-signature';
import type { IncomingMessage } from 'http';

// Runs at module top level: sets DATABASE_PATH before any dynamic import touches db/index.js.
const testDb = setupTestDb('wshub');

let createUser: typeof import('../../db/users.js').createUser;
let createNetwork: typeof import('../../db/networks.js').createNetwork;
let dbHandle: typeof import('../../db/index.js').default;
let insertMessage: typeof import('../../db/messages.js').insertMessage;
let buffers: typeof import('../../db/buffers.js');
let setClearedState: typeof import('../../db/bufferReads.js').setClearedState;
let setReadState: typeof import('../../db/bufferReads.js').setReadState;
let computeTotalHighlights: typeof import('./wsHub.js').computeTotalHighlights;
let eachUserBufferTarget: typeof import('./wsHub.js').eachUserBufferTarget;
let ircManager: typeof import('../irc/ircManager.js').default;
let ignoreRulesService: typeof import('../rules/ignoreRulesService.js').default;
let buildBufferBacklog: typeof import('./wsHub.js').buildBufferBacklog;
let buildBufferShell: typeof import('./wsHub.js').buildBufferShell;
let buildResumeSlice: typeof import('./wsHub.js').buildResumeSlice;
let RESUME_GAP_CAP: typeof import('./wsHub.js').RESUME_GAP_CAP;
let RESUME_LATEST_LIMIT: typeof import('./wsHub.js').RESUME_LATEST_LIMIT;
let buildOfflineBacklogFrames: typeof import('./wsHub.js').buildOfflineBacklogFrames;
let maxMessageId: typeof import('../../db/messages.js').maxMessageId;
let handleOpenBuffer: typeof import('./wsHub.js').handleOpenBuffer;
let sweepWsHeartbeat: typeof import('./wsHub.js').sweepWsHeartbeat;
let dropIfBackpressured: typeof import('./wsHub.js').dropIfBackpressured;
let buildSystemBacklog: typeof import('./wsHub.js').buildSystemBacklog;
let systemLineToEvent: typeof import('./wsHub.js').systemLineToEvent;
let buildSystemHistoryReply: typeof import('./wsHub.js').buildSystemHistoryReply;
let startChanlistRefresh: typeof import('./wsHub.js').startChanlistRefresh;
let DM_ELIGIBLE_TYPES: typeof import('./wsHub.js').DM_ELIGIBLE_TYPES;
let reopensClosedBuffer: typeof import('./wsHub.js').reopensClosedBuffer;
let chanlist: typeof import('../../db/chanlist.js');
let systemMessages: typeof import('../../db/systemMessages.js').default;

let userId: number;
let networkId: number;

beforeAll(async () => {
  ({ createUser } = await import('../../db/users.js'));
  ({ createNetwork } = await import('../../db/networks.js'));
  dbHandle = (await import('../../db/index.js')).default;
  ({ insertMessage, maxMessageId } = await import('../../db/messages.js'));
  buffers = await import('../../db/buffers.js');
  ({ setClearedState, setReadState } = await import('../../db/bufferReads.js'));
  ircManager = (await import('../irc/ircManager.js')).default;
  ignoreRulesService = (await import('../rules/ignoreRulesService.js')).default;
  ({
    computeTotalHighlights,
    eachUserBufferTarget,
    buildBufferBacklog,
    buildBufferShell,
    buildResumeSlice,
    RESUME_GAP_CAP,
    RESUME_LATEST_LIMIT,
    buildOfflineBacklogFrames,
    handleOpenBuffer,
    sweepWsHeartbeat,
    dropIfBackpressured,
    buildSystemBacklog,
    systemLineToEvent,
    buildSystemHistoryReply,
    startChanlistRefresh,
    DM_ELIGIBLE_TYPES,
    reopensClosedBuffer,
  } = await import('./wsHub.js'));
  chanlist = await import('../../db/chanlist.js');
  systemMessages = (await import('../../db/systemMessages.js')).default;

  userId = createUser('alice').id;
  const net = createNetwork(userId, {
    name: 'libera',
    host: 'h',
    port: 6697,
    tls: true,
    nick: 'alice',
  });
  networkId = net!.id;
});

afterAll(() => testDb.cleanup());

function seed(target: string, text: string): number {
  // Production mints the registry row when an event persists; direct history writes mirror that.
  buffers.ensureExists(userId, networkId, target);
  return Number(
    insertMessage({
      networkId,
      target,
      time: new Date().toISOString(),
      type: 'message',
      nick: 'bob',
      text,
      self: false,
    }).id,
  );
}

// Mirrors production: a closable buffer always has a row, and close/reopen are update-only.
function closeBuffer(uid: number, nid: number, target: string): void {
  buffers.ensureOpen(uid, nid, target);
  buffers.close(uid, nid, target);
}
function isClosed(uid: number, nid: number, target: string): boolean {
  return buffers.isClosed(uid, nid, target);
}
function reopenBuffer(uid: number, nid: number, target: string): boolean {
  return buffers.reopen(uid, nid, target);
}

// send() gates on `readyState === OPEN`, so the two must match for a frame to be captured.
function mockWs() {
  const frames: Array<Record<string, unknown>> = [];
  const ws = { OPEN: 1, readyState: 1, send: (s: string) => frames.push(JSON.parse(s)) };
  return { ws: ws as unknown as Parameters<typeof handleOpenBuffer>[0], frames };
}

// authenticateUpgrade only reads headers.
const upgrade = (headers: Record<string, string>): IncomingMessage =>
  ({ headers }) as unknown as IncomingMessage;

describe('buildBufferBacklog', () => {
  it('builds a backlog frame from a buffer’s persisted history', () => {
    seed('#bl', 'one');
    seed('#bl', 'two');
    seed('#bl', 'three');
    const frame = buildBufferBacklog(userId, networkId, '#bl');
    expect(frame.kind).toBe('backlog');
    expect(frame.networkId).toBe(networkId);
    expect(frame.target).toBe('#bl');
    expect((frame.events as unknown[]).length).toBe(3);
    // A one-off hydrate ships a standalone recent slice, never a gap.
    expect(frame.mode).toBe('replace');
    // No live IRC connection in the test, so the channel reads as parted.
    expect(frame.joined).toBe(false);
    expect(frame.unread).toBe(3);
    expect(frame.highlights).toBe(0);
  });

  it('reports a non-channel buffer (DM) as joined', () => {
    seed('carol', 'hi');
    expect(buildBufferBacklog(userId, networkId, 'carol').joined).toBe(true);
  });

  it('carries the buffer id on the frame AND on every event row (the wire directory)', () => {
    seed('#idcarrier', 'hello');
    const frame = buildBufferBacklog(userId, networkId, '#idcarrier');
    const row = buffers.getBuffer(userId, networkId, '#idcarrier')!;
    expect(frame.bufferId).toBe(row.id);
    for (const e of frame.events as Array<{ bufferId?: number }>) {
      expect(e.bufferId).toBe(row.id);
    }
  });

  it('says hasMoreOlder:false for an empty buffer so the hydrate is not read as a shell', () => {
    // Without the field, `events:[]` reads as a shell (`events:[]` + hasMoreOlder:true) and
    // the client never hydrates.
    buffers.ensureExists(userId, networkId, 'emptybuf');
    const frame = buildBufferBacklog(userId, networkId, 'emptybuf');
    expect((frame.events as unknown[]).length).toBe(0);
    expect(frame.hasMoreOlder).toBe(false);
  });

  it('says hasMoreOlder:false when the whole history fits in the slice', () => {
    seed('#shortlog', 'only one');
    expect(buildBufferBacklog(userId, networkId, '#shortlog').hasMoreOlder).toBe(false);
  });

  it('says hasMoreOlder:true when history predates the slice', () => {
    // 200 is the slice cap, so 201 rows leaves exactly one older than the tail.
    for (let i = 0; i < 201; i++) seed('#longlog', `m${i}`);
    const frame = buildBufferBacklog(userId, networkId, '#longlog');
    expect((frame.events as unknown[]).length).toBe(200);
    expect(frame.hasMoreOlder).toBe(true);
  });

  it('server buffer unread counts notable lines only, and includes errors (#470)', () => {
    const target = `:server:${networkId}`;
    const putServer = (type: string, opts: { nick?: string; notable?: boolean } = {}) =>
      insertMessage({
        networkId,
        target,
        time: new Date().toISOString(),
        type,
        nick: opts.nick ?? 'server',
        text: 'x',
        self: false,
        notable: opts.notable,
      });
    putServer('notice', { nick: 'lurker', notable: false });
    putServer('notice', { nick: 'lurker', notable: false });
    putServer('notice', { nick: 'NickServ' });
    putServer('error'); // countNewer would drop this

    const frame = buildBufferBacklog(userId, networkId, target);
    expect((frame.events as unknown[]).length).toBe(4);
    expect(frame.unread).toBe(2);
  });

  it('counts every unread DM line as a highlight (yellow row treatment, like the system buffer)', () => {
    seed('erin', 'one');
    seed('erin', 'two');
    const frame = buildBufferBacklog(userId, networkId, 'erin');
    expect(frame.unread).toBe(2);
    expect(frame.highlights).toBe(2);
  });

  // Clients render a muted buffer as "highlights only", so a whole-buffer NOUNREAD rule
  // withholds the DM promotion: a muted DM counts real matches only.
  describe('a muted DM (#1192)', () => {
    const MUTE = ['NOUNREAD', 'NONOTIFY'];
    // The ladder's rule shape: no mask, no pattern, one target (whole network on null channels).
    const rule = (levels: string[], channels: string[] | null, mask: string | null = null) => ({
      mask,
      channels,
      pattern: null,
      patternKind: 'substr' as const,
      levels,
      isExcept: false,
      expiresAt: null,
    });
    // Removed afterwards so a mute does not leak into later DM assertions in this shared DB.
    function withRule(
      networkIdOrNull: number | null,
      r: ReturnType<typeof rule>,
      body: () => void,
    ): void {
      const added = ignoreRulesService.add(userId, networkIdOrNull, r);
      if (!added.ok) throw new Error(added.error);
      try {
        body();
      } finally {
        ignoreRulesService.removeById(userId, networkIdOrNull, added.id);
      }
    }
    function seedMatched(target: string, text: string): void {
      buffers.ensureExists(userId, networkId, target);
      insertMessage({
        networkId,
        target,
        time: new Date().toISOString(),
        type: 'message',
        nick: 'bob',
        text,
        self: false,
        matchedRuleId: 1,
      });
    }

    it('counts only real highlight matches, like a channel, and recovers when unmuted', () => {
      seed('gwen', 'one');
      seed('gwen', 'two');
      seedMatched('gwen', 'alice: three');
      withRule(networkId, rule(MUTE, ['gwen']), () => {
        const frame = buildBufferBacklog(userId, networkId, 'gwen');
        // Clients hide unread for a muted buffer themselves; only the stamped match badges.
        expect(frame.unread).toBe(3);
        expect(frame.highlights).toBe(1);
      });
      const after = buildBufferBacklog(userId, networkId, 'gwen');
      expect(after.unread).toBe(3);
      expect(after.highlights).toBe(3);
    });

    it('is not muted by the "Nothing" rung (NONOTIFY alone)', () => {
      seed('hank', 'one');
      withRule(networkId, rule(['NONOTIFY'], ['hank']), () => {
        const frame = buildBufferBacklog(userId, networkId, 'hank');
        expect(frame.unread).toBe(1);
        expect(frame.highlights).toBe(1);
      });
    });

    it('is not muted by a per-sender NOUNREAD rule (insert-time accounting is deferred, #359)', () => {
      seed('ivy', 'one');
      withRule(networkId, rule(MUTE, null, 'bob'), () => {
        const frame = buildBufferBacklog(userId, networkId, 'ivy');
        expect(frame.highlights).toBe(1);
      });
    });

    it('is muted by a muted network, and by a global rule naming the peer', () => {
      seed('jo', 'one');
      withRule(networkId, rule(MUTE, null), () => {
        expect(buildBufferBacklog(userId, networkId, 'jo').highlights).toBe(0);
      });
      // A global rule mutes the same: the compiled set is globals ∪ network. A hand-typed
      // `/ignore jo NOUNREAD NONOTIFY` is not this shape: the parser stores a bare nick as a
      // mask, a per-sender rule.
      withRule(null, rule(MUTE, ['jo']), () => {
        expect(buildBufferBacklog(userId, networkId, 'jo').highlights).toBe(0);
      });
      expect(buildBufferBacklog(userId, networkId, 'jo').highlights).toBe(1);
    });

    it('matches the peer case-insensitively, as the clients do', () => {
      seed('Kim', 'one');
      withRule(networkId, rule(MUTE, ['kim']), () => {
        expect(buildBufferBacklog(userId, networkId, 'Kim').highlights).toBe(0);
      });
    });
  });

  it('omits clear-state by default (no marker)', () => {
    seed('#noclear', 'just a message');
    const frame = buildBufferBacklog(userId, networkId, '#noclear');
    expect(frame.clearedBeforeId).toBe(0);
    expect(frame.clearedAt).toBeNull();
  });

  it('ships the /clear marker in the backlog so the client can restore the filter after a reconnect', () => {
    seed('#clear', 'one');
    seed('#clear', 'two');
    const beforeFrame = buildBufferBacklog(userId, networkId, '#clear');
    const boundary = (beforeFrame.events as Array<{ id: number }>).at(-1)!.id;
    const ts = '2026-05-27T12:00:00.000Z';
    setClearedState(userId, networkId, '#clear', boundary, ts);

    const frame = buildBufferBacklog(userId, networkId, '#clear');
    expect(frame.clearedBeforeId).toBe(boundary);
    expect(frame.clearedAt).toBe(ts);
  });
});

describe('buildResumeSlice', () => {
  // The cap constants are imported, not mirrored: a local copy stays green when the server's cap
  // is raised and the boundary cases stop being boundaries.

  it('ships just the missed gap and does not reset when it fits the cap', () => {
    const since = seed('#resumeSmall', 'm0');
    const ids: number[] = [];
    for (let i = 1; i <= 5; i++) ids.push(seed('#resumeSmall', `m${i}`));
    const slice = buildResumeSlice(userId, networkId, '#resumeSmall', since);
    expect(slice.reset).toBe(false);
    expect(slice.mode).toBe('append');
    expect(slice.events.length).toBe(5);
    expect((slice.events[0] as { id: number }).id).toBe(ids[0]);
    expect((slice.events.at(-1) as { id: number }).id).toBe(ids.at(-1));
    // m0 sits below the gap. A shell-only buffer empty-seeds from this frame and would be
    // stranded unopenable on false.
    expect(slice.hasMoreOlder).toBe(true);
  });

  it('reports hasMoreOlder for an empty gap so a shell is not stranded', () => {
    // A shell client empty-seeds from this frame; activate()'s lazy fetch is gated on
    // hasMoreOlder, so false would leave the buffer empty forever.
    seed('#resumeEmptyGap', 'a');
    seed('#resumeEmptyGap', 'b');
    const tail = seed('#resumeEmptyGap', 'c');
    const slice = buildResumeSlice(userId, networkId, '#resumeEmptyGap', tail);
    expect(slice.events.length).toBe(0);
    expect(slice.reset).toBe(false);
    // An empty gap is still a gap: appending nothing must not wipe the tail.
    expect(slice.mode).toBe('append');
    expect(slice.hasMoreOlder).toBe(true);
  });

  it('resets to the latest slice when the gap overflows the cap (issue #205)', () => {
    const since = seed('#resumeBig', 'm0');
    let lastId = since;
    for (let i = 1; i <= RESUME_GAP_CAP + 10; i++) lastId = seed('#resumeBig', `m${i}`);
    const slice = buildResumeSlice(userId, networkId, '#resumeBig', since);
    expect(slice.reset).toBe(true);
    expect(slice.mode).toBe('replace');
    // Latest contiguous slice, not the oldest-after-cursor rows.
    expect(slice.events.length).toBe(RESUME_LATEST_LIMIT);
    expect((slice.events.at(-1) as { id: number }).id).toBe(lastId);
    expect(slice.hasMoreOlder).toBe(true);
  });

  it('appends a gap that exactly fills the cap without truncating it (#469)', () => {
    // Catches an off-by-one in the overflow probe, which the cap+10 case above cannot: a reset
    // here would discard the client's scrollback for a gap that fit.
    const since = seed('#resumeExact', 'm0');
    let lastId = since;
    for (let i = 1; i <= RESUME_GAP_CAP; i++) lastId = seed('#resumeExact', `m${i}`);
    const slice = buildResumeSlice(userId, networkId, '#resumeExact', since);
    expect(slice.mode).toBe('append');
    expect(slice.reset).toBe(false);
    expect(slice.events.length).toBe(RESUME_GAP_CAP);
    expect((slice.events.at(-1) as { id: number }).id).toBe(lastId);
  });

  it('ships the latest slice without reset on first connect (sinceId=0)', () => {
    seed('#resumeFresh', 'a');
    seed('#resumeFresh', 'b');
    const slice = buildResumeSlice(userId, networkId, '#resumeFresh', 0);
    expect(slice.reset).toBe(false);
    expect(slice.events.length).toBe(2);
  });

  it('says replace on a fresh connect even though reset is false (#668)', () => {
    // Both slices report `reset:false`, but one is a standalone latest slice (replace) and the
    // other a contiguous gap (append); only `mode` distinguishes them.
    const since = seed('#resumeAmbiguous', 'm0');
    seed('#resumeAmbiguous', 'm1');
    const fresh = buildResumeSlice(userId, networkId, '#resumeAmbiguous', 0);
    const gap = buildResumeSlice(userId, networkId, '#resumeAmbiguous', since);
    expect(fresh.reset).toBe(gap.reset);
    expect(fresh.mode).toBe('replace');
    expect(gap.mode).toBe('append');
  });
});

describe('buildBufferShell', () => {
  it('ships a message-free, lazy-loadable shell with a correct unread badge', () => {
    seed('#shellchan', 'a');
    seed('#shellchan', 'b');
    const shell = buildBufferShell(userId, networkId, '#shellchan', true);
    expect(shell.kind).toBe('backlog');
    expect((shell.events as unknown[]).length).toBe(0);
    // Omitted, not []: the client applies both under a presence guard, so an empty array would
    // wipe existing state on a re-snapshot.
    expect(shell.inputHistory).toBeUndefined();
    expect(shell.speakers).toBeUndefined();
    // hasMoreOlder gates the client's open-time lazy fetch.
    expect(shell.hasMoreOlder).toBe(true);
    // 'shell', not 'replace': a client that replaced on `events:[]` would un-hydrate a buffer
    // it had already filled.
    expect(shell.mode).toBe('shell');
    expect(shell.unread).toBe(2);
    expect(shell.joined).toBe(true);
    expect(buildBufferShell(userId, networkId, '#shellchan', false).joined).toBe(false);
  });

  it('counts past the old 1000 cap: the badge is the whole number (#1436)', async () => {
    const { UNREAD_COUNT_CAP } = await import('../../db/messages.js');
    const lines = UNREAD_COUNT_CAP + 5;
    let last = 0;
    dbHandle.transaction(() => {
      for (let i = 0; i < lines; i += 1) last = seed('#deepshell', `line ${i}`);
    })();
    expect(buildBufferShell(userId, networkId, '#deepshell', true).unread).toBe(lines);
    seed('#deepshell', 'one more');
    expect(buildBufferShell(userId, networkId, '#deepshell', true).unread).toBe(lines + 1);
    setReadState(userId, networkId, '#deepshell', last);
    expect(buildBufferShell(userId, networkId, '#deepshell', true).unread).toBe(1);
  });

  it('resolves its own bufferId, or takes a precomputed one without a lookup', () => {
    seed('#shellid', 'x');
    const row = buffers.getBuffer(userId, networkId, '#shellid')!;
    expect(buildBufferShell(userId, networkId, '#shellid', true).bufferId).toBe(row.id);
    // null is the no-row contract: passed through, not re-resolved.
    expect(buildBufferShell(userId, networkId, '#shellid', true, { bufferId: null }).bufferId).toBe(
      null,
    );
  });
});

describe('maxMessageId (fresh-connect cursor)', () => {
  it('returns the global max message id, tracking new inserts', () => {
    const before = maxMessageId();
    const id = seed('#cursor', 'x');
    expect(maxMessageId()).toBeGreaterThanOrEqual(id);
    expect(maxMessageId()).toBeGreaterThan(before);
  });
});

describe('buildOfflineBacklogFrames', () => {
  // No live IRC connection, so every network is offline. Each test uses a fresh network to be
  // independent of history seeded by sibling tests.
  it('ships offline channel/DM buffers as lazy-load shells; the server buffer stays real', () => {
    const net = createNetwork(userId, {
      name: 'offnet',
      host: 'h',
      port: 6697,
      tls: true,
      nick: 'alice',
    });
    const offId = net!.id;
    const seedOff = (target: string, text: string): void => {
      // `:server:` never has a registry row.
      if (!target.startsWith(':')) buffers.ensureExists(userId, offId, target);
      insertMessage({
        networkId: offId,
        target,
        time: new Date().toISOString(),
        type: 'message',
        nick: 'bob',
        text,
        self: false,
      });
    };
    seedOff('#offline', 'a');
    seedOff('#offline', 'b');
    seedOff('dave', 'dm');
    seedOff(`:server:${offId}`, 'server notice');

    const byTarget = new Map(
      buildOfflineBacklogFrames(userId)
        .filter((f) => f.networkId === offId)
        .map((f) => [f.target as string, f]),
    );

    const chan = byTarget.get('#offline')!;
    expect(chan.kind).toBe('backlog');
    expect((chan.events as unknown[]).length).toBe(0);
    expect(chan.hasMoreOlder).toBe(true);
    expect(chan.unread).toBe(2);
    // Omitted, not [], so a re-snapshot cannot wipe it.
    expect(chan.inputHistory).toBeUndefined();
    expect(chan.joined).toBe(false);

    const dm = byTarget.get('dave')!;
    expect((dm.events as unknown[]).length).toBe(0);
    expect(dm.hasMoreOlder).toBe(true);
    expect(dm.joined).toBe(true);

    // Ships its real recent slice so the disconnect reason is visible without opening it.
    const server = byTarget.get(`:server:${offId}`)!;
    expect((server.events as unknown[]).length).toBe(1);
  });

  it('skips a closed buffer but never the server pseudo-buffer', () => {
    const net = createNetwork(userId, {
      name: 'offnet2',
      host: 'h',
      port: 6697,
      tls: true,
      nick: 'alice',
    });
    const offId = net!.id;
    buffers.ensureExists(userId, offId, '#hidden');
    insertMessage({
      networkId: offId,
      target: '#hidden',
      time: new Date().toISOString(),
      type: 'message',
      nick: 'bob',
      text: 'x',
      self: false,
    });
    closeBuffer(userId, offId, '#hidden');

    const targets = buildOfflineBacklogFrames(userId)
      .filter((f) => f.networkId === offId)
      .map((f) => f.target);
    expect(targets).not.toContain('#hidden');
    expect(targets).toContain(`:server:${offId}`);
  });
});

describe('DM_ELIGIBLE_TYPES (#439)', () => {
  it('excludes notice so a notice never reopens a closed buffer', () => {
    expect(DM_ELIGIBLE_TYPES.has('message')).toBe(true);
    expect(DM_ELIGIBLE_TYPES.has('action')).toBe(true);
    expect(DM_ELIGIBLE_TYPES.has('notice')).toBe(false);
  });
});

describe('reopensClosedBuffer join-precedence', () => {
  // The live event pipe and the snapshot walk (eachUserBufferTarget) must agree
  // on which signals outrank a closed flag.
  it('reopens on a self-join, which carries no message id', () => {
    expect(reopensClosedBuffer('channel-joined', null)).toBe(true);
    expect(reopensClosedBuffer('channel-joined', undefined)).toBe(true);
  });

  it('reopens on a persisted DM-eligible message', () => {
    expect(reopensClosedBuffer('message', 42)).toBe(true);
    expect(reopensClosedBuffer('action', 42)).toBe(true);
  });

  it('stays closed for an unpersisted message or an ephemeral event', () => {
    expect(reopensClosedBuffer('message', null)).toBe(false);
    expect(reopensClosedBuffer('typing', null)).toBe(false);
    expect(reopensClosedBuffer('names', null)).toBe(false);
    expect(reopensClosedBuffer('notice', 42)).toBe(false);
    // Leaving a channel must not resurrect its buffer.
    expect(reopensClosedBuffer('channel-parted', null)).toBe(false);
  });
});

describe('handleOpenBuffer', () => {
  it("does not mint a dead buffer for a history-less '&'/'+'/'!' channel (no JOIN path)", () => {
    // Non-'#' channel prefixes have no join wiring here: an open kind='channel'
    // row would be a dead buffer that never receives a JOIN.
    const { ws, frames } = mockWs();
    handleOpenBuffer(ws, userId, networkId, '&local-unvisited');
    expect(frames).toHaveLength(0);
    expect(buffers.getBuffer(userId, networkId, '&local-unvisited')).toBeUndefined();
  });

  it('answers with a backlog for a joined channel that has no persisted messages', () => {
    // A joined channel with no lines (freshly joined, or history cleared) must not take
    // the JOIN branch, which replies `buffer-opened` and no backlog: an on-demand client
    // would spend its one hydrate request and spin for the rest of the connection.
    buffers.ensureExists(userId, networkId, '#emptyjoined');
    const spy = vi.spyOn(ircManager, 'getConnection').mockReturnValue({
      isChannelJoined: (n: string) => n.toLowerCase() === '#emptyjoined',
      namesEventFor: () => undefined, // the per-socket `names` (#1292) is not under test
    } as never);
    try {
      const { ws, frames } = mockWs();
      handleOpenBuffer(ws, userId, networkId, '#emptyjoined');
      const backlog = frames.find((f) => f.kind === 'backlog');
      expect(backlog, 'open-buffer must always answer an existing buffer').toBeDefined();
      expect((backlog!.events as unknown[]).length).toBe(0);
      // hasMoreOlder:false lets the client read an empty answer as hydrated, not as
      // a shell to fetch later.
      expect(backlog!.hasMoreOlder).toBe(false);
      expect(frames.some((f) => f.kind === 'buffer-opened')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("stays a no-op for an unjoined '&' channel even though it has a row", () => {
    // `channelJoined` answers `true` for anything not starting with '#', so it would
    // report an unjoined '&' channel as joined. Membership is checked directly.
    buffers.ensureExists(userId, networkId, '&unjoined');
    const spy = vi
      .spyOn(ircManager, 'getConnection')
      .mockReturnValue({ isChannelJoined: () => false, namesEventFor: () => undefined } as never);
    try {
      const { ws, frames } = mockWs();
      handleOpenBuffer(ws, userId, networkId, '&unjoined');
      expect(frames).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("answers a JOINED '&' channel, which is a channel prefix too", () => {
    buffers.ensureExists(userId, networkId, '&joined');
    const spy = vi.spyOn(ircManager, 'getConnection').mockReturnValue({
      isChannelJoined: (n: string) => n.toLowerCase() === '&joined',
      namesEventFor: () => undefined,
    } as never);
    try {
      const { ws, frames } = mockWs();
      handleOpenBuffer(ws, userId, networkId, '&joined');
      expect(frames.some((f) => f.kind === 'backlog')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('reopens a since-closed channel without re-JOINing, resolving casing case-insensitively', () => {
    seed('#reopen', 'history line');
    closeBuffer(userId, networkId, '#reopen');
    expect(isClosed(userId, networkId, '#reopen')).toBe(true);

    const { ws, frames } = mockWs();
    handleOpenBuffer(ws, userId, networkId, '#ReOpen');

    expect(isClosed(userId, networkId, '#reopen')).toBe(false);
    expect(frames.find((f) => f.kind === 'backlog')?.target).toBe('#reopen');
    expect(frames.find((f) => f.kind === 'buffer-opened')?.target).toBe('#reopen');
  });

  it("sizes the hydrate reply in rendered rows when asked (countBy:'renderable')", () => {
    // A client that hydrates with open-buffer rather than {mode:'latest'} (iOS) gets
    // its first screenful from this frame, so it needs the knob `history` carries
    // (#10) or a netsplit-heavy channel opens looking blank.
    buffers.ensureExists(userId, networkId, '#churn');
    for (let i = 1; i <= 20; i += 1) {
      for (let j = 0; j < 30; j += 1) {
        insertMessage({
          networkId,
          target: '#churn',
          time: new Date().toISOString(),
          type: 'join',
          nick: `n${j}`,
          self: false,
        });
      }
      seed('#churn', `m${i}`);
    }
    const messagesIn = (frames: Array<Record<string, unknown>>): unknown[] => {
      const backlog = frames.find((f) => f.kind === 'backlog')!;
      return (backlog.events as Array<Record<string, unknown>>)
        .filter((e) => e.type === 'message')
        .map((e) => e.text);
    };

    const plain = mockWs();
    handleOpenBuffer(plain.ws, userId, networkId, '#churn');
    const asked = mockWs();
    handleOpenBuffer(asked.ws, userId, networkId, '#churn', 'renderable');

    // The fixed 200-row slice is mostly presence churn: seven messages of twenty.
    expect(messagesIn(plain.frames)).toEqual(['m14', 'm15', 'm16', 'm17', 'm18', 'm19', 'm20']);
    // Sized in rendered rows, every message comes back, join runs included.
    expect(messagesIn(asked.frames)).toHaveLength(20);
  });

  it('joins a channel with no history instead of reopening', () => {
    const { ws, frames } = mockWs();
    handleOpenBuffer(ws, userId, networkId, '#never-visited');
    expect(frames.some((f) => f.kind === 'backlog')).toBe(false);
    expect(frames.find((f) => f.kind === 'buffer-opened')?.target).toBe('#never-visited');
  });

  it('ignores blank, zero-network, and server-buffer requests', () => {
    const { ws, frames } = mockWs();
    handleOpenBuffer(ws, userId, networkId, ':server:1');
    handleOpenBuffer(ws, userId, networkId, '');
    handleOpenBuffer(ws, userId, 0, '#x');
    expect(frames).toHaveLength(0);
  });
});

function hbWs(isAlive: boolean) {
  const calls = { ping: 0, terminate: 0 };
  const ws = {
    isAlive,
    ping() {
      calls.ping += 1;
    },
    terminate() {
      calls.terminate += 1;
    },
  };
  return { ws, calls };
}

// The mocks carry only the three fields sweepWsHeartbeat touches, so cast at
// the boundary.
function sweep(wss: Array<ReturnType<typeof hbWs>['ws']>): number {
  return sweepWsHeartbeat(wss as unknown as Parameters<typeof sweepWsHeartbeat>[0]);
}

describe('sweepWsHeartbeat', () => {
  it('pings a live socket and re-arms it as pending (isAlive=false)', () => {
    const { ws, calls } = hbWs(true);
    const terminated = sweep([ws]);
    expect(calls.ping).toBe(1);
    expect(calls.terminate).toBe(0);
    expect(ws.isAlive).toBe(false);
    expect(terminated).toBe(0);
  });

  it('terminates a socket that never ponged (isAlive still false next sweep)', () => {
    const { ws, calls } = hbWs(true);
    sweep([ws]);
    const terminated = sweep([ws]);
    expect(calls.terminate).toBe(1);
    // A reaped socket is not re-pinged in the same sweep.
    expect(calls.ping).toBe(1);
    expect(terminated).toBe(1);
  });

  it('spares a socket that ponged between sweeps', () => {
    const { ws, calls } = hbWs(true);
    sweep([ws]);
    ws.isAlive = true; // what the pong handler does
    sweep([ws]);
    expect(calls.terminate).toBe(0);
    expect(calls.ping).toBe(2);
  });

  it('handles a mixed batch and reports the terminated count', () => {
    const live = hbWs(true);
    const dead1 = hbWs(false);
    const dead2 = hbWs(false);
    const terminated = sweep([live.ws, dead1.ws, dead2.ws]);
    expect(terminated).toBe(2);
    expect(live.calls.terminate).toBe(0);
    expect(live.calls.ping).toBe(1);
    expect(dead1.calls.terminate).toBe(1);
    expect(dead2.calls.terminate).toBe(1);
  });
});

function bpWs(bufferedAmount: number) {
  const calls = { terminate: 0 };
  const ws = {
    bufferedAmount,
    backpressure: undefined as { since: number; at: number; floor: number } | undefined,
    terminate() {
      calls.terminate += 1;
    },
  };
  return { ws, calls };
}

function drop(ws: ReturnType<typeof bpWs>['ws'], now: number): boolean {
  return dropIfBackpressured(ws as unknown as Parameters<typeof dropIfBackpressured>[0], now);
}

describe('dropIfBackpressured', () => {
  const CAP = 8 * 1024 * 1024; // mirrors MAX_BUFFERED_BYTES
  const GRACE = 30_000; // mirrors BACKPRESSURE_GRACE_MS

  it('keeps a socket that is draining', () => {
    const { ws, calls } = bpWs(0);
    expect(drop(ws, 1000)).toBe(false);
    expect(calls.terminate).toBe(0);
    expect(ws.backpressure).toBeUndefined();
  });

  it('keeps a socket sitting exactly at the cap', () => {
    const { ws } = bpWs(CAP);
    expect(drop(ws, 1000)).toBe(false);
    expect(ws.backpressure).toBeUndefined();
  });

  it('only starts watching on the first over-cap sighting, never drops on it', () => {
    // A large snapshot burst legitimately queues megabytes, and the first live
    // event lands while it is still draining.
    const { ws, calls } = bpWs(CAP + 1);
    expect(drop(ws, 1000)).toBe(false);
    expect(calls.terminate).toBe(0);
    expect(ws.backpressure).toEqual({ since: 1000, at: 1000, floor: CAP + 1 });
  });

  it('spares a socket that drains back under the cap, and forgets the streak', () => {
    const { ws, calls } = bpWs(CAP + 1);
    drop(ws, 1000);
    ws.bufferedAmount = 1024;
    expect(drop(ws, 5000)).toBe(false);
    expect(ws.backpressure).toBeUndefined();
    expect(calls.terminate).toBe(0);
  });

  it('spares a big-but-draining socket indefinitely (a slow link, not a wedge)', () => {
    // A 12 MiB snapshot on a weak link stays over the cap far longer than the grace
    // while draining normally. Every new low restarts the clock; dropping it would
    // reconnect it into an identical burst, forever.
    const { ws, calls } = bpWs(12 * 1024 * 1024);
    let t = 1000;
    for (let queued = 12 * 1024 * 1024; queued > CAP; queued -= 256 * 1024) {
      ws.bufferedAmount = queued;
      expect(drop(ws, t)).toBe(false);
      t += 10_000; // cumulatively several times the grace
    }
    expect(calls.terminate).toBe(0);
  });

  it('holds on while still inside the grace period', () => {
    const { ws, calls } = bpWs(CAP + 1);
    drop(ws, 1000);
    expect(drop(ws, 1000 + GRACE - 1)).toBe(false);
    expect(calls.terminate).toBe(0);
  });

  it('terminates a socket that made no progress for the full grace period', () => {
    // terminate, not close(1013): a close frame would queue behind the stuck
    // bytes and ws would hold the connection for its 30s closeTimeout. The client
    // resumes via ?since.
    const { ws, calls } = bpWs(CAP + 1);
    drop(ws, 1000);
    expect(drop(ws, 1000 + GRACE)).toBe(true);
    expect(calls.terminate).toBe(1);
  });

  it('terminates a socket whose queue is still GROWING after the grace', () => {
    const { ws, calls } = bpWs(CAP + 1);
    drop(ws, 1000);
    ws.bufferedAmount = CAP * 2;
    expect(drop(ws, 1000 + GRACE)).toBe(true);
    expect(calls.terminate).toBe(1);
  });

  it('restarts the streak when the last observation is older than the grace', () => {
    // Observation happens only during fan-out, so calls can be minutes apart. A
    // socket that drained unobserved and went over again must not be judged against
    // the stale timestamp, which would drop it on the first sighting.
    const { ws, calls } = bpWs(CAP + 1);
    drop(ws, 1000);
    const muchLater = 1000 + GRACE * 3;
    expect(drop(ws, muchLater)).toBe(false);
    expect(calls.terminate).toBe(0);
    expect(ws.backpressure).toEqual({ since: muchLater, at: muchLater, floor: CAP + 1 });
  });

  it('reports the drop even when terminate throws on an already-dying socket', () => {
    const ws = {
      bufferedAmount: CAP + 1,
      backpressure: { since: 1000, at: 1000, floor: CAP + 1 } as
        | { since: number; at: number; floor: number }
        | undefined,
      terminate() {
        throw new Error('already closing');
      },
    };
    expect(drop(ws as unknown as ReturnType<typeof bpWs>['ws'], 1000 + GRACE)).toBe(true);
  });
});

describe('system buffer delivery (#355)', () => {
  function sysLine(uid: number | null, over: Record<string, unknown> = {}): number {
    return systemMessages.insert({
      userId: uid,
      ts: new Date().toISOString(),
      level: 'info',
      scope: 'lurker',
      source: 'server',
      text: 'sys',
      ...over,
    }).id;
  }

  it('systemLineToEvent maps a line to the system-buffer event shape', () => {
    const row = systemMessages.insert({
      userId: null,
      ts: '2026-01-01T00:00:00.000Z',
      level: 'warn',
      scope: 'net:Libera',
      source: 'server',
      text: 'hello',
      fields: { networkId: 42 },
    });
    expect(systemLineToEvent(row)).toMatchObject({
      id: row.id,
      networkId: null,
      target: ':system:',
      type: 'system',
      originNetworkId: 42,
      text: 'hello',
      time: '2026-01-01T00:00:00.000Z',
      level: 'warn',
      scope: 'net:Libera',
      source: 'server',
    });
    expect(systemLineToEvent({ ...row, fields: null }).originNetworkId).toBeNull();
  });

  it('buildSystemBacklog ships a backlog frame (events oldest-first + read-state)', () => {
    const u = createUser('sys-backlog').id;
    const ids = [sysLine(u), sysLine(u), sysLine(u)];
    const frame = buildSystemBacklog(u);
    expect(frame.kind).toBe('backlog');
    expect(frame.networkId).toBeNull();
    expect(frame.target).toBe(':system:');
    expect(frame.joined).toBe(true);
    // The system buffer ships `reset:false` while meaning replace: it ignores
    // ?since, since its own id sequence makes the cursor meaningless (#668).
    expect(frame.reset).toBe(false);
    expect(frame.mode).toBe('replace');
    const evIds = (frame.events as Array<{ id: number }>).map((e) => e.id);
    expect(evIds.slice(-3)).toEqual(ids);
    expect(frame).toHaveProperty('lastReadId');
    expect(frame).toHaveProperty('hasMoreOlder');
  });

  it('buildSystemHistoryReply pages older (before) and around an anchor', () => {
    const u = createUser('sys-history').id;
    const ids = Array.from({ length: 5 }, () => sysLine(u));
    const before = buildSystemHistoryReply(u, { mode: 'before', before: ids[2], limit: 50 });
    expect(before.mode).toBe('before');
    expect((before.events as Array<{ id: number }>).map((e) => e.id).slice(-2)).toEqual(
      ids.slice(0, 2),
    );
    const around = buildSystemHistoryReply(u, { mode: 'around', anchorId: ids[2], limit: 1 });
    expect((around.events as Array<{ id: number }>).map((e) => e.id)).toEqual([
      ids[1],
      ids[2],
      ids[3],
    ]);
    expect(around.hasMoreNewer).toBe(true);
  });

  it('buildSystemHistoryReply rejects a bad anchor/after id with an error frame', () => {
    const u = createUser('sys-history-bad').id;
    expect(buildSystemHistoryReply(u, { mode: 'around', anchorId: 0 })).toMatchObject({
      kind: 'error',
    });
    expect(buildSystemHistoryReply(u, { mode: 'after', afterId: -1 })).toMatchObject({
      kind: 'error',
    });
  });
});

describe('startChanlistRefresh (issue #396)', () => {
  it('wipes the prior cache so a refresh drops departed channels', () => {
    const net = createNetwork(userId, {
      name: 'chanlist-refresh',
      host: 'h',
      port: 6697,
      tls: true,
      nick: 'alice',
    });
    const nid = net!.id;

    chanlist.upsertChannels(nid, [
      { channel: '#a', topic: 'a', num_users: 5 },
      { channel: '#b', topic: 'b', num_users: 4 },
      { channel: '#gone', topic: 'gone', num_users: 1 },
    ]);
    expect(chanlist.countChannels(nid)).toBe(3);

    // The reset happens at send time and does not rely on the server echoing
    // RPL_LISTSTART (321).
    startChanlistRefresh(nid);
    expect(chanlist.countChannels(nid)).toBe(0);
    expect(chanlist.getMeta(nid)).toMatchObject({
      inProgress: true,
      totalCount: 0,
      fetchedAt: null,
    });

    // #gone is removed server-side. Without the reset it would survive the
    // additive upsert (#396).
    chanlist.upsertChannels(nid, [
      { channel: '#a', topic: 'a', num_users: 6 },
      { channel: '#b', topic: 'b', num_users: 4 },
    ]);
    const names = chanlist
      .searchChannels(nid, { sortBy: 'name', sortDir: 'asc' })
      .rows.map((r) => r.channel);
    expect(names).toEqual(['#a', '#b']);
    expect(names).not.toContain('#gone');
  });
});

// Drives the PWA app-icon badge (#451). Own user/network, so the shared per-file
// DB seeded by the other suites does not perturb the totals.
describe('computeTotalHighlights', () => {
  it('counts every buffer with history (even never-opened ones), respects read pointers, excludes closed', () => {
    const u = createUser('badger').id;
    const net = createNetwork(u, {
      name: 'n',
      host: 'h',
      port: 6697,
      tls: true,
      nick: 'badger',
    })!.id;
    const ins = (target: string, text: string) => {
      buffers.ensureExists(u, net, target); // the live filter mints the row
      return Number(
        insertMessage({
          networkId: net,
          target,
          time: new Date().toISOString(),
          type: 'message',
          nick: 'bob',
          text,
          self: false,
        }).id,
      );
    };

    // Asserts deltas against a baseline: the system-buffer term includes global
    // (user_id NULL) system messages other suites seeded in the shared per-file DB.
    const base = computeTotalHighlights(u);

    // Never-opened DM (no read pointer). The client counts these from lastReadId 0,
    // so the badge total must too.
    ins('frank', 'hey');
    ins('frank', 'you around?');
    expect(computeTotalHighlights(u)).toBe(base + 2);

    // Plain channel lines with no highlight-rule match add 0.
    ins('#noise', 'chatter');
    ins('#noise', 'more chatter');
    expect(computeTotalHighlights(u)).toBe(base + 2);

    const d1 = ins('dave', 'one');
    setReadState(u, net, 'dave', d1);
    ins('dave', 'two');
    const d3 = ins('dave', 'three');
    expect(computeTotalHighlights(u)).toBe(base + 4); // frank 2 + dave 2

    // Closed buffers are excluded: the client drops them from its store.
    closeBuffer(u, net, 'frank');
    expect(computeTotalHighlights(u)).toBe(base + 2);
    reopenBuffer(u, net, 'frank');
    expect(computeTotalHighlights(u)).toBe(base + 4);

    setReadState(u, net, 'dave', d3);
    expect(computeTotalHighlights(u)).toBe(base + 2);

    // A muted DM drops out of the app-icon badge as it does the sidebar (#1192).
    const mute = ignoreRulesService.add(u, net, {
      mask: null,
      channels: ['frank'],
      pattern: null,
      patternKind: 'substr',
      levels: ['NOUNREAD', 'NONOTIFY'],
      isExcept: false,
      expiresAt: null,
    });
    if (!mute.ok) throw new Error(mute.error);
    expect(computeTotalHighlights(u)).toBe(base);
    ignoreRulesService.removeById(u, net, mute.id);
    expect(computeTotalHighlights(u)).toBe(base + 2);
  });
});

// The connect snapshot's live loop, buildOfflineBacklogFrames and
// computeTotalHighlights all walk eachUserBufferTarget (#454). These lock the
// closed-vs-joined precedence on a live network and per-buffer highlight parity
// between the frames the client receives and the badge total.
describe('eachUserBufferTarget / badge-vs-snapshot parity (#454)', () => {
  // Live-connection stand-in: the enumerator reads network.id, the lowercased-keyed
  // channels map (values().name surfaces joined channels with no history) and the
  // fold-aware isChannelJoined probe (#707), stubbed with the legacy fold. It is injected into the shared ircManager singleton, so clear it
  // or sibling offline tests see a lingering live connection.
  type LiveConn = ReturnType<typeof ircManager.listConnections>[number];
  function stubLiveConn(netId: number, joinedChannels: string[]): LiveConn {
    const channels = new Map(joinedChannels.map((c) => [c.toLowerCase(), { name: c }]));
    return {
      network: { id: netId },
      channels,
      isChannelJoined: (name: string) => channels.has(name.toLowerCase()),
    } as unknown as LiveConn;
  }
  function setLiveConn(uid: number, conn: LiveConn) {
    // connectionsForUser creates the inner map if absent.
    ircManager.connectionsForUser(uid).set(conn.network.id, conn);
  }
  function clearLiveConns(uid: number) {
    ircManager.connectionsForUser(uid).clear();
  }

  const netFor = (uid: number, name: string) =>
    createNetwork(uid, { name, host: 'h', port: 6697, tls: true, nick: 'x' })!.id;
  const ins = (net: number, target: string, text: string, matchedRuleId: number | null = null) => {
    // Mints the buffer row as the live filter does.
    const owner = dbHandle.prepare('SELECT user_id AS uid FROM networks WHERE id = ?').get(net) as {
      uid: number;
    };
    buffers.ensureExists(owner.uid, net, target);
    return Number(
      insertMessage({
        networkId: net,
        target,
        time: new Date().toISOString(),
        type: 'message',
        nick: 'bob',
        text,
        self: false,
        matchedRuleId,
      }).id,
    );
  };

  it('counts a closed-but-currently-joined channel — a live join beats a stale closed flag (finding #3)', () => {
    const u = createUser('racer').id;
    const net = netFor(u, 'race');
    const base = computeTotalHighlights(u);

    // matched_rule_id set makes these channel highlights.
    ins(net, '#joined', 'ping alice', 1);
    ins(net, '#joined', 'alice again', 1);
    expect(computeTotalHighlights(u)).toBe(base + 2);

    closeBuffer(u, net, '#joined');
    expect(computeTotalHighlights(u)).toBe(base);

    // Autorejoin/reconnect race: stale closed flag, but the live connection reports
    // it joined. The snapshot ships the buffer, so the badge total must count it.
    setLiveConn(u, stubLiveConn(net, ['#joined']));
    try {
      expect(computeTotalHighlights(u)).toBe(base + 2);
    } finally {
      clearLiveConns(u);
    }
    expect(computeTotalHighlights(u)).toBe(base);
  });

  it('eachUserBufferTarget honors closed offline but yields a closed channel that is live-joined', () => {
    const u = createUser('enum').id;
    const net = netFor(u, 'enumnet');
    ins(net, '#c', 'hi');
    closeBuffer(u, net, '#c');

    const targetsFor = () =>
      [...eachUserBufferTarget(u)].filter((t) => t.networkId === net).map((t) => t.target);

    expect(targetsFor()).not.toContain('#c');
    expect(targetsFor()).toContain(`:server:${net}`);

    setLiveConn(u, stubLiveConn(net, ['#c']));
    try {
      const live = [...eachUserBufferTarget(u)].filter((t) => t.networkId === net);
      expect(live.map((t) => t.target)).toContain('#c');
      // Callers pick shell-vs-backlog from the yielded connection.
      expect(live.find((t) => t.target === '#c')?.conn).not.toBeNull();
    } finally {
      clearLiveConns(u);
    }
  });

  it('badge total equals the summed highlights of the frames the client actually receives', () => {
    // The client badge sums each snapshot frame's `highlights`; for an all-offline
    // user those frames are the system-buffer frame plus buildOfflineBacklogFrames.
    // Fails if the frame path and the badge path drift.
    const u = createUser('parity').id;
    const net = netFor(u, 'paritynet');

    // Every unread DM line is a highlight.
    ins(net, 'zed', 'yo');
    ins(net, 'zed', 'you there?');
    ins(net, '#chan', 'idle talk');
    ins(net, '#chan', 'hey alice', 1);
    ins(net, '#quiet', 'nothing to see');
    // Closed buffer: excluded from both paths.
    ins(net, '#gone', 'alice?', 1);
    closeBuffer(u, net, '#gone');
    // The server pseudo-buffer is not a DM: 0 highlights.
    ins(net, `:server:${net}`, 'connection notice');

    const systemFrame = buildSystemBacklog(u) as { highlights?: number };
    const offlineHighlights = buildOfflineBacklogFrames(u).reduce(
      (sum, f) => sum + (Number((f as { highlights?: number }).highlights) || 0),
      0,
    );
    const clientTotal = (Number(systemFrame.highlights) || 0) + offlineHighlights;

    expect(clientTotal).toBe(computeTotalHighlights(u));
    // DM 2 + channel mention 1, so the equality above is not a vacuous 0 === 0.
    expect(computeTotalHighlights(u)).toBe(3 + (Number(systemFrame.highlights) || 0));
  });

  it('buildOfflineBacklogFrames reuses a pre-walked enumeration identically to walking itself', () => {
    const u = createUser('reuse').id;
    const net = netFor(u, 'reusenet');
    ins(net, '#a', 'one');
    ins(net, 'dee', 'dm');
    ins(net, '#closed', 'gone');
    closeBuffer(u, net, '#closed');
    ins(net, `:server:${net}`, 'notice');

    const shape = (frames: ReturnType<typeof buildOfflineBacklogFrames>) =>
      frames
        .filter((f) => f.networkId === net)
        .map((f) => `${f.target}|${f.kind}|${(f as { unread?: number }).unread ?? ''}`)
        .sort();

    const standalone = shape(buildOfflineBacklogFrames(u));
    const reused = shape(buildOfflineBacklogFrames(u, [...eachUserBufferTarget(u)]));
    expect(reused).toEqual(standalone);
    expect(standalone.some((s) => s.startsWith('#closed|'))).toBe(false);
    expect(standalone.some((s) => s.startsWith(`:server:${net}|`))).toBe(true);
  });
});

// Browsers cannot set headers on the upgrade, so they authenticate by cookie.
describe('authenticateUpgrade', () => {
  let authenticateUpgrade: typeof import('./wsHub.js').authenticateUpgrade;
  let createSession: typeof import('../../db/sessions.js').createSession;
  let oauth: typeof import('../../db/oauth.js');

  beforeAll(async () => {
    ({ authenticateUpgrade } = await import('./wsHub.js'));
    ({ createSession } = await import('../../db/sessions.js'));
    oauth = await import('../../db/oauth.js');
  });

  it('authenticates a browser via the signed session cookie', () => {
    const { token } = createSession(userId);
    const signed = encodeURIComponent('s:' + signCookie(token, TEST_SESSION_SECRET));
    const auth = authenticateUpgrade(
      upgrade({ cookie: `lurker_session=${signed}` }),
      TEST_SESSION_SECRET,
    );
    expect(auth?.user.id).toBe(userId);
    expect(auth?.oauthTokenId).toBeNull();
  });

  it('authenticates a native client via a bearer session token', () => {
    const { token } = createSession(userId);
    const auth = authenticateUpgrade(
      upgrade({ authorization: `Bearer ${token}` }),
      TEST_SESSION_SECRET,
    );
    expect(auth?.user.id).toBe(userId);
    expect(auth?.oauthTokenId).toBeNull();
  });

  it('authenticates a third-party app via its OAuth token, and says which token', () => {
    // #891: the token id rides on the socket so revoking the app can find it.
    const app = oauth.createApp({
      clientName: 'Upgrade test app',
      clientUri: null,
      redirectUris: ['urn:ietf:wg:oauth:2.0:oob'],
    });
    const token = oauth.createToken(app.id, userId);
    const auth = authenticateUpgrade(
      upgrade({ authorization: `Bearer ${token}` }),
      TEST_SESSION_SECRET,
    );
    expect(auth?.user.id).toBe(userId);
    expect(auth?.oauthTokenId).toBe(oauth.findTokenByRaw(token)?.id);
  });

  it('rejects an upgrade with no credentials at all', () => {
    expect(authenticateUpgrade(upgrade({}), TEST_SESSION_SECRET)).toBeNull();
  });

  it('rejects an unknown bearer token', () => {
    const auth = authenticateUpgrade(
      upgrade({ authorization: 'Bearer not-a-real-token' }),
      TEST_SESSION_SECRET,
    );
    expect(auth).toBeNull();
  });

  it('rejects a raw (unsigned) session token in the cookie', () => {
    // A bearer token pasted into the cookie lacks the 's:' signature prefix.
    const { token } = createSession(userId);
    const auth = authenticateUpgrade(
      upgrade({ cookie: `lurker_session=${token}` }),
      TEST_SESSION_SECRET,
    );
    expect(auth).toBeNull();
  });

  it('rejects a cookie signed with a different secret', () => {
    const { token } = createSession(userId);
    const signed = encodeURIComponent('s:' + signCookie(token, 'some-other-secret'));
    const auth = authenticateUpgrade(
      upgrade({ cookie: `lurker_session=${signed}` }),
      TEST_SESSION_SECRET,
    );
    expect(auth).toBeNull();
  });
});

// #574
describe('isAllowedUpgradeOrigin', () => {
  let isAllowedUpgradeOrigin: typeof import('./wsHub.js').isAllowedUpgradeOrigin;
  const savedCors = process.env.CORS_ORIGIN;

  beforeAll(async () => {
    ({ isAllowedUpgradeOrigin } = await import('./wsHub.js'));
  });
  afterAll(() => {
    if (savedCors === undefined) delete process.env.CORS_ORIGIN;
    else process.env.CORS_ORIGIN = savedCors;
  });

  it('allows an upgrade with no Origin header (native client)', () => {
    expect(isAllowedUpgradeOrigin(upgrade({ host: 'app.lurker.chat' }))).toBe(true);
  });

  it('allows a same-origin browser upgrade regardless of CORS_ORIGIN', () => {
    process.env.CORS_ORIGIN = 'https://something-else.example';
    expect(
      isAllowedUpgradeOrigin(
        upgrade({ host: 'app.lurker.chat', origin: 'https://app.lurker.chat' }),
      ),
    ).toBe(true);
  });

  it('allows a cross-origin upgrade that matches the configured CORS_ORIGIN', () => {
    process.env.CORS_ORIGIN = 'https://client.example';
    expect(
      isAllowedUpgradeOrigin(upgrade({ host: 'api.internal', origin: 'https://client.example' })),
    ).toBe(true);
  });

  // 1.1.1 reverse-proxy regression: with Host rewritten to the upstream address,
  // only X-Forwarded-Host carries the public host the Origin matches.
  it('allows a same-origin upgrade via X-Forwarded-Host when the proxy rewrote Host', () => {
    delete process.env.CORS_ORIGIN;
    expect(
      isAllowedUpgradeOrigin(
        upgrade({
          host: '127.0.0.1:8015',
          'x-forwarded-host': 'irc.example.com',
          origin: 'https://irc.example.com',
        }),
      ),
    ).toBe(true);
  });

  // An outer proxy hop can rewrite X-Forwarded-Host to an internal name.
  it('accepts a same-origin match on Host even when X-Forwarded-Host is unrelated', () => {
    delete process.env.CORS_ORIGIN;
    expect(
      isAllowedUpgradeOrigin(
        upgrade({
          host: 'irc.example.com',
          'x-forwarded-host': 'internal-name.local',
          origin: 'https://irc.example.com',
        }),
      ),
    ).toBe(true);
  });

  // A browser omits the default port in Origin; a proxy may append it to the
  // host (the nginx `$host:$server_port` idiom).
  it('treats an explicit default port on the forwarded host as same-origin', () => {
    delete process.env.CORS_ORIGIN;
    expect(
      isAllowedUpgradeOrigin(
        upgrade({ host: 'irc.example.com:443', origin: 'https://irc.example.com' }),
      ),
    ).toBe(true);
    expect(
      isAllowedUpgradeOrigin(
        upgrade({ host: 'irc.example.com:80', origin: 'http://irc.example.com' }),
      ),
    ).toBe(true);
  });

  it('matches the forwarded host case-insensitively', () => {
    delete process.env.CORS_ORIGIN;
    expect(
      isAllowedUpgradeOrigin(
        upgrade({ host: 'IRC.Example.COM', origin: 'https://irc.example.com' }),
      ),
    ).toBe(true);
  });

  // CORS_ORIGIN is unrelated so the allowlist cannot mask the same-origin path.
  it('does not treat a non-default explicit port as same-origin', () => {
    process.env.CORS_ORIGIN = 'https://something-else.example';
    expect(
      isAllowedUpgradeOrigin(
        upgrade({ host: 'irc.example.com', origin: 'https://irc.example.com:8443' }),
      ),
    ).toBe(false);
  });

  it('uses only the first host in an X-Forwarded-Host proxy chain', () => {
    delete process.env.CORS_ORIGIN;
    expect(
      isAllowedUpgradeOrigin(
        upgrade({
          host: '127.0.0.1:8015',
          'x-forwarded-host': 'irc.example.com, inner-proxy.internal',
          origin: 'https://irc.example.com',
        }),
      ),
    ).toBe(true);
  });

  it('tolerates a trailing slash on the configured CORS_ORIGIN', () => {
    process.env.CORS_ORIGIN = 'https://client.example/';
    expect(
      isAllowedUpgradeOrigin(upgrade({ host: 'api.internal', origin: 'https://client.example' })),
    ).toBe(true);
  });

  it('treats CORS_ORIGIN as a comma-separated allowlist', () => {
    process.env.CORS_ORIGIN = 'https://a.example, https://b.example';
    expect(
      isAllowedUpgradeOrigin(upgrade({ host: 'api.internal', origin: 'https://b.example' })),
    ).toBe(true);
    expect(
      isAllowedUpgradeOrigin(upgrade({ host: 'api.internal', origin: 'https://c.example' })),
    ).toBe(false);
  });

  it('rejects a cross-site browser upgrade that is neither same-origin nor allowlisted', () => {
    process.env.CORS_ORIGIN = 'https://app.lurker.chat';
    expect(
      isAllowedUpgradeOrigin(upgrade({ host: 'app.lurker.chat', origin: 'https://evil.example' })),
    ).toBe(false);
  });

  it('rejects a cross-site upgrade even if X-Forwarded-Host is forged to another host', () => {
    process.env.CORS_ORIGIN = 'https://app.lurker.chat';
    expect(
      isAllowedUpgradeOrigin(
        upgrade({
          host: 'app.lurker.chat',
          'x-forwarded-host': 'app.lurker.chat',
          origin: 'https://evil.example',
        }),
      ),
    ).toBe(false);
  });

  it('rejects a malformed Origin header from a browser', () => {
    expect(isAllowedUpgradeOrigin(upgrade({ host: 'app.lurker.chat', origin: 'not-a-url' }))).toBe(
      false,
    );
  });
});

// #569
describe('parseProtocolParam', () => {
  let parseProtocolParam: typeof import('./wsHub.js').parseProtocolParam;
  beforeAll(async () => {
    ({ parseProtocolParam } = await import('./wsHub.js'));
  });

  it('returns null when ?v is absent', () => {
    expect(parseProtocolParam('/ws')).toBeNull();
    expect(parseProtocolParam('/ws?since=5')).toBeNull();
  });

  it('parses a positive integer version', () => {
    expect(parseProtocolParam('/ws?v=1')).toBe(1);
    expect(parseProtocolParam('/ws?v=3&since=5')).toBe(3);
  });

  it('returns null for a non-positive or non-numeric version', () => {
    expect(parseProtocolParam('/ws?v=0')).toBeNull();
    expect(parseProtocolParam('/ws?v=-2')).toBeNull();
    expect(parseProtocolParam('/ws?v=abc')).toBeNull();
  });
});

// #574: per-socket token bucket; starts full, refills over time.
describe('allowInboundMessage', () => {
  let allowInboundMessage: typeof import('./wsHub.js').allowInboundMessage;
  beforeAll(async () => {
    ({ allowInboundMessage } = await import('./wsHub.js'));
  });

  it('passes a normal message rate and eventually throttles a sustained flood', () => {
    const ws = {} as Parameters<typeof allowInboundMessage>[0];
    // A tight loop leaves no time to refill.
    let allowed = 0;
    let rejected = 0;
    for (let i = 0; i < 10_000; i++) {
      if (allowInboundMessage(ws)) allowed++;
      else rejected++;
    }
    expect(allowed).toBeGreaterThan(0);
    expect(rejected).toBeGreaterThan(0);
    expect(allowed).toBeLessThan(1_000);
  });
});
