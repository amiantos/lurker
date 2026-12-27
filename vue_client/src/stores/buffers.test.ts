// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { nextTick, watch } from 'vue';
import { setActivePinia, createPinia } from 'pinia';

// The actions under test only read activeKey and setActive() from the networks
// store; toasts and the socket are stubbed to keep the import graph small.
const h = vi.hoisted(() => ({
  activeKey: null as string | null,
  states: {} as Record<number, { casemapping?: string | null }>,
}));

vi.mock('./networks.js', () => ({
  useNetworksStore: () => ({
    get states() {
      return h.states;
    },
    get activeKey() {
      return h.activeKey;
    },
    set activeKey(v: string | null) {
      h.activeKey = v;
    },
    setActive(key: string) {
      h.activeKey = key;
    },
    clearActive() {
      h.activeKey = null;
    },
  }),
}));
const toastPush = vi.hoisted(() => vi.fn<(t: { title: string }) => void>());
vi.mock('./toasts.js', () => ({ useToastsStore: () => ({ push: toastPush }) }));
vi.mock('../composables/useSocket.js', () => ({
  // True: the frame went. The mark-read pacer keeps one that did not.
  socketSend: vi.fn<(payload: unknown) => boolean>(() => true),
}));

import {
  useBuffersStore,
  bufferNeedsHydration,
  windowAroundAnchor,
  resetNamesAsked,
  ignoresClear,
} from './buffers.js';
import { announceBuffersOnTouch, announced } from '../test-utils/announceBuffers.js';
import { setReaderPlace } from '../lib/readerPlace.js';
import { useSettingsStore } from './settings.js';
import { socketSend } from '../composables/useSocket.js';
import { flushMarkRead, resetMarkRead } from '../lib/markReadQueue.js';
import { setAttendedForTests } from '../composables/useAttention.js';
import { setViewedBuffer } from '../composables/useViewedBuffer.js';
import { setUnreadDividerShown, unreadDividerShown } from '../lib/unreadDivider.js';

// The store always seeds the app-scoped system buffer (#355); exclude it from
// network-buffer counts.
// A buffer's key is its id, known once the server has announced it.
const chanKey = () => useBuffersStore().findByTarget(1, '#chan')?.key ?? '';
let stopAnnouncing = () => {};
const netBuffers = (store: ReturnType<typeof useBuffersStore>) =>
  store.list.filter((b) => b.networkId != null);

beforeEach(() => {
  setActivePinia(createPinia());
  h.activeKey = null;
  h.states = {};
  vi.mocked(socketSend).mockClear();
  resetMarkRead();
  toastPush.mockClear();
  stopAnnouncing = announceBuffersOnTouch();
});

describe('names fold by the network’s casemapping (#1425)', () => {
  // rfc1459: `[ \ ] ^` are the upper case of `{ | } ~`. ascii folds only A-Z.
  // Neither folds Unicode case; an undeclared network folds with toLowerCase.
  it('folds names by the network’s casemapping', () => {
    h.states = { 1: { casemapping: 'rfc1459' }, 2: { casemapping: 'ascii' }, 3: {} };
    const store = useBuffersStore();
    for (const net of [1, 2, 3]) {
      store.replaceBacklog(net, '#Foo[bar]', [], undefined, undefined, undefined);
      store.replaceBacklog(net, 'Élan^', [], undefined, undefined, undefined);
    }
    expect(store.findByTarget(1, '#foo{BAR}')?.target).toBe('#Foo[bar]');
    expect(store.findDm(1, 'Élan~')?.target).toBe('Élan^');
    expect(store.findDm(1, 'élan^')).toBeNull();
    expect(store.findByTarget(2, '#foo{bar}')).toBeNull();
    expect(store.findByTarget(2, '#FOO[BAR]')?.target).toBe('#Foo[bar]');
    expect(store.findDm(2, 'élan^')).toBeNull();
    expect(store.findByTarget(3, '#foo{bar}')).toBeNull();
    expect(store.findDm(3, 'élan^')?.target).toBe('Élan^');
  });

  it('finds a member by a nick that differs only by rfc1459 case', () => {
    h.states = { 1: { casemapping: 'rfc1459' } };
    const store = useBuffersStore();
    store.setMembers(1, '#chan', [
      { nick: 'foo{m}', modes: ['o'], away: false, account: 'foo', user: 'u', host: 'h' },
    ]);
    expect(store.accountFor(1, 'FOO[M]')).toBe('foo');
    expect(store.userhostFor(1, 'foo[m]')).toBe('u@h');
  });
});

describe('setMembers provisional (#863)', () => {
  const alice = { nick: 'alice', modes: [], away: false };
  const bob = { nick: 'bob', modes: ['o'], away: false };
  const me = { nick: 'me', modes: [], away: false };

  it('keeps a list it already holds when the server says its own is provisional', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#chan', [alice, bob, me]);
    // A re-attach snapshot: the channel rebuilt from the replay's JOIN — just us.
    store.setMembers(1, '#chan', [me], { provisional: true });
    expect(store.findByTarget(1, '#chan')!.members.map((m) => m.nick)).toEqual([
      'alice',
      'bob',
      'me',
    ]);
  });

  it('takes a provisional list when it holds none — something beats nothing', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#fresh', [me], { provisional: true });
    expect(store.findByTarget(1, '#fresh')!.members.map((m) => m.nick)).toEqual(['me']);
  });

  it('a definitive list still replaces, however short', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#chan', [alice, bob, me]);
    store.setMembers(1, '#chan', [me]);
    expect(store.findByTarget(1, '#chan')!.members.map((m) => m.nick)).toEqual(['me']);
  });
});

// The connect snapshot ships every channel with `members: []` + `membersPending`;
// the list arrives with the buffer's first hydration.
describe('membersKnown (lurker#1292)', () => {
  const alice = { nick: 'alice', modes: [], away: false };
  const me = { nick: 'me', modes: [], away: false };

  it('a snapshot channel knows nothing, and a join does not change that', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#chan', [], { provisional: true });
    const buf = store.findByTarget(1, '#chan')!;
    expect(buf.membersKnown).toBe('none');
    store.addMember(1, '#chan', 'alice');
    expect(buf.members.map((m) => m.nick)).toEqual(['alice']);
    expect(buf.membersKnown).toBe('none');
  });

  it('a provisional list with anyone in it is partial; over a full one it changes nothing', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#chan', [me], { provisional: true });
    expect(store.findByTarget(1, '#chan')!.membersKnown).toBe('partial');
    store.setMembers(1, '#full', [alice, me]);
    store.setMembers(1, '#full', [], { provisional: true });
    const full = store.findByTarget(1, '#full')!;
    expect(full.membersKnown).toBe('full');
    expect(full.members.map((m) => m.nick)).toEqual(['alice', 'me']);
  });

  it('the hydration names frame is full, even when empty; a part clears to none', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#chan', [], { provisional: true });
    store.addMember(1, '#chan', 'alice');
    store.setMembers(1, '#chan', [me]);
    const buf = store.findByTarget(1, '#chan')!;
    expect(buf.membersKnown).toBe('full');
    expect(buf.members.map((m) => m.nick)).toEqual(['me']);
    store.setMembers(1, '#chan', [me], { provisional: true });
    expect(buf.membersKnown).toBe('full');
    store.clearMembers(1, '#chan');
    expect(buf.membersKnown).toBe('none');
    expect(buf.members).toEqual([]);
    store.setMembers(1, '#chan', []);
    expect(buf.membersKnown).toBe('full');
  });

  it('ensureMembers asks once per socket for a joined channel that is not full', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#chan', [], { provisional: true });
    store.setJoined(1, '#chan', true);
    vi.mocked(socketSend).mockReturnValue(true);
    expect(store.ensureMembers(1, '#chan')).toBe(true);
    expect(socketSend).toHaveBeenCalledWith({ type: 'names', networkId: 1, target: '#chan' });
    expect(store.ensureMembers(1, '#chan')).toBe(false);
    resetNamesAsked();
    expect(store.ensureMembers(1, '#chan')).toBe(true);
    // Not for a parted channel, a full list, or a DM.
    store.setJoined(1, '#chan', false);
    expect(store.ensureMembers(1, '#chan')).toBe(false);
    store.setJoined(1, '#chan', true);
    store.setMembers(1, '#chan', [me]);
    expect(store.ensureMembers(1, '#chan')).toBe(false);
    store.setMembers(1, 'alice', [], { provisional: true });
    expect(store.ensureMembers(1, 'alice')).toBe(false);
  });
});

describe('applyReadState', () => {
  // #319: mark-all-read fans out a read-state for every target with history,
  // closed buffers included; applying one must not reopen the buffer.
  it('does not create a buffer that is not open', () => {
    stopAnnouncing();
    const store = useBuffersStore();
    expect(store.isOpen(1, '#closed')).toBe(false);

    store.applyReadState(1, '#closed', { lastReadId: 10, unread: 5, highlights: 2 });

    expect(store.isOpen(1, '#closed')).toBe(false);
    expect(netBuffers(store)).toHaveLength(0);
  });

  it('updates the badge on an open buffer', () => {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#open', [], undefined, undefined, undefined);
    expect(store.isOpen(1, '#open')).toBe(true);

    store.applyReadState(1, '#open', { lastReadId: 42, unread: 3, highlights: 1 });

    const buf = store.findByTarget(1, '#open')!;
    expect(buf.unread).toBe(3);
    expect(buf.highlighted).toBe(1);
    expect(buf.lastReadId).toBe(42);
  });

  it('suppresses the unread badge for the active buffer', () => {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#here', [], undefined, undefined, undefined);
    h.activeKey = announced(1, '#here').key;

    store.applyReadState(1, '#here', { lastReadId: 42, unread: 9, highlights: 4 });

    const buf = store.findByTarget(1, '#here')!;
    expect(buf.unread).toBe(0);
    expect(buf.highlighted).toBe(0);
  });

  // Servers send inconsistently-cased names (#289): a read-state in another case
  // must not drop the badge or fork a lowercase entry.
  it('updates a buffer opened under a different target case', () => {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#Chan', [], undefined, undefined, undefined);
    expect(store.isOpen(1, '#Chan')).toBe(true);

    store.applyReadState(1, '#chan', { lastReadId: 7, unread: 4, highlights: 1 });

    const buf = store.findByTarget(1, '#Chan')!;
    expect(buf.unread).toBe(4);
    expect(buf.highlighted).toBe(1);
    expect(buf.lastReadId).toBe(7);
    expect(netBuffers(store)).toHaveLength(1);
  });

  // An active buffer's divider is pinned (dividerAfterId); a late read-state
  // with a lower lastReadId must not move it back (the Math.max branch).
  it('does not move lastReadId backwards while the divider is pinned', () => {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#pinned', [], undefined, undefined, undefined);
    const buf = store.findByTarget(1, '#pinned')!;
    buf.dividerAfterId = 100;
    buf.lastReadId = 50;

    store.applyReadState(1, '#pinned', { lastReadId: 30, unread: 0, highlights: 0 });
    expect(buf.lastReadId).toBe(50);

    store.applyReadState(1, '#pinned', { lastReadId: 70, unread: 0, highlights: 0 });
    expect(buf.lastReadId).toBe(70);
  });
});

