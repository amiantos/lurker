// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { setupTestDb, TEST_SESSION_SECRET } from '../../test-utils/testApp.js';
import { sign as signCookie } from 'cookie-signature';
import type { IncomingMessage } from 'http';

// setupTestDb sets DATABASE_PATH before any dynamic import touches db/index.js,
// so it must run at module top level.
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
  // In production a persisted event mints the registry row (the live filter's
  // ensureExists); tests write history directly, so mirror that here.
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

// Registry shims mirroring production: a buffer you can close necessarily has
// a row (the live filter minted it), and close/reopen are update-only flips.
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

// A WebSocket stand-in that records the frames send() writes. send() gates on
// `readyState === OPEN`, so the two must match for a frame to be captured.
function mockWs() {
  const frames: Array<Record<string, unknown>> = [];
  const ws = { OPEN: 1, readyState: 1, send: (s: string) => frames.push(JSON.parse(s)) };
  return { ws: ws as unknown as Parameters<typeof handleOpenBuffer>[0], frames };
}

// authenticateUpgrade only reads headers, so a bare object stands in for a real
// upgrade request.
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
    // A one-off hydrate always ships a standalone recent slice, never a gap.
    expect(frame.mode).toBe('replace');
    // No live IRC connection in the test → the channel reads as parted.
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
    // The frame answers `open-buffer` — a client's ONE hydrate of this buffer.
    // Omitting the field left `events:[]` indistinguishable from a shell
    // (`events:[] + hasMoreOlder:true`), so the client stayed unhydrated on its
    // loading spinner forever and never re-asked. Non-empty buffers hid it.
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
    putServer('notice', { nick: 'lurker', notable: false }); // "Connecting…" — not unread
    putServer('notice', { nick: 'lurker', notable: false }); // "Reconnecting…" — not unread
    putServer('notice', { nick: 'NickServ' }); // inbound notice → unread
    putServer('error'); // killed/banned → unread (countNewer would drop this)

    const frame = buildBufferBacklog(userId, networkId, target);
    // All 4 lines render in the buffer...
    expect((frame.events as unknown[]).length).toBe(4);
    // ...but only the inbound notice + the error mark it unread.
    expect(frame.unread).toBe(2);
  });

  it('counts every unread DM line as a highlight (yellow row treatment, like the system buffer)', () => {
    seed('erin', 'one');
    seed('erin', 'two');
    const frame = buildBufferBacklog(userId, networkId, 'erin');
    // No highlight rule matched these lines, yet a DM still reports highlights
    // == unread so the buffer-list row lights up yellow with the ● badge.
    expect(frame.unread).toBe(2);
    expect(frame.highlights).toBe(2);
  });

  // #1192. Every client renders a muted buffer as "highlights only", so a DM
  // whose every line is a highlight could not be muted: the Muted rung looked
  // exactly like Nothing. A whole-buffer NOUNREAD rule now withholds the
  // promotion and a muted DM counts like a channel — real matches only.
  describe('a muted DM (#1192)', () => {
    const MUTE = ['NOUNREAD', 'NONOTIFY'];
    // The ladder's rule shape: no mask, no pattern, scoped to the one target
    // (or to the whole network when channels is null).
    const rule = (levels: string[], channels: string[] | null, mask: string | null = null) => ({
      mask,
      channels,
      pattern: null,
      patternKind: 'substr' as const,
      levels,
      isExcept: false,
      expiresAt: null,
    });
    // Add a rule for the test's duration; the returned remover keeps one test's
    // mute from leaking into the next DM assertion in this shared DB.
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
    // A line the insert path stamped as a highlight-rule match.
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
        // Still three unread — the clients hide that themselves for a muted
        // buffer — but only the stamped match badges.
        expect(frame.unread).toBe(3);
        expect(frame.highlights).toBe(1);
      });
      // Rule gone: back to every-line-is-a-highlight.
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
      // The same shape in the global bucket (the ladder writes network-scoped
      // rules; a global one can only come from an import or an older build):
      // the compiled set is globals ∪ network, so it mutes the same. Note a
      // hand-typed `/ignore jo NOUNREAD NONOTIFY` is NOT this shape — the
      // parser stores a bare nick as a mask, i.e. a per-sender rule.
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
  // The REAL constants, imported rather than mirrored. A local copy passes even
  // when it has drifted: raise the server's cap to 800 and a test seeding 500
  // stops being a boundary case and becomes an ordinary sub-cap gap — still
  // green, no longer guarding anything. (Lowering the cap fails loudly, so only
  // the raise direction was silent, which is the one that goes unnoticed.)

  it('ships just the missed gap and does not reset when it fits the cap', () => {
    const since = seed('#resumeSmall', 'm0');
    const ids: number[] = [];
    for (let i = 1; i <= 5; i++) ids.push(seed('#resumeSmall', `m${i}`));
    const slice = buildResumeSlice(userId, networkId, '#resumeSmall', since);
    expect(slice.reset).toBe(false);
    expect(slice.mode).toBe('append');
    expect(slice.events.length).toBe(5);
    // The gap, oldest-first — exactly the rows after the cursor.
    expect((slice.events[0] as { id: number }).id).toBe(ids[0]);
    expect((slice.events.at(-1) as { id: number }).id).toBe(ids.at(-1));
    // hasMoreOlder reflects whether older-than-the-gap rows exist. Here m0 sits
    // below the gap, so it's true. A LOADED buffer ignores this (it appends),
    // but a buffer held only as an empty shell empty-seeds from this frame and
    // would be stranded unopenable if we reported false.
    expect(slice.hasMoreOlder).toBe(true);
  });

  it('reports hasMoreOlder for an empty gap so a shell is not stranded', () => {
    // A buffer with history but no rows past the cursor (nothing new since the
    // client last saw it). The resume frame carries events:[], but the buffer
    // still has older history — a shell client empty-seeds from this frame and
    // must be told so, or activate()'s lazy-fetch (gated on hasMoreOlder) never
    // fires and the buffer shows empty forever.
    seed('#resumeEmptyGap', 'a');
    seed('#resumeEmptyGap', 'b');
    const tail = seed('#resumeEmptyGap', 'c');
    // Cursor at the tail → the gap (id > tail) is empty.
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
    // One more than the cap so the gap is provably truncated.
    for (let i = 1; i <= RESUME_GAP_CAP + 10; i++) lastId = seed('#resumeBig', `m${i}`);
    const slice = buildResumeSlice(userId, networkId, '#resumeBig', since);
    expect(slice.reset).toBe(true);
    expect(slice.mode).toBe('replace');
    // Latest contiguous slice, NOT the oldest-after-cursor rows.
    expect(slice.events.length).toBe(RESUME_LATEST_LIMIT);
    expect((slice.events.at(-1) as { id: number }).id).toBe(lastId);
    // There's older history beyond the latest slice — the client can page up.
    expect(slice.hasMoreOlder).toBe(true);
  });

  it('appends a gap that exactly fills the cap without truncating it (#469)', () => {
    // THE boundary. A gap of exactly RESUME_GAP_CAP rows is complete — the cap
    // bounded it but nothing was dropped — so it must still append. Getting this
    // wrong resets the client wholesale on a gap that fit, throwing away its
    // scrollback for no reason.
    //
    // Guards the probe-first rewrite specifically: the old test was "did the read
    // fill the cap AND is there another row after the last one I read", the new
    // one is "are there MORE than cap rows after the cursor". They agree only if
    // the probe's offset is exact — an off-by-one here flips this case to
    // 'replace' and the cap+10 case above would never catch it.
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
    // THE regression this field exists to prevent. Both this slice and the
    // gap-fill slice above report `reset:false`, but they mean opposite things:
    // this one is a standalone latest slice (replace), that one is a contiguous
    // gap (append). Nothing on the wire distinguished them — a client had to
    // know out-of-band whether it had sent ?since. `mode` says it outright.
    const since = seed('#resumeAmbiguous', 'm0');
    seed('#resumeAmbiguous', 'm1');
    const fresh = buildResumeSlice(userId, networkId, '#resumeAmbiguous', 0);
    const gap = buildResumeSlice(userId, networkId, '#resumeAmbiguous', since);
    expect(fresh.reset).toBe(gap.reset); // indistinguishable on the old field...
    expect(fresh.mode).toBe('replace'); // ...and unambiguous on the new one.
    expect(gap.mode).toBe('append');
  });
});