// The divider follows the tail while the user reads, unless a boundary is on
// screen. A row past the boundary that the list hides (an ignored sender's
// line) is no boundary: as one, it put the divider over the user's own next line.
const chanLine = (id: number, nick = 'alice') => ({
  networkId: 1,
  target: '#chan',
  id,
  type: 'message',
  nick,
  text: 'x',
});
// A status line (a usage message, a /topic answer) has no id; one at the tail
// does not mean the buffer holds nothing (#1270).
describe('a status line at the tail', () => {
  const status = () => ({
    networkId: 1,
    target: '#chan',
    type: 'motd',
    text: 'Topic for #chan: x',
  });
  function heldWithStatusTail() {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#chan', [chanLine(10), chanLine(11)], undefined, undefined, undefined);
    store.pushMessage(status() as never);
    return store;
  }
  const ids = (store: ReturnType<typeof useBuffersStore>) =>
    store
      .byKey(useBuffersStore().findByTarget(1, '#chan')!.key)!
      .messages.map((m) => m.id ?? 'status');

  it('keeps what the buffer holds when a resume has nothing to add', () => {
    const store = heldWithStatusTail();
    store.replaceBacklog(1, '#chan', [], undefined, undefined, undefined);
    expect(ids(store)).toEqual([10, 11, 'status']);
  });

  it('appends only the rows a resume really missed', () => {
    const store = heldWithStatusTail();
    store.replaceBacklog(1, '#chan', [chanLine(11), chanLine(12)], undefined, undefined, undefined);
    expect(ids(store)).toEqual([10, 11, 'status', 12]);
  });

  it('still knows a live row it already has', () => {
    const store = heldWithStatusTail();
    expect(store.pushLive(chanLine(11) as never)).toBe('replay');
    expect(store.pushLive(chanLine(12) as never)).toBe('shown');
    expect(ids(store)).toEqual([10, 11, 'status', 12]);
  });
});

// #1611: a live line that beats the backlog reply is one stray line; the unread
// lines between it and the read pointer are still to come.
describe('a live line in the active buffer before its backlog', () => {
  const markReads = () =>
    vi
      .mocked(socketSend)
      .mock.calls.map(([p]) => p as { type: string; messageId?: number })
      .filter((p) => p.type === 'mark-read');

  function openShell() {
    const store = useBuffersStore();
    store.replaceBacklog(
      1,
      '#chan',
      [],
      undefined,
      { lastReadId: 10, unread: 40, highlights: 0 },
      true,
      { hasMoreOlder: true },
    );
    h.activeKey = announced(1, '#chan').key;
    const buf = store.findByTarget(1, '#chan')!;
    buf.dividerAfterId = 10;
    setUnreadDividerShown(chanKey(), null);
    vi.mocked(socketSend).mockClear();
    return { store, buf };
  }

  afterEach(() => setUnreadDividerShown(chanKey(), null));

  it('leaves the divider and the read pointer where they were', () => {
    const { store, buf } = openShell();
    expect(buf.unseeded).toBe(true);
    store.pushMessage(chanLine(60));
    expect(buf.dividerAfterId).toBe(10);
    expect(buf.lastReadId).toBe(10);
    expect(markReads()).toEqual([]);
  });

  it('does once the backlog is in', () => {
    const { store, buf } = openShell();
    store.pushMessage(chanLine(60));
    buf.unseeded = false;
    setUnreadDividerShown(chanKey(), true);
    store.pushMessage(chanLine(61));
    // A boundary on screen is kept; the line is read.
    expect(buf.dividerAfterId).toBe(10);
    expect(buf.lastReadId).toBe(61);
    expect(markReads()).toHaveLength(1);
  });

  it('a slice wiped on leaving a jump is a shell again until it refetches', () => {
    const { store, buf } = openShell();
    buf.unseeded = false;
    buf.messages = [chanLine(20)] as never;
    buf.detached = true;
    store.clearDetached(1, '#chan', { wipeMessages: true });
    expect(buf.unseeded).toBe(true);
    store.pushMessage(chanLine(60));
    expect(buf.dividerAfterId).toBe(10);
    expect(markReads()).toEqual([]);
  });
});

// Nobody at this client (useAttention): a hidden tab, or a visible one left
// untouched. The active buffer stops counting as being read (#1402).
describe('the active buffer with nobody at the client', () => {
  function sittingIn() {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#chan', [chanLine(10), chanLine(11)], undefined, undefined, undefined);
    h.activeKey = announced(1, '#chan').key;
    const buf = store.findByTarget(1, '#chan')!;
    buf.lastReadId = 11;
    buf.dividerAfterId = 11; // caught up: the divider is tracking the tail
    setUnreadDividerShown(chanKey(), false);
    setViewedBuffer(chanKey());
    vi.mocked(socketSend).mockClear();
    return { store, buf };
  }
  const markReads = () =>
    vi
      .mocked(socketSend)
      .mock.calls.map(([p]) => p as { type: string; messageId?: number })
      .filter((p) => p.type === 'mark-read')
      .map((p) => p.messageId);

  afterEach(() => {
    setAttendedForTests(null);
    setViewedBuffer(null);
  });

  it('marks a live line read while someone is here', () => {
    const { store, buf } = sittingIn();
    store.pushMessage(chanLine(12));
    expect(markReads()).toEqual([12]);
    expect(buf.dividerAfterId).toBe(12);
  });

  // #1721: one frame a line closed the socket (the server allows 120 at once).
  it('marks a burst read with its first line and its last, not one frame a line', () => {
    const { store, buf } = sittingIn();
    for (let id = 12; id <= 171; id++) store.pushMessage(chanLine(id));
    expect(markReads()).toEqual([12]);
    // The pointer here is current all along; only the frame waits.
    expect(buf.lastReadId).toBe(171);
    flushMarkRead();
    expect(markReads()).toEqual([12, 171]);
  });

  it('sends the pointer held back when the buffer is left', () => {
    const { store } = sittingIn();
    store.pushMessage(chanLine(12));
    store.pushMessage(chanLine(13));
    expect(markReads()).toEqual([12]);
    store.leaveActive();
    expect(markReads()).toEqual([12, 13]);
  });

  // The phone's buffer list (#1527): nobody is in a buffer there.
  it('stops marking lines read once the buffer is left for the list', () => {
    const { store, buf } = sittingIn();
    store.leaveActive();
    expect(h.activeKey).toBeNull();
    expect(buf.dividerAfterId).toBeNull();
    store.pushMessage(chanLine(12));
    expect(markReads()).toEqual([]);
    expect(buf.lastReadId).toBe(11);

    // Coming back is a new visit: the divider sits above what arrived.
    store.activate(1, '#chan');
    expect(buf.dividerAfterId).toBe(11);
    expect(markReads()).toEqual([12]);
  });

  it('keeps the badge of lines nobody read when the buffer is left for the list', () => {
    const { store, buf } = sittingIn();
    setAttendedForTests(false);
    store.pushMessage(chanLine(12));
    buf.unread = 1; // as the server's read-state says, with nobody here
    store.leaveActive();
    expect(buf.unread).toBe(1);
    expect(markReads()).toEqual([]);
  });

  it('does not mark a backlog read that lands after the buffer was left', () => {
    const { store, buf } = sittingIn();
    buf.pendingHistoryToken = 77;
    store.leaveActive();
    store.applyLatestReplace(1, '#chan', {
      token: 77,
      events: [chanLine(10), chanLine(11), chanLine(12)],
    });
    expect(markReads()).toEqual([]);
    expect(buf.lastReadId).toBe(11);
  });

  it('leaves a live line unread, under the divider', () => {
    const { store, buf } = sittingIn();
    setAttendedForTests(false);
    store.pauseReading();
    store.pushMessage(chanLine(12));
    store.pushMessage(chanLine(13));
    expect(markReads()).toEqual([]);
    expect(buf.lastReadId).toBe(11);
    expect(buf.dividerAfterId).toBe(11);
  });

  it('shows the active buffer its unread count', () => {
    const { store, buf } = sittingIn();
    setAttendedForTests(false);
    store.applyReadState(1, '#chan', { lastReadId: 11, unread: 2, highlights: 1 });
    expect(buf.unread).toBe(2);
    expect(buf.highlighted).toBe(1);
  });

  it('catches up when they come back, keeping the divider', () => {
    const { store, buf } = sittingIn();
    setAttendedForTests(false);
    store.pushMessage(chanLine(12));
    store.pushMessage(chanLine(13));
    store.applyReadState(1, '#chan', { lastReadId: 11, unread: 2, highlights: 1 });

    setAttendedForTests(true);
    store.resumeReading();

    expect(markReads()).toEqual([13]);
    expect(buf.lastReadId).toBe(13);
    expect(buf.unread).toBe(0);
    expect(buf.highlighted).toBe(0);
    expect(buf.dividerAfterId).toBe(11);
  });

  it('does not mark a detached slice read on coming back', () => {
    const { store, buf } = sittingIn();
    setAttendedForTests(false);
    store.pushMessage(chanLine(12));
    buf.detached = true;
    setAttendedForTests(true);
    store.resumeReading();
    expect(markReads()).toEqual([]);
  });

  it('does not mark a buffer read whose lines are not on screen', () => {
    // activeKey lingers on the Settings route; nothing is being read there.
    const { store, buf } = sittingIn();
    setAttendedForTests(false);
    store.pushMessage(chanLine(12));
    setViewedBuffer(null);
    setAttendedForTests(true);
    store.resumeReading();
    expect(markReads()).toEqual([]);
    expect(buf.lastReadId).toBe(11);
  });

  // A second absence in the same sitting gets its own divider, not the first's.
  it('moves the divider to the read pointer each time they leave', () => {
    const { store, buf } = sittingIn();
    setAttendedForTests(false);
    store.pauseReading();
    store.pushMessage(chanLine(12));
    setAttendedForTests(true);
    store.resumeReading();
    setUnreadDividerShown(chanKey(), true); // the list is drawing it, above 12
    store.pushMessage(chanLine(13));
    expect(buf.dividerAfterId).toBe(11);

    setAttendedForTests(false);
    store.pauseReading();
    expect(buf.dividerAfterId).toBe(13);
    expect(unreadDividerShown(chanKey())).toBe(null);
    // The one on screen is kept for the list to go on drawing (#1697).
    expect(buf.dividerHeldId).toBe(11);
    store.pushMessage(chanLine(14));
    expect(buf.dividerAfterId).toBe(13);
  });

  it('holds the divider that is on screen, not one the list stopped drawing', () => {
    const { store, buf } = sittingIn();
    setUnreadDividerShown(chanKey(), true);
    buf.dividerAfterId = 5;
    setAttendedForTests(false);
    store.pauseReading();
    expect(buf.dividerHeldId).toBe(5);
    expect(buf.dividerAfterId).toBe(11);

    // Back and away again with nothing new: the list draws the held one, not
    // the store's, and it stays the held one.
    setAttendedForTests(true);
    store.resumeReading();
    setUnreadDividerShown(chanKey(), false);
    setAttendedForTests(false);
    store.pauseReading();
    expect(buf.dividerHeldId).toBe(5);

    store.leaveActive();
    expect(buf.dividerAfterId).toBeNull();
    expect(buf.dividerHeldId).toBeNull();
  });

  it('does not mark a buffer read that is activated with nobody here', () => {
    const { store } = sittingIn();
    store.replaceBacklog(
      1,
      '#other',
      [chanLine(20), chanLine(21)],
      undefined,
      undefined,
      undefined,
    );
    vi.mocked(socketSend).mockClear();
    setAttendedForTests(false);
    store.activate(1, '#other');
    expect(markReads()).toEqual([]);
  });

  it('does nothing on coming back with no buffer open', () => {
    const { store } = sittingIn();
    h.activeKey = null;
    store.resumeReading();
    expect(markReads()).toEqual([]);
  });
});

describe('the unread divider on a live line', () => {
  function readingWithTail() {
    const store = useBuffersStore();
    store.replaceBacklog(
      1,
      '#chan',
      [chanLine(10), chanLine(11, 'troll')],
      undefined,
      undefined,
      undefined,
    );
    h.activeKey = announced(1, '#chan').key;
    const buf = store.findByTarget(1, '#chan')!;
    buf.lastReadId = 11;
    buf.dividerAfterId = 10; // entered before troll's line, which never counted
    return { store, buf };
  }
  const ownLine = () => ({ ...chanLine(12, 'me'), self: true });
  beforeEach(() => setUnreadDividerShown(chanKey(), null));

  it('follows the tail when the list draws no divider', () => {
    const { store, buf } = readingWithTail();
    setUnreadDividerShown(chanKey(), false);
    store.pushMessage(ownLine());
    expect(buf.dividerAfterId).toBe(12);
  });

  it('keeps a boundary the list is drawing', () => {
    const { store, buf } = readingWithTail();
    setUnreadDividerShown(chanKey(), true);
    store.pushMessage(ownLine());
    expect(buf.dividerAfterId).toBe(10);
  });

  // No list has said: unmounted, or not yet drawn this visit.
  it('keeps the boundary when no list has said', () => {
    const { store, buf } = readingWithTail();
    store.pushMessage(ownLine());
    expect(buf.dividerAfterId).toBe(10);
  });

  it('ignores the list until the backlog has loaded', () => {
    const { store, buf } = readingWithTail();
    buf.unseeded = true;
    setUnreadDividerShown(chanKey(), false);
    store.pushMessage(ownLine());
    expect(buf.dividerAfterId).toBe(10);
  });

  it('forgets what the list said about the last visit', () => {
    const { store, buf } = readingWithTail();
    setUnreadDividerShown(chanKey(), false);
    h.activeKey = null;
    buf.dividerAfterId = null;
    store.activate(1, '#chan');
    expect(unreadDividerShown(chanKey())).toBeNull();
  });
});

// IRC targets are case-insensitive: any casing resolves to the canonical
// (first-seen) buffer. "No fork" is asserted with the exact-key byKey(), since
// isOpen() folds case.
describe('case-insensitive buffer identity (#327)', () => {
  const dm = (target: string, id: number, nick = target) => ({
    networkId: 1,
    target,
    id,
    type: 'message',
    nick,
    body: 'x',
  });

  it('appends a live DM under a divergent nick-case to the existing buffer', () => {
    const store = useBuffersStore();
    store.pushMessage(dm('Bob', 1));
    expect(store.isOpen(1, 'Bob')).toBe(true);

    const fresh = store.pushMessage(dm('bob', 2));
    expect(fresh).toBe(true);

    expect(netBuffers(store)).toHaveLength(1);
    expect(store.findByTarget(1, 'Bob')!.messages).toHaveLength(2);
  });

  it('records a speaker under a divergent case without forking a buffer', () => {
    const store = useBuffersStore();
    store.pushMessage(dm('Bob', 1));

    // The socket handler calls recordSpeaker right after pushMessage; it also
    // goes through ensureBuffer.
    store.recordSpeaker(1, 'bob', 'bob', 1000);

    expect(netBuffers(store)).toHaveLength(1);
    expect(store.findByTarget(1, 'Bob')!.speakers['bob']).toBeTruthy();
  });

  it('keeps live read-sync on the active buffer when the inbound DM case diverges', () => {
    const store = useBuffersStore();
    store.pushMessage(dm('Bob', 1));
    h.activeKey = announced(1, 'Bob').key;

    store.pushMessage(dm('bob', 2));

    expect(store.findByTarget(1, 'Bob')!.lastReadId).toBe(2);
    expect(socketSend).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mark-read', networkId: 1, target: 'Bob', messageId: 2 }),
    );
  });

  it('activates the existing buffer under a divergent case and keeps activeKey canonical', () => {
    const store = useBuffersStore();
    store.replaceBacklog(1, 'Bob', [dm('Bob', 5)], undefined, undefined, undefined);
    expect(store.isOpen(1, 'Bob')).toBe(true);

    store.activate(1, 'bob');

    // A non-canonical activeKey makes useActiveBuffer's byKey(activeKey) return
    // null and blanks the chat view.
    expect(h.activeKey).toBe(useBuffersStore().findByTarget(1, 'Bob')!.key);
    expect(store.byKey(h.activeKey!)).toBeTruthy();
    expect(netBuffers(store)).toHaveLength(1);
  });

  it('isOpen resolves a buffer open under a divergent case (toast/jump focus guard)', () => {
    const store = useBuffersStore();
    store.pushMessage(dm('Bob', 1));

    // ToastContainer/useJumpToMessage gate activate() on isOpen() with the raw
    // server-cased target; a buffer reported closed would not focus its own
    // notification.
    expect(store.isOpen(1, 'bob')).toBe(true);
    expect(store.isOpen(1, 'BOB')).toBe(true);
  });

  it('drop removes the buffer when the close target case diverges', () => {
    const store = useBuffersStore();
    store.pushMessage(dm('Bob', 1));
    expect(netBuffers(store)).toHaveLength(1);

    // The server does not canonicalize DM casing, so buffer-closed can carry a
    // different case; an exact-key delete would leave a sidebar ghost.
    store.drop(1, 'bob');

    expect(netBuffers(store)).toHaveLength(0);
    expect(store.isOpen(1, 'Bob')).toBe(false);
  });

  it('setJoined resolves a divergently-cased channel target', () => {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#Chan', [], undefined, undefined, true);
    const buf = store.findByTarget(1, '#Chan')!;
    expect(buf.joined).toBe(true);

    store.setJoined(1, '#chan', false);

    expect(buf.joined).toBe(false);
    expect(netBuffers(store)).toHaveLength(1);
  });
});

// The nicklist pane keys off kind, and activate() fires a `probe-presence`
// (WHOIS) for DMs.
describe('non-# channels are kinded as channels (#724)', () => {
  const line = (target: string, id: number) => ({
    networkId: 1,
    target,
    id,
    type: 'message',
    nick: 'bob',
    body: 'x',
  });

  it('kinds &, + and ! targets as channels', () => {
    const store = useBuffersStore();
    store.pushMessage(line('&local', 1));
    store.pushMessage(line('+nomodes', 2));
    store.pushMessage(line('!ABCDEsafe', 3));
    store.pushMessage(line('bob', 4));

    expect(store.findByTarget(1, '&local')!.kind).toBe('channel');
    expect(store.findByTarget(1, '+nomodes')!.kind).toBe('channel');
    expect(store.findByTarget(1, '!ABCDEsafe')!.kind).toBe('channel');
    expect(store.findByTarget(1, 'bob')!.kind).toBe('dm');
  });

  it('does not WHOIS-probe a &channel as if its name were a nick', () => {
    const store = useBuffersStore();
    store.pushMessage(line('&local', 1));
    vi.mocked(socketSend).mockClear();

    store.activate(1, '&local');

    const probes = vi
      .mocked(socketSend)
      .mock.calls.filter(([p]) => (p as { type?: string })?.type === 'probe-presence');
    expect(probes).toEqual([]);
  });

  it('still probes a real DM', () => {
    // Positive control: without it, "no probe" could mean activate() did nothing.
    const store = useBuffersStore();
    store.pushMessage(line('bob', 1));
    vi.mocked(socketSend).mockClear();

    store.activate(1, 'bob');

    const probes = vi
      .mocked(socketSend)
      .mock.calls.filter(([p]) => (p as { type?: string })?.type === 'probe-presence');
    expect(probes).toHaveLength(1);
  });
});

// Feeds the PWA app-icon badge (#451).
describe('totalHighlights', () => {
  it('is zero with only the seeded system buffer', () => {
    const store = useBuffersStore();
    expect(store.totalHighlights).toBe(0);
  });

  it('sums highlighted across open buffers', () => {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#a', [], undefined, undefined, undefined);
    store.replaceBacklog(1, '#b', [], undefined, undefined, undefined);
    store.applyReadState(1, '#a', { lastReadId: 0, unread: 5, highlights: 2 });
    store.applyReadState(1, '#b', { lastReadId: 0, unread: 9, highlights: 3 });

    expect(store.totalHighlights).toBe(5);
  });

  it('excludes the active buffer, whose highlighted is forced to 0', () => {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#a', [], undefined, undefined, undefined);
    store.replaceBacklog(1, '#b', [], undefined, undefined, undefined);
    h.activeKey = announced(1, '#a').key;
    store.applyReadState(1, '#a', { lastReadId: 0, unread: 5, highlights: 2 });
    store.applyReadState(1, '#b', { lastReadId: 0, unread: 9, highlights: 3 });

    expect(store.findByTarget(1, '#a')!.highlighted).toBe(0);
    expect(store.totalHighlights).toBe(3);
  });
});