describe('buildBufferShell', () => {
  it('ships a message-free, lazy-loadable shell with a correct unread badge', () => {
    seed('#shellchan', 'a');
    seed('#shellchan', 'b');
    // Unread reflects the two seeded lines (no read pointer set), so the sidebar
    // badge is right even though we ship zero message rows.
    const shell = buildBufferShell(userId, networkId, '#shellchan', true);
    expect(shell.kind).toBe('backlog');
    expect((shell.events as unknown[]).length).toBe(0);
    // speakers/inputHistory are OMITTED (not []): the client applies both under a
    // presence guard, so an empty array would wipe existing state on a re-snapshot
    // (isFreshNetwork). Absent keys make the client preserve what it has.
    expect(shell.inputHistory).toBeUndefined();
    expect(shell.speakers).toBeUndefined();
    // hasMoreOlder gates the client's open-time lazy fetch — must be true.
    expect(shell.hasMoreOlder).toBe(true);
    // 'shell', NOT 'replace': events:[] means "nothing shipped", not "this
    // buffer is empty". A client that replaced on this would un-hydrate a
    // buffer it had already filled.
    expect(shell.mode).toBe('shell');
    expect(shell.unread).toBe(2);
    // joined is caller-supplied (online membership vs offline parted).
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
    // A live line moves it by one, with nothing recounted.
    seed('#deepshell', 'one more');
    expect(buildBufferShell(userId, networkId, '#deepshell', true).unread).toBe(lines + 1);
    setReadState(userId, networkId, '#deepshell', last);
    expect(buildBufferShell(userId, networkId, '#deepshell', true).unread).toBe(1);
  });

  it('resolves its own bufferId, or takes a precomputed one without a lookup', () => {
    seed('#shellid', 'x');
    const row = buffers.getBuffer(userId, networkId, '#shellid')!;
    expect(buildBufferShell(userId, networkId, '#shellid', true).bufferId).toBe(row.id);
    // The snapshot walk passes the id it already holds; null is the defensive
    // no-row contract and must pass through untouched, not be re-resolved.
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
  // Tests run with no live IRC connection, so every network is "offline" — the
  // exact case a paused/disconnected user hits. Each test uses a fresh network
  // so it doesn't depend on history seeded by sibling tests.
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
      // Mirror the live filter's row-minting — except :server:, never a row.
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

    // Channel ships as a SHELL: no message rows, no input history, but marked
    // hasMoreOlder so the client hydrates it on open — and the unread badge is
    // still correct (both seeded lines are unread) without touching the body.
    const chan = byTarget.get('#offline')!;
    expect(chan.kind).toBe('backlog');
    expect((chan.events as unknown[]).length).toBe(0);
    expect(chan.hasMoreOlder).toBe(true);
    expect(chan.unread).toBe(2);
    // inputHistory/speakers are omitted (not []) so a re-snapshot can't wipe them.
    expect(chan.inputHistory).toBeUndefined();
    // Channels are parted (no live connection tracks them).
    expect(chan.joined).toBe(false);

    // DM buffers are shells too, but have no join concept → reported joined.
    const dm = byTarget.get('dave')!;
    expect((dm.events as unknown[]).length).toBe(0);
    expect(dm.hasMoreOlder).toBe(true);
    expect(dm.joined).toBe(true);

    // The server pseudo-buffer is NOT shelled: it ships its real recent slice so
    // the disconnect reason is visible without opening it.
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
    // The fan-out guard reopens a closed buffer on a DM-eligible event. NOTICE
    // must not be in this set: a notice to a buffer the user closed has to stay
    // closed (it's surfaced transiently in the server buffer instead).
    expect(DM_ELIGIBLE_TYPES.has('message')).toBe(true);
    expect(DM_ELIGIBLE_TYPES.has('action')).toBe(true);
    expect(DM_ELIGIBLE_TYPES.has('notice')).toBe(false);
  });
});