// Offline buffers arrive as shells (events:[], hasMoreOlder:true) hydrated on
// open. The `length >= 50` heuristic would report a zero-message shell as
// hasMoreOlder:false, and it would never lazy-load.
describe('replaceBacklog empty-seed honors server hasMoreOlder', () => {
  const ev = (id: number) => ({
    networkId: 1,
    target: '#full',
    id,
    type: 'message',
    nick: 'bob',
    body: 'x',
  });

  it('keeps a zero-message shell fetchable when the server sets hasMoreOlder', () => {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#shell', [], undefined, undefined, false, { hasMoreOlder: true });
    const buf = store.findByTarget(1, '#shell')!;
    expect(buf.messages).toHaveLength(0);
    expect(buf.hasMoreOlder).toBe(true);
  });

  it('falls back to the length heuristic when the server omits the flag', () => {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#empty', [], undefined, undefined, undefined);
    expect(store.findByTarget(1, '#empty')!.hasMoreOlder).toBe(false);
  });

  it('honors an explicit hasMoreOlder:false even when the slice is long', () => {
    const store = useBuffersStore();
    const slice = Array.from({ length: 60 }, (_, i) => ev(i + 1));
    // The `length >= 50` heuristic would report true and offer a page-up that
    // returns nothing.
    store.replaceBacklog(1, '#full', slice, undefined, undefined, true, { hasMoreOlder: false });
    const buf = store.findByTarget(1, '#full')!;
    expect(buf.messages.length).toBeGreaterThan(0);
    expect(buf.hasMoreOlder).toBe(false);
  });
});

// A fresh-connect shell can receive a live line before it is opened, so
// `unseeded`, not messages.length, decides hydration.
describe('shell unseeded lifecycle', () => {
  const shellFrame = (store: ReturnType<typeof useBuffersStore>, target: string) =>
    store.replaceBacklog(
      1,
      target,
      [],
      undefined,
      { lastReadId: 1000, unread: 5, highlights: 0 },
      true,
      { hasMoreOlder: true },
    );
  const live = (target: string, id: number) => ({
    networkId: 1,
    target,
    id,
    type: 'message',
    nick: 'bob',
    body: 'x',
  });

  it('marks an empty shell frame unseeded but a real-content frame seeded', () => {
    const store = useBuffersStore();
    shellFrame(store, '#a');
    expect(store.findByTarget(1, '#a')!.unseeded).toBe(true);
    store.replaceBacklog(1, '#b', [live('#b', 5)], undefined, undefined, true, {
      hasMoreOlder: true,
    });
    expect(store.findByTarget(1, '#b')!.unseeded).toBe(false);
  });

  it('stays unseeded when a live line arrives on the shell before open', () => {
    const store = useBuffersStore();
    shellFrame(store, '#a');
    store.pushMessage(live('#a', 5002));
    const buf = store.findByTarget(1, '#a')!;
    expect(buf.messages.length).toBe(1);
    expect(buf.unseeded).toBe(true);
  });

  it('on open, refetches the real backlog and does NOT mark-read the stray line', () => {
    const store = useBuffersStore();
    shellFrame(store, '#a');
    store.pushMessage(live('#a', 5002));
    vi.mocked(socketSend).mockClear();

    store.activate(1, '#a');

    const sends = vi.mocked(socketSend).mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(sends).toContainEqual(
      expect.objectContaining({ type: 'history', mode: 'latest', networkId: 1, target: '#a' }),
    );
    // Without the unseeded guard, activate() would mark-read up to 5002,
    // clearing unread for the unshown gap (1001..5001).
    expect(sends.some((s) => s.type === 'mark-read')).toBe(false);
  });

  it('clears unseeded once applyLatestReplace hydrates it', () => {
    const store = useBuffersStore();
    shellFrame(store, '#a');
    store.activate(1, '#a');
    const token = store.findByTarget(1, '#a')!.pendingHistoryToken;
    store.applyLatestReplace(1, '#a', {
      token,
      events: [live('#a', 4998), live('#a', 4999), live('#a', 5000)],
      hasMoreOlder: true,
    });
    expect(store.findByTarget(1, '#a')!.unseeded).toBe(false);
  });

  it('seeds speakers from the history reply so autocomplete works on open, not just after live messages', () => {
    const store = useBuffersStore();
    shellFrame(store, '#a');
    store.activate(1, '#a');
    const token = store.findByTarget(1, '#a')!.pendingHistoryToken;
    // The connect snapshot ships no speakers; this reply is where they load.
    store.applyLatestReplace(1, '#a', {
      token,
      events: [live('#a', 5000)],
      hasMoreOlder: true,
      speakers: [
        { nick: 'Alice', lastTime: 1000 },
        { nick: 'Bob', lastTime: 2000 },
      ],
    });
    expect(Object.keys(store.findByTarget(1, '#a')!.speakers).sort()).toEqual(['alice', 'bob']);
  });
});

describe('joinOrActivate channel key', () => {
  it('includes the key in the JOIN payload for a brand-new channel', () => {
    const store = useBuffersStore();
    store.joinOrActivate(1, '#secret', 'sekret');
    expect(socketSend).toHaveBeenCalledWith({
      type: 'join',
      networkId: 1,
      channel: '#secret',
      key: 'sekret',
    });
  });

  it('re-sends JOIN with the key when the buffer exists but we are not in it', () => {
    const store = useBuffersStore();
    store.replaceBacklog(1, '#secret', [], undefined, undefined, undefined);
    store.findByTarget(1, '#secret')!.joined = false;
    vi.mocked(socketSend).mockClear();

    store.joinOrActivate(1, '#secret', 'sekret');

    expect(socketSend).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'join', channel: '#secret', key: 'sekret' }),
    );
  });

  it('omits the key when none is given (plain /join)', () => {
    const store = useBuffersStore();
    store.joinOrActivate(1, '#open');
    expect(socketSend).toHaveBeenCalledWith({
      type: 'join',
      networkId: 1,
      channel: '#open',
      key: undefined,
    });
  });
});

describe('member attribute patching (#591, #508)', () => {
  const member = (nick: string, extra: Record<string, unknown> = {}) => ({
    nick,
    modes: [],
    away: false,
    ...extra,
  });

  it('patches a member in place, leaving unmentioned fields alone', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#chan', [member('bob', { user: 'ident', host: 'old.host' })]);

    store.updateMember(1, '#chan', 'bob', { host: 'user/bob' });

    const m = store.findByTarget(1, '#chan')!.members[0];
    expect(m.host).toBe('user/bob');
    expect(m.user).toBe('ident');
  });

  it('matches the nick case-insensitively', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#chan', [member('Bob', { host: 'old.host' })]);

    // CHGHOST/ACCOUNT carry the nick in the server's case, which need not match
    // the case NAMES gave.
    store.updateMember(1, '#chan', 'bob', { host: 'user/bob' });

    expect(store.findByTarget(1, '#chan')!.members[0].host).toBe('user/bob');
    expect(store.findByTarget(1, '#chan')!.members[0].nick).toBe('Bob');
  });

  it('never lets a patch overwrite the nick', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#chan', [member('bob')]);

    store.updateMember(1, '#chan', 'bob', { nick: 'evil', host: 'user/bob' });

    expect(store.findByTarget(1, '#chan')!.members[0].nick).toBe('bob');
  });

  it('does not materialize a buffer for an unopened target', () => {
    stopAnnouncing();
    const store = useBuffersStore();
    const before = netBuffers(store).length;

    store.updateMember(1, '#never-opened', 'bob', { host: 'user/bob' });

    expect(netBuffers(store)).toHaveLength(before);
    expect(store.isOpen(1, '#never-opened')).toBe(false);
  });

  it('finds an account from any shared channel on the network', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#one', [member('bob')]); // joined before the user: no account data
    store.setMembers(1, '#two', [member('bob', { account: 'bobaccount' })]);

    expect(store.accountFor(1, 'bob')).toBe('bobaccount');
  });

  it('tolerates a string network id', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#one', [member('bob', { account: 'bobaccount' })]);

    // Buffers store networkId as a number; `'1' !== 1` would silently match
    // nothing.
    expect(store.accountFor('1', 'bob')).toBe('bobaccount');
  });

  it('distinguishes logged-out from never-learned', () => {
    const store = useBuffersStore();
    store.setMembers(1, '#one', [member('bob', { account: null })]);
    store.setMembers(1, '#two', [member('carol')]);

    expect(store.accountFor(1, 'bob')).toBeNull(); // logged out
    expect(store.accountFor(1, 'carol')).toBeUndefined(); // never learned
  });
});

describe('hydration lifecycle (blank-buffer fix)', () => {
  const shellFrame = (store: ReturnType<typeof useBuffersStore>, target: string) =>
    store.replaceBacklog(
      1,
      target,
      [],
      undefined,
      { lastReadId: 1000, unread: 5, highlights: 0 },
      true,
      { hasMoreOlder: true },
    );

  describe('bufferNeedsHydration', () => {
    it('is true for a fresh-connect shell and false once hydrated', () => {
      const store = useBuffersStore();
      shellFrame(store, '#a');
      const buf = store.findByTarget(1, '#a')!;
      expect(bufferNeedsHydration(buf)).toBe(true);

      vi.mocked(socketSend).mockReturnValue(true);
      store.reattachToLive(1, '#a');
      // A fetch is in flight, so the buffer is not in need.
      expect(bufferNeedsHydration(buf)).toBe(false);
      store.applyLatestReplace(1, '#a', {
        token: buf.pendingHistoryToken,
        events: [{ networkId: 1, target: '#a', id: 5000, type: 'message', nick: 'bob', body: 'x' }],
        hasMoreOlder: true,
      });
      expect(bufferNeedsHydration(buf)).toBe(false);
    });

    it('is false for a genuinely-empty buffer (empty latest reply cleared hasMoreOlder)', () => {
      const store = useBuffersStore();
      store.ensure(1, 'newnick', 9001); // brand-new DM, no history server-side
      const buf = store.findByTarget(1, 'newnick')!;
      expect(bufferNeedsHydration(buf)).toBe(true); // empty + default hasMoreOlder

      vi.mocked(socketSend).mockReturnValue(true);
      store.reattachToLive(1, 'newnick');
      store.applyLatestReplace(1, 'newnick', {
        token: buf.pendingHistoryToken,
        events: [],
        hasMoreOlder: false,
      });
      expect(bufferNeedsHydration(buf)).toBe(false);
    });

    it('treats an all-filtered latest reply as terminal (no refetch loop)', () => {
      const store = useBuffersStore();
      shellFrame(store, '#a');
      const buf = store.findByTarget(1, '#a')!;
      vi.mocked(socketSend).mockReturnValue(true);
      store.reattachToLive(1, '#a');

      // The server ships legacy away/back rows with hasMoreOlder=true and the
      // client filters them all out. Unclamped, empty messages + hasMoreOlder
      // has the reconciler refetch every throttle window.
      store.applyLatestReplace(1, '#a', {
        token: buf.pendingHistoryToken,
        events: [
          { networkId: 1, target: '#a', id: 4001, type: 'away', nick: 'bob' },
          { networkId: 1, target: '#a', id: 4002, type: 'back', nick: 'bob' },
        ],
        hasMoreOlder: true,
      });

      expect(buf.messages.length).toBe(0);
      expect(buf.hasMoreOlder).toBe(false);
      expect(bufferNeedsHydration(buf)).toBe(false);
    });

    it('is true when the slice was wiped on switch-away-from-detached (pendingRefetch)', () => {
      const store = useBuffersStore();
      shellFrame(store, '#a');
      const buf = store.findByTarget(1, '#a')!;
      buf.detached = true;
      store.clearDetached(1, '#a', { wipeMessages: true });
      expect(buf.pendingRefetch).toBe(true);
      expect(bufferNeedsHydration(buf)).toBe(true);
    });

    it('excludes the system buffer and detached buffers', () => {
      const store = useBuffersStore();
      expect(bufferNeedsHydration(store.byKey(':system:')!)).toBe(false);
      shellFrame(store, '#a');
      const buf = store.findByTarget(1, '#a')!;
      buf.detached = true;
      expect(bufferNeedsHydration(buf)).toBe(false);
    });
  });

  describe('ensureHydrated', () => {
    it('fires a latest fetch for an unhydrated shell', () => {
      const store = useBuffersStore();
      shellFrame(store, '#a');
      vi.mocked(socketSend).mockClear().mockReturnValue(true);

      store.ensureHydrated(1, '#a');

      expect(socketSend).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'history', mode: 'latest', networkId: 1, target: '#a' }),
      );
    });

    it('preserves pendingRefetch when the send fails, consumes it when the send succeeds', () => {
      const store = useBuffersStore();
      shellFrame(store, '#a');
      const buf = store.findByTarget(1, '#a')!;
      buf.detached = true;
      store.clearDetached(1, '#a', { wipeMessages: true });
      expect(buf.pendingRefetch).toBe(true);

      // Socket closed: socketSend returns false. The flag survives so the
      // reconciler's reconnect attempt still refetches.
      vi.mocked(socketSend).mockReturnValue(false);
      store.ensureHydrated(1, '#a');
      expect(buf.pendingRefetch).toBe(true);
      expect(buf.loadingHistory).toBe(false); // rolled back, not wedged

      vi.mocked(socketSend).mockReturnValue(true);
      store.ensureHydrated(1, '#a');
      expect(buf.pendingRefetch).toBe(false);
      expect(buf.loadingHistory).toBe(true);
    });

    it('no-ops while a fetch is already in flight', () => {
      const store = useBuffersStore();
      shellFrame(store, '#a');
      vi.mocked(socketSend).mockReturnValue(true);
      store.ensureHydrated(1, '#a');
      vi.mocked(socketSend).mockClear();

      store.ensureHydrated(1, '#a');

      expect(socketSend).not.toHaveBeenCalled();
    });
  });

  describe('failInFlightHistory', () => {
    it('clears loadingHistory and pendingHistoryToken on every buffer', () => {
      const store = useBuffersStore();
      shellFrame(store, '#a');
      shellFrame(store, '#b');
      vi.mocked(socketSend).mockReturnValue(true);
      store.reattachToLive(1, '#a');
      store.reattachToLive(1, '#b');
      expect(store.findByTarget(1, '#a')!.loadingHistory).toBe(true);
      expect(store.findByTarget(1, '#b')!.loadingHistory).toBe(true);

      store.failInFlightHistory();

      for (const name of ['#a', '#b']) {
        expect(store.findByTarget(1, name)!.loadingHistory).toBe(false);
        expect(store.findByTarget(1, name)!.pendingHistoryToken).toBe(null);
      }
    });

    it('unwedges a buffer whose reply was lost, so the next hydration attempt can fetch', () => {
      const store = useBuffersStore();
      shellFrame(store, '#a');
      vi.mocked(socketSend).mockReturnValue(true);
      store.reattachToLive(1, '#a');
      const buf = store.findByTarget(1, '#a')!;

      store.failInFlightHistory();
      expect(bufferNeedsHydration(buf)).toBe(true);

      vi.mocked(socketSend).mockClear().mockReturnValue(true);
      store.ensureHydrated(1, '#a');
      expect(socketSend).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'history', mode: 'latest', target: '#a' }),
      );
    });
  });
});

// WS_PROTOCOL_FIXES #10: pages are sized in rendered rows, and the ring must
// not swallow the extra rows that brings.
describe('renderable-counted history paging', () => {
  const settingsLoaded = (consolidate: boolean) => {
    const settings = useSettingsStore();
    settings.loaded = true;
    settings.values['chat.consolidate_joins'] = consolidate;
  };

  it('asks for renderable-counted pages while consolidation is on', () => {
    const store = useBuffersStore();
    settingsLoaded(true);
    vi.mocked(socketSend).mockReturnValue(true);

    store.reattachToLive(1, '#a');

    expect(socketSend).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'history', mode: 'latest', countBy: 'renderable' }),
    );
  });

  it('falls back to event counting when the user turned consolidation off', () => {
    // With consolidation off every event renders as its own line; 'renderable'
    // would pull the server's whole scan window into the page.
    const store = useBuffersStore();
    settingsLoaded(false);
    vi.mocked(socketSend).mockReturnValue(true);

    store.reattachToLive(1, '#a');

    expect(socketSend).toHaveBeenCalledWith(expect.objectContaining({ countBy: 'event' }));
  });

  it('holds off on renderable pages until the settings bootstrap lands', () => {
    // The registry default is `true`, but the user may have turned consolidation
    // off. A wrong 'renderable' renders a scan window line by line; a wrong 'event'
    // only missizes the first page.
    const store = useBuffersStore();
    expect(useSettingsStore().loaded).toBe(false);
    vi.mocked(socketSend).mockReturnValue(true);

    store.reattachToLive(1, '#a');

    expect(socketSend).toHaveBeenCalledWith(expect.objectContaining({ countBy: 'event' }));
  });

  it('re-arms the upward pager when a latest slice overflows the ring', () => {
    // The server computes hasMoreOlder against the whole slice it sent, which can
    // exceed the 500-row ring; honoring `false` after trimming would strand the pager.
    const store = useBuffersStore();
    vi.mocked(socketSend).mockReturnValue(true);
    store.reattachToLive(1, '#a');
    const token = store.findByTarget(1, '#a')!.pendingHistoryToken;

    const events = Array.from({ length: 600 }, (_, i) => ({
      networkId: 1,
      target: '#a',
      id: i + 1,
      type: 'message',
      nick: 'bob',
      body: 'x',
    }));
    store.applyLatestReplace(1, '#a', { token, events, hasMoreOlder: false });

    const buf = store.findByTarget(1, '#a')!;
    expect(buf.messages).toHaveLength(500);
    expect(buf.messages[0].id).toBe(101);
    expect(buf.hasMoreOlder).toBe(true);
  });

  it('re-arms the upward pager when rows are let go off the old edge', () => {
    const store = useBuffersStore();
    vi.mocked(socketSend).mockReturnValue(true);
    store.reattachToLive(1, '#a');
    const token = store.findByTarget(1, '#a')!.pendingHistoryToken;
    const row = (id: number) => ({
      networkId: 1,
      target: '#a',
      id,
      type: 'message',
      nick: 'bob',
      body: 'x',
    });
    store.applyLatestReplace(1, '#a', {
      token,
      events: Array.from({ length: 500 }, (_, i) => row(i + 1)),
      hasMoreOlder: false,
    });
    const buf = store.findByTarget(1, '#a')!;
    expect(buf.hasMoreOlder).toBe(false);

    store.detachForJump(1, '#a');
    store.appendHistory(1, '#a', [row(501), row(502)], false, undefined);
    expect(buf.hasMoreOlder).toBe(false);

    store.releaseOldest(1, '#a', 400);
    expect(buf.messages).toHaveLength(500);
    expect(buf.messages[0].id).toBe(3);
    expect(buf.oldestId).toBe(3);
    expect(buf.hasMoreOlder).toBe(true);
  });
});