describe('reopensClosedBuffer join-precedence', () => {
  // The live event pipe and the snapshot walk (eachUserBufferTarget) must agree
  // on which signals outrank a closed flag. They didn't: a self-join carries no
  // id, so the live channel-joined was dropped while the snapshot showed the
  // channel regardless — rejoining a closed channel looked like a no-op until
  // the user reloaded and the buffer reappeared on its own.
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
    // A part is not a join — leaving a channel must not resurrect its buffer.
    expect(reopensClosedBuffer('channel-parted', null)).toBe(false);
  });
});

describe('handleOpenBuffer', () => {
  it("does not mint a dead buffer for a history-less '&'/'+'/'!' channel (no JOIN path)", () => {
    // Non-'#' channel prefixes have no join wiring here; before the registry
    // this request was a silent no-op, and it must stay one — minting an open
    // kind='channel' row would plant a permanently dead channel buffer that
    // never receives a JOIN.
    const { ws, frames } = mockWs();
    handleOpenBuffer(ws, userId, networkId, '&local-unvisited');
    expect(frames).toHaveLength(0);
    expect(buffers.getBuffer(userId, networkId, '&local-unvisited')).toBeUndefined();
  });

  it('answers with a backlog for a joined channel that has no persisted messages', () => {
    // The permanent-spinner case. Gating only on "has messages" sent a channel you are
    // sitting in but have no lines for — freshly joined, or history cleared — down the
    // JOIN branch, which replies `buffer-opened` and NO backlog. An on-demand client
    // spends its one hydrate request on something that can never be answered and sits on
    // a loading spinner for the rest of the connection.
    buffers.ensureExists(userId, networkId, '#emptyjoined');
    const spy = vi.spyOn(ircManager, 'getConnection').mockReturnValue({
      isChannelJoined: (n: string) => n.toLowerCase() === '#emptyjoined',
      namesEventFor: () => undefined, // the per-socket `names` (lurker#1292) is not this test's
    } as never);
    try {
      const { ws, frames } = mockWs();
      handleOpenBuffer(ws, userId, networkId, '#emptyjoined');
      const backlog = frames.find((f) => f.kind === 'backlog');
      expect(backlog, 'open-buffer must always answer an existing buffer').toBeDefined();
      expect((backlog!.events as unknown[]).length).toBe(0);
      // hasMoreOlder:false is what lets the client read an empty answer as "hydrated,
      // genuinely nothing here" instead of as another shell to fetch later.
      expect(backlog!.hasMoreOlder).toBe(false);
      expect(frames.some((f) => f.kind === 'buffer-opened')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("stays a no-op for an unjoined '&' channel even though it has a row", () => {
    // '&', '+' and '!' are channels per kindForTarget, but `channelJoined` answers
    // `true` for anything not starting with '#'. Deciding the backlog branch through
    // that helper would report an unjoined `&local` as joined and hand back a backlog
    // for a channel we are not in. Membership is checked directly instead.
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

    // Clicked with different casing than the stored target.
    const { ws, frames } = mockWs();
    handleOpenBuffer(ws, userId, networkId, '#ReOpen');

    // The closed flag is cleared — the buffer is reopened.
    expect(isClosed(userId, networkId, '#reopen')).toBe(false);
    // A backlog frame plus a buffer-opened frame, both keyed by the canonical
    // stored casing rather than the casing that was clicked.
    expect(frames.find((f) => f.kind === 'backlog')?.target).toBe('#reopen');
    expect(frames.find((f) => f.kind === 'buffer-opened')?.target).toBe('#reopen');
  });

  it("sizes the hydrate reply in rendered rows when asked (countBy:'renderable')", () => {
    // For a client that hydrates with open-buffer rather than {mode:'latest'} —
    // iOS does — this frame IS the first screenful, so it needs the same knob
    // `history` carries (#10) or a netsplit-heavy channel opens looking blank.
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

    // The builder's fixed 200-row slice, spent on presence churn: seven messages
    // out of twenty, and the client folds the other 193 rows into a few lines.
    expect(messagesIn(plain.frames)).toEqual(['m14', 'm15', 'm16', 'm17', 'm18', 'm19', 'm20']);
    // Asked in the unit it renders in, the same buffer hands back everything —
    // the runs still ride along so consolidation can summarize them.
    expect(messagesIn(asked.frames)).toHaveLength(20);
  });

  it('joins a channel with no history instead of reopening', () => {
    const { ws, frames } = mockWs();
    handleOpenBuffer(ws, userId, networkId, '#never-visited');
    // No history → no backlog frame, just a buffer-opened for the clicked target.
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

// A minimal ws stand-in that counts ping/terminate calls. isAlive mirrors the
// real per-socket flag the reaper reads and writes.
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

// sweepWsHeartbeat is typed for real LurkerWebSockets; the mocks only carry the
// three fields it touches, so cast at the boundary.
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
    sweep([ws]); // ping; isAlive -> false
    const terminated = sweep([ws]); // no pong arrived -> reap
    expect(calls.terminate).toBe(1);
    // A reaped socket is not re-pinged in the same sweep.
    expect(calls.ping).toBe(1);
    expect(terminated).toBe(1);
  });

  it('spares a socket that ponged between sweeps', () => {
    const { ws, calls } = hbWs(true);
    sweep([ws]); // ping; isAlive -> false
    ws.isAlive = true; // simulate the pong handler firing
    sweep([ws]); // still alive -> ping again, no terminate
    expect(calls.terminate).toBe(0);
    expect(calls.ping).toBe(2);
  });

  it('handles a mixed batch and reports the terminated count', () => {
    const live = hbWs(true); // answered last round
    const dead1 = hbWs(false); // missed last round's pong
    const dead2 = hbWs(false);
    const terminated = sweep([live.ws, dead1.ws, dead2.ws]);
    expect(terminated).toBe(2);
    expect(live.calls.terminate).toBe(0);
    expect(live.calls.ping).toBe(1);
    expect(dead1.calls.terminate).toBe(1);
    expect(dead2.calls.terminate).toBe(1);
  });
});

// A ws stand-in carrying only what the backpressure check reads/calls.
// bufferedAmount is writable so a test can drain it between observations.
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
    // A large synchronous snapshot burst legitimately puts megabytes on the
    // socket, and the first live event lands while it's still draining.
    const { ws, calls } = bpWs(CAP + 1);
    expect(drop(ws, 1000)).toBe(false);
    expect(calls.terminate).toBe(0);
    expect(ws.backpressure).toEqual({ since: 1000, at: 1000, floor: CAP + 1 });
  });

  it('spares a socket that drains back under the cap, and forgets the streak', () => {
    const { ws, calls } = bpWs(CAP + 1);
    drop(ws, 1000);
    ws.bufferedAmount = 1024; // the burst flushed
    expect(drop(ws, 5000)).toBe(false);
    expect(ws.backpressure).toBeUndefined();
    expect(calls.terminate).toBe(0);
  });

  it('spares a big-but-draining socket indefinitely (a slow link, not a wedge)', () => {
    // The regression that a size-over-time rule gets wrong: a 12 MiB snapshot to
    // a phone on a weak link stays over the cap for far longer than the grace
    // while behaving perfectly. Every new low restarts the clock, so it is never
    // dropped — otherwise it reconnects into an identical burst, forever.
    const { ws, calls } = bpWs(12 * 1024 * 1024);
    let t = 1000;
    for (let queued = 12 * 1024 * 1024; queued > CAP; queued -= 256 * 1024) {
      ws.bufferedAmount = queued;
      expect(drop(ws, t)).toBe(false);
      t += 10_000; // 10s per observation — three times the grace, cumulatively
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
    // terminate, not close(1013): a close frame would queue BEHIND the stuck
    // bytes and ws would hold the connection for its 30s closeTimeout, so the
    // memory this exists to reclaim would linger. The client resumes via ?since.
    const { ws, calls } = bpWs(CAP + 1);
    drop(ws, 1000);
    expect(drop(ws, 1000 + GRACE)).toBe(true);
    expect(calls.terminate).toBe(1);
  });

  it('terminates a socket whose queue is still GROWING after the grace', () => {
    const { ws, calls } = bpWs(CAP + 1);
    drop(ws, 1000);
    ws.bufferedAmount = CAP * 2; // no flush; we kept adding
    expect(drop(ws, 1000 + GRACE)).toBe(true);
    expect(calls.terminate).toBe(1);
  });

  it('restarts the streak when the last observation is older than the grace', () => {
    // We only look during fan-out, so a quiet account can go minutes between
    // calls. A socket that went over once, drained unobserved, and went over
    // again on a later burst must not be judged against the stale timestamp —
    // that would drop it on the FIRST sighting of the new burst.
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
      originNetworkId: 42, // pulled from fields, drives the prefix-column name
      text: 'hello',
      time: '2026-01-01T00:00:00.000Z',
      level: 'warn',
      scope: 'net:Libera',
      source: 'server',
    });
    // A line with no fields.networkId is network-agnostic → originNetworkId null.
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
    // The system buffer has always shipped `reset:false` while MEANING replace
    // (it ignores ?since — its own id sequence makes the cursor meaningless).
    // That mismatch is the other half of what #668 fixes.
    expect(frame.reset).toBe(false);
    expect(frame.mode).toBe('replace');
    const evIds = (frame.events as Array<{ id: number }>).map((e) => e.id);
    expect(evIds.slice(-3)).toEqual(ids); // our three, oldest-first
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

    // First /LIST: three channels land in the cache.
    chanlist.upsertChannels(nid, [
      { channel: '#a', topic: 'a', num_users: 5 },
      { channel: '#b', topic: 'b', num_users: 4 },
      { channel: '#gone', topic: 'gone', num_users: 1 },
    ]);
    expect(chanlist.countChannels(nid)).toBe(3);

    // Refresh: this is the send-time reset that no longer relies on the server
    // echoing RPL_LISTSTART (321). The cache is emptied and marked in-progress.
    startChanlistRefresh(nid);
    expect(chanlist.countChannels(nid)).toBe(0);
    expect(chanlist.getMeta(nid)).toMatchObject({
      inProgress: true,
      totalCount: 0,
      fetchedAt: null,
    });

    // The second /LIST returns a smaller set — #gone has been removed server-side.
    // Without the reset above it would survive via the additive upsert (#396).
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

// Drives the PWA app-icon badge (#451). Uses its own user/network so the shared
// per-file DB seeded by the other suites doesn't perturb the totals.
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
      buffers.ensureExists(u, net, target); // the live filter's row-minting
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

    // The system-buffer term is constant for this user across the test (we never
    // add notable system lines), so assert deltas against this baseline rather
    // than absolute totals — keeps the test immune to the shared per-file DB and
    // any global (user_id NULL) system messages other suites seeded.
    const base = computeTotalHighlights(u);

    // Never-opened DM (no read pointer). The client counts these from
    // lastReadId 0, so the badge total must too — this is the regression that
    // made the push badge vanish for buffers the user hadn't opened yet.
    ins('frank', 'hey');
    ins('frank', 'you around?');
    expect(computeTotalHighlights(u)).toBe(base + 2);

    // Never-opened channel, plain lines, no highlight-rule match → adds 0.
    ins('#noise', 'chatter');
    ins('#noise', 'more chatter');
    expect(computeTotalHighlights(u)).toBe(base + 2);

    // DM 'dave': read the first line, then two more arrive → contributes 2.
    const d1 = ins('dave', 'one');
    setReadState(u, net, 'dave', d1);
    ins('dave', 'two');
    const d3 = ins('dave', 'three');
    expect(computeTotalHighlights(u)).toBe(base + 4); // frank 2 + dave 2

    // Closed buffers are excluded — the client drops them from its store.
    closeBuffer(u, net, 'frank');
    expect(computeTotalHighlights(u)).toBe(base + 2);
    reopenBuffer(u, net, 'frank');
    expect(computeTotalHighlights(u)).toBe(base + 4);

    // Reading dave up to its newest line clears its contribution.
    setReadState(u, net, 'dave', d3);
    expect(computeTotalHighlights(u)).toBe(base + 2);

    // A muted DM drops out of the app-icon badge the way it drops out of the
    // sidebar (#1192): frank's two plain lines are no longer highlights.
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

// #454: the connect snapshot's live loop, buildOfflineBacklogFrames, and the
// push-badge total (computeTotalHighlights) all walk the same set of buffers via
// eachUserBufferTarget, so the app-icon badge can't drift from the in-app count.
// These lock the two invariants that used to diverge: the closed-vs-joined
// precedence on a live network (finding #3), and per-buffer highlight parity
// between the frames the client receives and the total the badge shows.
describe('eachUserBufferTarget / badge-vs-snapshot parity (#454)', () => {
  // A minimal live-connection stand-in: the enumerator reads network.id, the
  // lowercased-keyed channels map (values().name to surface joined-but-
  // history-less channels), and the fold-aware isChannelJoined probe (#707)
  // — stubbed here with the legacy fold, which is exact for these undeclared
  // test networks. Injected straight into the shared ircManager singleton —
  // remember to clear it so sibling "offline" tests aren't poisoned by a
  // lingering live connection.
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
    // connectionsForUser creates the inner map if absent — same seam the bouncer
    // test harness uses to inject upstream connections.
    ircManager.connectionsForUser(uid).set(conn.network.id, conn);
  }
  function clearLiveConns(uid: number) {
    ircManager.connectionsForUser(uid).clear();
  }

  const netFor = (uid: number, name: string) =>
    createNetwork(uid, { name, host: 'h', port: 6697, tls: true, nick: 'x' })!.id;
  const ins = (net: number, target: string, text: string, matchedRuleId: number | null = null) => {
    // The live filter's row-minting; the network row knows its owner.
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

    // Two real channel highlights (matched_rule_id set → countHighlightsNewer).
    ins(net, '#joined', 'ping alice', 1);
    ins(net, '#joined', 'alice again', 1);
    // Open + offline: enumerated with history → both highlights count.
    expect(computeTotalHighlights(u)).toBe(base + 2);

    // Closing it while offline hides it from the store, so the badge drops it too.
    closeBuffer(u, net, '#joined');
    expect(computeTotalHighlights(u)).toBe(base);

    // The autorejoin/reconnect race: the buffer still carries a stale closed flag
    // but the live connection reports it currently joined. The snapshot ships it
    // (isHiddenClosedBuffer join-precedence), so the badge total must count it too
    // — the exact undercount that used to make the app-icon badge read low.
    setLiveConn(u, stubLiveConn(net, ['#joined']));
    try {
      expect(computeTotalHighlights(u)).toBe(base + 2);
    } finally {
      clearLiveConns(u);
    }
    // ...and once the connection drops, the closed flag wins again.
    expect(computeTotalHighlights(u)).toBe(base);
  });

  it('eachUserBufferTarget honors closed offline but yields a closed channel that is live-joined', () => {
    const u = createUser('enum').id;
    const net = netFor(u, 'enumnet');
    ins(net, '#c', 'hi');
    closeBuffer(u, net, '#c');

    const targetsFor = () =>
      [...eachUserBufferTarget(u)].filter((t) => t.networkId === net).map((t) => t.target);

    // Offline: nothing is joined, so the closed flag hides #c.
    expect(targetsFor()).not.toContain('#c');
    // The :server: pseudo-buffer is always present and never filtered.
    expect(targetsFor()).toContain(`:server:${net}`);

    setLiveConn(u, stubLiveConn(net, ['#c']));
    try {
      const live = [...eachUserBufferTarget(u)].filter((t) => t.networkId === net);
      expect(live.map((t) => t.target)).toContain('#c');
      // A live yield carries the connection so callers can pick shell-vs-backlog.
      expect(live.find((t) => t.target === '#c')?.conn).not.toBeNull();
    } finally {
      clearLiveConns(u);
    }
  });

  it('badge total equals the summed highlights of the frames the client actually receives', () => {
    // The client's totalHighlights getter sums buf.highlighted, and each buffer's
    // highlighted is set from its snapshot frame's `highlights`. For an all-offline
    // user the client's frames are the system-buffer frame + buildOfflineBacklogFrames,
    // so their highlight sum must equal computeTotalHighlights for the same DB state —
    // the cross-check that fails if the frame path and the badge path ever drift.
    const u = createUser('parity').id;
    const net = netFor(u, 'paritynet');

    // Never-opened DM: every unread line is a highlight (DMs are inherently mentions).
    ins(net, 'zed', 'yo');
    ins(net, 'zed', 'you there?');
    // Channel with one genuine mention among plain chatter → contributes 1.
    ins(net, '#chan', 'idle talk');
    ins(net, '#chan', 'hey alice', 1);
    // Plain channel, no mention → contributes 0 (still enumerated).
    ins(net, '#quiet', 'nothing to see');
    // Closed buffer with a mention → excluded from both paths.
    ins(net, '#gone', 'alice?', 1);
    closeBuffer(u, net, '#gone');
    // Server pseudo-buffer notice → not a DM, no mention rule → 0 highlights.
    ins(net, `:server:${net}`, 'connection notice');

    const systemFrame = buildSystemBacklog(u) as { highlights?: number };
    const offlineHighlights = buildOfflineBacklogFrames(u).reduce(
      (sum, f) => sum + (Number((f as { highlights?: number }).highlights) || 0),
      0,
    );
    const clientTotal = (Number(systemFrame.highlights) || 0) + offlineHighlights;

    expect(clientTotal).toBe(computeTotalHighlights(u));
    // Sanity: the mix actually exercised highlights (DM 2 + channel mention 1),
    // so this isn't a vacuous 0 === 0.
    expect(computeTotalHighlights(u)).toBe(3 + (Number(systemFrame.highlights) || 0));
  });

  it('buildOfflineBacklogFrames reuses a pre-walked enumeration identically to walking itself', () => {
    // The connect snapshot materializes eachUserBufferTarget once and hands it to
    // buildOfflineBacklogFrames so the per-network listBufferTargets/listNetworksForUser
    // DB reads run 1× per snapshot, not once here and once in the live loop. This
    // locks that the reuse path yields the exact same frames as the standalone walk.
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
    // The closed buffer is absent and the server pseudo-buffer is present in both.
    expect(standalone.some((s) => s.startsWith('#closed|'))).toBe(false);
    expect(standalone.some((s) => s.startsWith(`:server:${net}|`))).toBe(true);
  });
});

// The /ws upgrade accepts two credentials: the signed session cookie (browsers)
// and a bearer session token (native clients, which can set headers on the
// upgrade where browsers cannot). Both must land on the same user.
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
    // The cookie path requires the 's:' signature prefix — a bearer token pasted
    // into the cookie must not authenticate.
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

// #574: the /ws upgrade only accepts a same-origin or allowlisted browser
// upgrade; a native client (no Origin header) always passes.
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

  // Regression for the 1.1.1 reverse-proxy break: a proxy that rewrites Host to
  // the upstream address makes the browser Origin host differ from req Host, so
  // the same-origin path can only fire off the public host the proxy advertises
  // in X-Forwarded-Host. Without this, every proxied request fell through to the
  // (brittle) CORS_ORIGIN string match and 403'd.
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

  // A same-origin match on Host must still pass even when X-Forwarded-Host is an
  // unrelated value (e.g. an outer proxy hop that rewrites XFH to an internal
  // name). Matching on EITHER candidate avoids 403'ing a legitimate upgrade.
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

  // A browser omits the default port in Origin, but a proxy may append it to the
  // forwarded host (e.g. the nginx `$host:$server_port` idiom on 443). Normalizing
  // both through the URL parser treats these as the same origin instead of falling
  // through to the allowlist and 403'ing a genuinely same-origin request.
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

  // The default-port normalization must not blur a *different* explicit port into
  // a match — a cross-port Origin is still cross-origin. CORS_ORIGIN is set to an
  // unrelated value so the allowlist can't rescue it and mask the same-origin path.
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

  // The CORS_ORIGIN allowlist path now normalizes both sides, so the two most
  // common self-host footguns — a trailing slash, and a comma-separated list read
  // as one literal string — match instead of silently 403'ing.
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

  // A cross-site attacker forging X-Forwarded-Host to match its own Origin still
  // fails the same-origin path, because the compared host is the *forwarded* one,
  // not the attacker's Origin. (In a real browser the attacker can't set this
  // header at all — this just proves the logic doesn't hand them a bypass.)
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

// #569: the client announces its protocol version via ?v= on the upgrade URL.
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

// #574: per-socket inbound flood control. The bucket starts full, drains one
// token per message, and refills over time.
describe('allowInboundMessage', () => {
  let allowInboundMessage: typeof import('./wsHub.js').allowInboundMessage;
  beforeAll(async () => {
    ({ allowInboundMessage } = await import('./wsHub.js'));
  });

  it('passes a normal message rate and eventually throttles a sustained flood', () => {
    const ws = {} as Parameters<typeof allowInboundMessage>[0];
    // A full bucket admits a burst; a tight loop with no time to refill must hit
    // the floor and start rejecting.
    let allowed = 0;
    let rejected = 0;
    for (let i = 0; i < 10_000; i++) {
      if (allowInboundMessage(ws)) allowed++;
      else rejected++;
    }
    expect(allowed).toBeGreaterThan(0); // the initial burst got through
    expect(rejected).toBeGreaterThan(0); // the flood was throttled
    // Nowhere near all 10k were admitted — the cap held.
    expect(allowed).toBeLessThan(1_000);
  });
});