describe('oversized history pages vs the in-memory ring', () => {
  const row = (id: number) => ({
    networkId: 1,
    target: '#a',
    id,
    type: 'message',
    nick: 'bob',
    body: 'x',
  });

  const seed = (store: ReturnType<typeof useBuffersStore>, count: number) => {
    vi.mocked(socketSend).mockReturnValue(true);
    store.reattachToLive(1, '#a');
    store.applyLatestReplace(1, '#a', {
      token: store.findByTarget(1, '#a')!.pendingHistoryToken,
      events: Array.from({ length: count }, (_, i) => row(i + 1)),
      hasMoreOlder: true,
    });
    return store.findByTarget(1, '#a')!;
  };

  it('takes a newer page whole, and drops only rows the list can spare', () => {
    // A renderable-counted `after` page can be thousands of rows; where they fold,
    // a count-based trim would evict the rows on screen.
    const store = useBuffersStore();
    const buf = seed(store, 500);
    store.detachForJump(1, '#a');
    store.appendHistory(
      1,
      '#a',
      Array.from({ length: 2000 }, (_, i) => row(501 + i)),
      false,
      undefined,
    );
    expect(buf.messages).toHaveLength(2500);
    expect(buf.newestId).toBe(2500);
    expect(buf.hasMoreNewer).toBe(false);

    store.releaseOldest(1, '#a', 300);
    expect(buf.messages[0].id).toBe(300);
    expect(buf.messages).toHaveLength(2201);

    // Never below the ring, and not for a row that is not held.
    store.releaseOldest(1, '#a', 2400);
    expect(buf.messages).toHaveLength(500);
    store.releaseOldest(1, '#a', 9999);
    expect(buf.messages).toHaveLength(500);
  });

  it('leaves the old edge at the live tail to the ring', () => {
    const store = useBuffersStore();
    const buf = seed(store, 500);
    store.prependHistory(1, '#a', [row(0.5)] as never, true, undefined);
    store.releaseOldest(1, '#a', 400);
    expect(buf.messages).toHaveLength(501);
  });

  it('takes the adjacent end of an oversized prepend page and stays contiguous', () => {
    const store = useBuffersStore();
    // seed() emits ids from 1; this needs 1000..1099.
    vi.mocked(socketSend).mockReturnValue(true);
    store.reattachToLive(1, '#a');
    store.applyLatestReplace(1, '#a', {
      token: store.findByTarget(1, '#a')!.pendingHistoryToken,
      events: Array.from({ length: 100 }, (_, i) => row(1000 + i)),
      hasMoreOlder: true,
    });
    const buf = store.findByTarget(1, '#a')!;

    store.prependHistory(
      1,
      '#a',
      Array.from({ length: 900 }, (_, i) => row(100 + i)),
      false,
      undefined,
    );

    // The newest 250 of the page are taken, keeping one gapless run. Taking the
    // oldest 250 would leave a silent 650-row hole.
    const ids = buf.messages.map((m) => m.id);
    expect(ids[0]).toBe(750);
    expect(ids.at(-1)).toBe(1099);
    expect(ids).toEqual(Array.from({ length: 350 }, (_, i) => 750 + i));
    expect(buf.oldestId).toBe(750);
    // The page was not taken whole, so the pager stays armed although the server
    // said nothing was older.
    expect(buf.hasMoreOlder).toBe(true);
  });

  it('re-anchors the paging cursor when a live line evicts the rows it pointed at', () => {
    // prependHistory does not trim, so paging up grows the buffer past the ring and
    // the next live line re-imposes it. An oldestId left on an evicted row would
    // make the next upward page non-contiguous.
    const store = useBuffersStore();
    const buf = seed(store, 500);
    store.prependHistory(
      1,
      '#a',
      Array.from({ length: 200 }, (_, i) => row(i - 199)),
      true,
      undefined,
    );
    expect(buf.messages).toHaveLength(700);
    const staleOldest = buf.oldestId;

    store.pushMessage(row(501));

    expect(buf.messages).toHaveLength(500);
    expect(buf.oldestId).not.toBe(staleOldest);
    expect(buf.oldestId).toBe(buf.messages[0].id);
    expect(buf.hasMoreOlder).toBe(true);
  });

  describe('a reader scrolled back past the ring (#1711)', () => {
    let drop: (() => void) | null = null;
    afterEach(() => {
      drop?.();
      drop = null;
    });
    const older = (n: number) => Array.from({ length: n }, (_, i) => row(i - n + 1));

    it('lets the newest rows go, and holds live lines back', () => {
      const store = useBuffersStore();
      const buf = seed(store, 500);
      store.prependHistory(1, '#a', older(200), true, undefined);
      store.releaseNewest(1, '#a', 20);

      expect(buf.messages).toHaveLength(500);
      expect(buf.messages[0].id).toBe(-199);
      expect(buf.newestId).toBe(300);
      expect(buf.hasMoreNewer).toBe(true);
      expect(buf.detached).toBe(true);

      expect(store.pushLive(row(501))).toBe('detached');
      expect(buf.messages).toHaveLength(500);
      expect(buf.liveDuringDetach).toBe(1);
      // What was let go is not news when it is heard of again.
      expect(store.pushLive(row(450))).toBe('replay');
    });

    it('keeps every row the list asks for', () => {
      const store = useBuffersStore();
      const buf = seed(store, 500);
      store.prependHistory(1, '#a', older(200), true, undefined);
      store.releaseNewest(1, '#a', 350); // a folded run can reach that far
      expect(buf.newestId).toBe(350);
    });

    it('leaves a buffer within the ring alone', () => {
      const store = useBuffersStore();
      const buf = seed(store, 300);
      store.prependHistory(1, '#a', older(200), true, undefined);
      store.releaseNewest(1, '#a', 1);
      expect(buf.messages).toHaveLength(500);
      expect(buf.detached).toBe(false);
    });

    it('does not evict the rows being read for a live line', () => {
      const store = useBuffersStore();
      const buf = seed(store, 500);
      drop = setReaderPlace(() => 'away');
      expect(store.pushLive(row(501))).toBe('detached');
      expect(buf.messages[0].id).toBe(1);
      expect(buf.newestId).toBe(500);
      expect(buf.hasMoreNewer).toBe(true);
    });

    it('does not evict the row an older page was asked for from', () => {
      const store = useBuffersStore();
      const buf = seed(store, 500);
      store.setLoadingHistory(1, '#a', true);
      expect(store.pushLive(row(501))).toBe('shown');
      expect(buf.messages[0].id).toBe(1);
      store.setLoadingHistory(1, '#a', false);
      store.pushLive(row(502));
      expect(buf.messages).toHaveLength(500);
    });

    it('keeps the /clear filter, until a jump', () => {
      const store = useBuffersStore();
      const buf = seed(store, 500);
      store.prependHistory(1, '#a', older(200), true, undefined);
      store.releaseNewest(1, '#a', 20);
      expect(ignoresClear(buf)).toBe(false);
      store.detachForJump(1, '#a');
      expect(ignoresClear(buf)).toBe(true);
    });

    it('grows instead when the newest rows are close below the reader too', () => {
      const store = useBuffersStore();
      const buf = seed(store, 500);
      drop = setReaderPlace(() => 'hold');
      expect(store.pushLive(row(501))).toBe('shown');
      expect(buf.messages).toHaveLength(501);
      expect(buf.detached).toBe(false);
    });

    it('drops rows for a live line only up to the one that has to stay', () => {
      const store = useBuffersStore();
      const buf = seed(store, 500);
      drop = setReaderPlace(() => 3);
      for (let id = 501; id <= 510; id++) expect(store.pushLive(row(id))).toBe('shown');
      expect(buf.messages[0].id).toBe(3);
      expect(buf.oldestId).toBe(3);
      expect(buf.messages).toHaveLength(508);
      expect(buf.hasMoreOlder).toBe(true);
      // Back to the ring once there is room above.
      drop = setReaderPlace(() => 400);
      store.pushLive(row(511));
      expect(buf.messages).toHaveLength(500);
    });

    it('asks the list about the rows a reconnect brings, too', () => {
      const store = useBuffersStore();
      const buf = seed(store, 500);
      drop = setReaderPlace(() => 'hold');
      for (let id = 501; id <= 1200; id++) store.pushLive(row(id));
      buf.hasMoreOlder = false;
      const gap = (id: number) =>
        store.replaceBacklog(1, '#a', [row(id)] as never, undefined, undefined, undefined);
      gap(1201);
      expect(buf.messages).toHaveLength(1201);
      expect(buf.hasMoreOlder).toBe(false);
      drop = setReaderPlace(() => 'fine');
      gap(1202);
      expect(buf.messages).toHaveLength(500);
      expect(buf.hasMoreOlder).toBe(true);
    });

    it("pages from the oldest row with an id, not past a command's output", () => {
      const store = useBuffersStore();
      const buf = seed(store, 500);
      drop = setReaderPlace(() => 'hold');
      store.pushLive({ ...row(0), id: undefined } as never);
      for (let id = 501; id <= 998; id++) store.pushLive(row(id));
      drop = setReaderPlace(() => 'fine');
      store.pushLive(row(999));
      expect(buf.messages[0].id).toBeUndefined();
      expect(buf.oldestId).toBe(501);
    });

    const pagedAway = (store: ReturnType<typeof useBuffersStore>) => {
      const buf = seed(store, 500);
      store.prependHistory(1, '#a', older(200), true, undefined);
      store.releaseNewest(1, '#a', 20);
      expect(buf.pagedAway).toBe(true);
      vi.mocked(socketSend).mockClear();
      return buf;
    };
    const latestAsked = () =>
      vi.mocked(socketSend).mock.calls.filter(([p]) => (p as { mode?: string }).mode === 'latest')
        .length;

    it('goes to the present on any /clear or unclear, the first or not', () => {
      const store = useBuffersStore();
      const buf = pagedAway(store);
      buf.clearedBeforeId = 5;
      store.applyClearedState(1, '#a', { clearedBeforeId: 500, clearedAt: 'x' });
      expect(latestAsked()).toBe(1);
      buf.loadingHistory = false;
      // The same marker again, as every reconnect brings it, is no change.
      store.applyReadState(1, '#a', { clearedBeforeId: 500, clearedAt: 'x' });
      expect(latestAsked()).toBe(1);
      // One made elsewhere while this client was away.
      store.applyReadState(1, '#a', { clearedBeforeId: 600, clearedAt: 'y' });
      expect(latestAsked()).toBe(2);
      buf.loadingHistory = false;
      store.applyClearedState(1, '#a', { clearedBeforeId: 0, clearedAt: null });
      expect(latestAsked()).toBe(3);
    });

    it('returns once the page in flight is in, when asked during it', () => {
      const store = useBuffersStore();
      const buf = pagedAway(store);
      store.setLoadingHistory(1, '#a', true);
      store.returnToPresent(1, '#a');
      expect(latestAsked()).toBe(0);
      store.prependHistory(1, '#a', [row(-200)], true, undefined);
      expect(latestAsked()).toBe(1);
      expect(buf.loadingHistory).toBe(true);
    });

    it('owes a return the socket took with it, or could not send', () => {
      const store = useBuffersStore();
      const buf = pagedAway(store);
      store.returnToPresent(1, '#a');
      expect(buf.returnOwed).toBe(false);
      store.failInFlightHistory();
      expect(buf.returnOwed).toBe(true);

      buf.returnOwed = false;
      store.setLoadingHistory(1, '#a', true); // a page, not the present
      store.failInFlightHistory();
      expect(buf.returnOwed).toBe(false);

      vi.mocked(socketSend).mockReturnValue(false);
      store.returnToPresent(1, '#a');
      expect(buf.returnOwed).toBe(true);
    });

    it('keeps local rows let go with the newest, across a buffer switch too', () => {
      const store = useBuffersStore();
      const buf = seed(store, 500);
      const said = { networkId: 1, target: '#a', type: 'motd', text: 'usage' };
      store.pushLive(said as never);
      store.prependHistory(1, '#a', older(200), true, undefined);
      store.releaseNewest(1, '#a', 20);
      expect(buf.messages.some((m) => m.id == null)).toBe(false);

      store.clearDetached(1, '#a', { wipeMessages: true });
      expect(buf.messages).toHaveLength(0);
      store.reattachToLive(1, '#a');
      store.applyLatestReplace(1, '#a', { token: buf.pendingHistoryToken, events: [row(501)] });
      expect(buf.messages.map((m) => m.text ?? m.id)).toEqual([501, 'usage']);
    });

    it('forgets an owed return when a jump comes after it', () => {
      const store = useBuffersStore();
      pagedAway(store);
      store.setLoadingHistory(1, '#a', true);
      store.returnToPresent(1, '#a');
      const token = store.loadAround(1, '#a', 50);
      store.applyAroundSlice(1, '#a', { token, anchorId: 50, events: [row(50)] });
      expect(latestAsked()).toBe(0);
    });

    it("shows a command's output on the return", () => {
      const store = useBuffersStore();
      const buf = pagedAway(store);
      const said = { networkId: 1, target: '#a', type: 'motd', text: 'usage' };
      expect(store.pushLive(said as never)).toBe('detached');
      store.returnToPresent(1, '#a');
      store.applyLatestReplace(1, '#a', {
        token: buf.pendingHistoryToken,
        events: [row(501)],
        hasMoreOlder: true,
      });
      expect(buf.messages.map((m) => m.text ?? m.id)).toEqual([501, 'usage']);
      expect(buf.newestId).toBe(501);
      // The output is shown once: the next latest page does not bring it back.
      store.reattachToLive(1, '#a');
      store.applyLatestReplace(1, '#a', { token: buf.pendingHistoryToken, events: [row(501)] });
      expect(buf.messages).toHaveLength(1);
    });
  });
});

// `buffer-opened` looks identical whether this tab or another device asked
// (WS_PROTOCOL_FIXES #1); a wrong claim moves the active buffer under the user.
describe('open-buffer focus correlation', () => {
  it('claims exactly one reply for a target this tab asked to open', () => {
    const store = useBuffersStore();
    vi.mocked(socketSend).mockReturnValue(true);

    store.openBuffer(1, '#chan');

    expect(socketSend).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'open-buffer', networkId: 1, target: '#chan' }),
    );
    // Case-insensitive: the server answers with the row's canonical casing.
    expect(store.claimPendingOpen(1, '#CHAN')).toBe(true);
    // A second frame for the same target is another client's.
    expect(store.claimPendingOpen(1, '#chan')).toBe(false);
  });

  it('does not claim an open this tab never asked for', () => {
    const store = useBuffersStore();
    expect(store.claimPendingOpen(1, '#elsewhere')).toBe(false);
  });

  it('forgets a request whose send failed, so it cannot claim a later fan-out', () => {
    const store = useBuffersStore();
    vi.mocked(socketSend).mockReturnValue(false);

    expect(store.openBuffer(1, '#dropped')).toBe(false);

    expect(store.claimPendingOpen(1, '#dropped')).toBe(false);
  });

  it('forgets a request the server never answered', () => {
    // `open-buffer` can be refused (a paused account gets `{kind:'error'}` and no
    // `buffer-opened`); without a timeout the request would stay armed and claim an
    // unrelated open from another device.
    vi.useFakeTimers();
    try {
      const store = useBuffersStore();
      vi.mocked(socketSend).mockReturnValue(true);
      store.openBuffer(1, '#unanswered');

      vi.advanceTimersByTime(10_000);

      expect(store.claimPendingOpen(1, '#unanswered')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forgets pending requests on logout, which never reaches the socket-close path', () => {
    // resetSession aborts the socket listeners, so 'close' and failInFlightHistory
    // never fire; a surviving latch would let a cross-device open steal the next
    // account's focus.
    const store = useBuffersStore();
    vi.mocked(socketSend).mockReturnValue(true);
    store.openBuffer(1, '#previous-account');

    store.resetTimers();

    expect(store.claimPendingOpen(1, '#previous-account')).toBe(false);
  });

  it('forgets pending requests when the socket drops', () => {
    const store = useBuffersStore();
    vi.mocked(socketSend).mockReturnValue(true);
    store.openBuffer(1, '#stale');

    store.failInFlightHistory();

    expect(store.claimPendingOpen(1, '#stale')).toBe(false);
  });
});

describe('applyClearedState — unclearing resets to the latest page', () => {
  it('trims the in-memory slice and re-arms the upward pager', async () => {
    const { setActivePinia, createPinia } = await import('pinia');
    setActivePinia(createPinia());
    const { useBuffersStore } = await import('./buffers.js');
    const store = useBuffersStore();
    const buf = store.ensure(1, '#deep', 9002);
    for (let i = 1; i <= 500; i++) {
      buf.messages.push({ id: i, networkId: 1, target: '#deep', type: 'message' });
    }
    buf.clearedBeforeId = 450;
    buf.hasMoreOlder = false;

    store.applyClearedState(1, '#deep', { clearedBeforeId: 0, clearedAt: null });

    // One standard page; older history stays reachable through the pager.
    expect(buf.messages.length).toBe(200);
    expect(buf.messages[0].id).toBe(301);
    expect(buf.hasMoreOlder).toBe(true);
    expect(buf.clearedBeforeId).toBe(0);
  });

  it('a clear (not an unclear) never trims', async () => {
    const { setActivePinia, createPinia } = await import('pinia');
    setActivePinia(createPinia());
    const { useBuffersStore } = await import('./buffers.js');
    const store = useBuffersStore();
    const buf = store.ensure(1, '#keep', 9003);
    for (let i = 1; i <= 300; i++) {
      buf.messages.push({ id: i, networkId: 1, target: '#keep', type: 'message' });
    }
    store.applyClearedState(1, '#keep', { clearedBeforeId: 300, clearedAt: 'now' });
    expect(buf.messages.length).toBe(300);
    expect(buf.clearedBeforeId).toBe(300);
  });
});

describe('userhostFor — the DM header identity', () => {
  it('prefers live member data, falls back to the DM rows, strips the nick half', async () => {
    const { setActivePinia, createPinia } = await import('pinia');
    setActivePinia(createPinia());
    const { useBuffersStore } = await import('./buffers.js');
    const store = useBuffersStore();

    const chan = store.ensure(1, '#shared', 9004);
    chan.members = [{ nick: 'Bob', modes: [], away: false, user: 'rob', host: 'host.example' }];
    expect(store.userhostFor(1, 'bob')).toBe('rob@host.example');

    const dm = store.ensure(2, 'carol', 9005);
    dm.messages.push({
      id: 1,
      networkId: 2,
      target: 'carol',
      type: 'message',
      nick: 'Carol',
      userhost: 'Carol!cc@irc.example',
      self: false,
    });
    expect(store.userhostFor(2, 'carol')).toBe('cc@irc.example');

    // Own rows never answer for the peer.
    const dm2 = store.ensure(3, 'dave', 9006);
    dm2.messages.push({
      id: 2,
      networkId: 3,
      target: 'dave',
      type: 'message',
      nick: 'me',
      userhost: 'me!my@own.host',
      self: true,
    });
    expect(store.userhostFor(3, 'dave')).toBeNull();
  });
});

describe('byId — the reactive counterpart to the keyById index', () => {
  it('resolves a buffer by its server id', () => {
    const store = useBuffersStore();
    store.ensure(1, '#chan', 7);

    expect(store.byId(7)?.target).toBe('#chan');
    expect(store.byId(999)).toBeNull();
  });

  it('re-fires a watcher when a buffer arrives — the whole reason it exists', async () => {
    // The keyById Map is invisible to Vue: on a cold-start deep link (#744) the
    // socket connects before buffers land, and a watcher on it never re-ran.
    // Uses the real store, since a double could be more reactive than it.
    const store = useBuffersStore();
    const seen: boolean[] = [];
    const stop = watch(
      () => store.byId(7) != null,
      (found) => seen.push(found),
    );

    store.ensure(1, '#chan', 7);
    await nextTick();
    stop();

    expect(seen).toEqual([true]);
  });

  it('re-fires when an already-open buffer LEARNS its id', async () => {
    // "Send DM" materializes the buffer; the id arrives with the server's reply.
    const store = useBuffersStore();
    store.ensure(1, 'newpal', 9007);
    const seen: boolean[] = [];
    const stop = watch(
      () => store.byId(9) != null,
      (found) => seen.push(found),
    );

    store.ensure(1, 'newpal', 9);
    await nextTick();
    stop();

    expect(seen).toEqual([true]);
  });
});

describe('windowAroundAnchor — trimming an around slice', () => {
  const ev = (id: number) => ({ id, networkId: 1, target: '#c', type: 'message' }) as any;
  const run = (n: number, anchor: unknown, max: number) =>
    windowAroundAnchor(
      Array.from({ length: n }, (_, i) => ev(i + 1)),
      anchor,
      max,
    );

  it('leaves a slice that already fits', () => {
    const r = run(10, 5, 500);
    expect(r.events).toHaveLength(10);
    expect(r.trimmedOlder).toBe(false);
    expect(r.trimmedNewer).toBe(false);
  });

  it('centres the window on the anchor', () => {
    // A tail trim (`slice(-max)`) would leave the anchor ~18 rows from the top
    // with no context above it.
    const r = run(963, 482, 500);
    const ids = r.events.map((e: any) => e.id);
    expect(ids).toContain(482);
    expect(ids.indexOf(482)).toBeGreaterThan(200);
    expect(ids.length - ids.indexOf(482)).toBeGreaterThan(200);
    expect(r.trimmedOlder).toBe(true);
    expect(r.trimmedNewer).toBe(true);
  });

  it('keeps the anchor when it sits near the start', () => {
    const r = run(963, 3, 500);
    expect(r.events.map((e: any) => e.id)).toContain(3);
    expect(r.events).toHaveLength(500);
    expect(r.trimmedOlder).toBe(false);
    expect(r.trimmedNewer).toBe(true);
  });

  it('keeps the anchor when it sits near the end', () => {
    const r = run(963, 960, 500);
    expect(r.events.map((e: any) => e.id)).toContain(960);
    expect(r.events).toHaveLength(500);
    expect(r.trimmedOlder).toBe(true);
    expect(r.trimmedNewer).toBe(false);
  });

  it('never drops the anchor, wherever it falls', () => {
    // Tail-trimming drops the anchor when more than max rows follow it.
    for (const anchor of [1, 250, 481, 700, 963]) {
      expect(run(963, anchor, 500).events.map((e: any) => e.id)).toContain(anchor);
    }
  });

  it('centres on the place of an anchor whose row is gone', () => {
    const events = Array.from({ length: 963 }, (_, i) => ev(i + 1)).filter((e) => e.id !== 300);
    const ids = windowAroundAnchor(events, 300, 500).events.map((e: any) => e.id);
    expect(ids).toContain(299);
    expect(ids).toContain(301);
  });

  it('falls back to the newest rows when every row is older than the anchor', () => {
    const r = run(963, 99999, 500);
    expect(r.events).toHaveLength(500);
    expect(r.events[r.events.length - 1].id).toBe(963);
    expect(r.trimmedOlder).toBe(true);
  });
});

describe('applyAroundSlice — the anchor survives the ring', () => {
  it('keeps the anchor centred rather than trimming to the newest rows', () => {
    // Through the store: the window applyAroundSlice asks for is what broke,
    // and a helper-only test would let `slice(-MAX)` back in.
    vi.mocked(socketSend).mockReturnValue(true);
    const store = useBuffersStore();
    store.ensure(1, '#busy', 47);
    const token = store.loadAround(1, '#busy', 250528);
    expect(token).not.toBeNull();

    // More rows than the ring holds, either side of the anchor.
    const events = Array.from({ length: 963 }, (_, i) => ({
      id: 250528 - 481 + i,
      networkId: 1,
      target: '#busy',
      type: 'message',
      nick: 'someone',
      text: 'x',
    }));

    store.applyAroundSlice(1, '#busy', { token, anchorId: 250528, events });

    const buf = store.findByTarget(1, '#busy')!;
    const ids = buf.messages.map((m) => m.id);
    expect(ids).toContain(250528);
    // Catches the anchor landing at the top of the pane.
    expect(ids.indexOf(250528)).toBeGreaterThan(100);
    expect(buf.hasMoreOlder).toBe(true);
    expect(buf.hasMoreNewer).toBe(true);
  });
});

describe('applyAroundSlice — a jump the server has nothing for', () => {
  const line = (id: number) => ({ id, networkId: 1, target: '#p', type: 'message' });
  const open = () => {
    vi.mocked(socketSend).mockReturnValue(true);
    const store = useBuffersStore();
    const buf = store.ensure(1, '#p', 48);
    buf.messages = [line(90), line(91)];
    buf.oldestId = 90;
    return { store, buf };
  };
  const miss = (token: number | null) => ({
    token,
    anchorId: 5,
    events: [],
    hasMoreOlder: false,
    hasMoreNewer: false,
    anchorMissing: true,
  });

  it('keeps the rows, live as they were', () => {
    const { store, buf } = open();
    store.applyAroundSlice(1, '#p', miss(store.loadAround(1, '#p', 5)));
    expect(buf.messages.map((m) => m.id)).toEqual([90, 91]);
    expect(buf.detached).toBe(false);
    expect(buf.hasMoreOlder).toBe(true);
    expect(buf.loadingHistory).toBe(false);
    expect(store.pushLive(line(92))).toBe('shown');
  });

  it('fetches the tail when a line was held back meanwhile', async () => {
    const { store, buf } = open();
    const token = store.loadAround(1, '#p', 5);
    expect(store.pushLive(line(92))).toBe('detached');
    vi.mocked(socketSend).mockClear();
    store.applyAroundSlice(1, '#p', miss(token));
    await nextTick();
    expect(buf.messages).toHaveLength(2);
    expect(socketSend).toHaveBeenCalledWith(expect.objectContaining({ mode: 'latest' }));
  });

  it('leaves a slice it was asked for from as it was', () => {
    const { store, buf } = open();
    Object.assign(buf, { detached: true, pagedAway: true, hasMoreNewer: true });
    const first = store.loadAround(1, '#p', 5);
    const second = store.loadAround(1, '#p', 6);
    store.applyAroundSlice(1, '#p', miss(first)); // superseded
    store.applyAroundSlice(1, '#p', miss(second));
    expect(buf.messages).toHaveLength(2);
    expect(buf.detached).toBe(true);
    expect(buf.pagedAway).toBe(true);
    expect(buf.hasMoreNewer).toBe(true);
  });

  // Events while the reply is out that leave the old rows no place to return to.
  type Opened = ReturnType<typeof open>;
  it.each<[string, (o: Opened) => void, (o: Opened) => void]>([
    ['Return was pressed', () => {}, ({ store }) => store.returnToPresent(1, '#p')],
    [
      'the newest rows were let go',
      ({ buf }) => {
        buf.messages = Array.from({ length: 600 }, (_, i) => line(i + 1));
      },
      ({ store }) => store.releaseNewest(1, '#p', 100),
    ],
    [
      'a backlog frame brought newer rows',
      () => {},
      ({ store }) => store.replaceBacklog(1, '#p', [line(95)], undefined, null, true),
    ],
    [
      '/clear hid a scrolled-back slice',
      ({ buf }) => Object.assign(buf, { detached: true, pagedAway: true, hasMoreNewer: true }),
      ({ store }) => store.applyClearedState(1, '#p', { clearedBeforeId: 99, clearedAt: 'x' }),
    ],
    [
      'it was already returning',
      ({ store, buf }) => {
        buf.detached = true;
        store.returnToPresent(1, '#p');
      },
      () => {},
    ],
  ])('goes to the present when %s', async (_name, setUp, meanwhile) => {
    const opened = open();
    setUp(opened);
    const token = opened.store.loadAround(1, '#p', 5);
    meanwhile(opened);
    vi.mocked(socketSend).mockClear();
    opened.store.applyAroundSlice(1, '#p', miss(token));
    await nextTick();
    expect(socketSend).toHaveBeenCalledWith(expect.objectContaining({ mode: 'latest' }));
    expect(opened.buf.returnOwed).toBe(false);
  });
});

describe('speakers across a rename', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    h.activeKey = null;
    announceBuffersOnTouch();
  });

  it('keeps the old nick and copies its time to the new one', () => {
    const store = useBuffersStore();
    store.recordSpeaker(1, '#a', 'alice', 1000);
    store.renameMember(1, '#a', 'alice', 'alice_afk');
    const sp = store.findByTarget(1, '#a')!.speakers;
    expect(sp['alice']).toEqual({ nick: 'alice', lastTime: 1000 });
    expect(sp['alice_afk']).toEqual({ nick: 'alice_afk', lastTime: 1000 });
  });

  it('takes the new spelling on a case-only rename', () => {
    const store = useBuffersStore();
    store.recordSpeaker(1, '#a', 'alice', 1000);
    store.renameMember(1, '#a', 'alice', 'Alice');
    expect(store.findByTarget(1, '#a')!.speakers).toEqual({
      alice: { nick: 'Alice', lastTime: 1000 },
    });
  });

  it('stays capped, evicting neither half of the rename', () => {
    // Every rename adds a key; a nick-cycling bot would grow the map without bound.
    const store = useBuffersStore();
    store.recordSpeaker(1, '#a', 'alice', 1);
    for (let i = 0; i < 127; i++) store.recordSpeaker(1, '#a', `u${i}`, 100 + i);
    store.renameMember(1, '#a', 'alice', 'alice_afk');
    const sp = store.findByTarget(1, '#a')!.speakers;
    expect(Object.keys(sp)).toHaveLength(128);
    expect(sp['alice']).toBeTruthy();
    expect(sp['alice_afk']).toBeTruthy();
    expect(sp['u0']).toBeUndefined();
  });
  it('keeps the newest times when a stale speaker arrives at the cap', () => {
    // Only a rename protects keys. A new nick older than everyone held is the one evicted,
    // not the oldest of the rest.
    const store = useBuffersStore();
    for (let i = 0; i < 128; i++) store.recordSpeaker(1, '#a', `u${i}`, 100 + i);
    store.recordSpeaker(1, '#a', 'late', 1);
    const sp = store.findByTarget(1, '#a')!.speakers;
    expect(Object.keys(sp)).toHaveLength(128);
    expect(sp['late']).toBeUndefined();
    expect(sp['u0']).toBeTruthy();
  });
});

describe('openDm (#1182)', () => {
  const opens = () =>
    vi
      .mocked(socketSend)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .filter((p) => p.type === 'open-buffer');

  it('asks the server for a DM it doesn’t have, and lets the reply focus it', () => {
    vi.mocked(socketSend).mockReturnValue(true);
    const store = useBuffersStore();
    store.openDm(1, 'bob');
    expect(opens()).toEqual([expect.objectContaining({ networkId: 1, target: 'bob' })]);
    expect(h.activeKey).toBeNull();
    expect(store.claimPendingOpen(1, 'bob')).toBe(true);
  });

  it('lets a later navigation win over the reply', () => {
    vi.mocked(socketSend).mockReturnValue(true);
    const store = useBuffersStore();
    store.ensure(1, '#chan', 9008);
    store.openDm(1, 'bob');
    store.activate(1, '#chan');
    expect(store.claimPendingOpen(1, 'bob')).toBe(false);
  });

  it('just focuses a DM the server already has', () => {
    vi.mocked(socketSend).mockReturnValue(true);
    const store = useBuffersStore();
    store.ensure(1, 'bob', 9009);
    store.findByTarget(1, 'bob')!.id = 42;
    store.openDm(1, 'Bob');
    expect(opens()).toEqual([]);
    expect(h.activeKey).toBe(useBuffersStore().findByTarget(1, 'bob')!.key);
  });

  it('says so while offline, and holds no buffer the server has not made', () => {
    stopAnnouncing();
    vi.mocked(socketSend).mockReturnValue(false);
    const store = useBuffersStore();
    store.openDm(1, 'bob');
    expect(store.findByTarget(1, 'bob')).toBeNull();
    expect(h.activeKey).toBeNull();
    expect(store.claimPendingOpen(1, 'bob')).toBe(false);
    expect(toastPush.mock.calls.map(([t]) => t.title)).toEqual(['Not connected']);
  });

  it('never sends open-buffer for a channel, which would JOIN it', () => {
    stopAnnouncing();
    vi.mocked(socketSend).mockReturnValue(true);
    const store = useBuffersStore();
    store.openDm(1, '&local');
    expect(opens()).toEqual([]);
    expect(store.findByTarget(1, '&local')).toBeNull();
    expect(toastPush.mock.calls.map(([t]) => t.title)).toEqual(['Buffer is closed']);
  });

  // Its buffer comes with the session's first line. The ask makes none on the
  // server, and reopens one that was closed, which that line would not.
  it('asks for a DCC chat and waits for it', () => {
    stopAnnouncing();
    vi.mocked(socketSend).mockReturnValue(true);
    const store = useBuffersStore();
    store.openDm(1, '=bob');
    expect(opens()).toEqual([expect.objectContaining({ networkId: 1, target: '=bob' })]);
    expect(store.findByTarget(1, '=bob')).toBeNull();
    expect(store.claimPendingOpen(1, '=bob')).toBe(true);
  });
});
