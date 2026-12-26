// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Every store holding per-buffer state is swept by one bufferClosed(), and a
// rename leaves all of it on the buffer. A store that skips its hooks fails here.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
}));

import { bufferClosed, bufferRenamed, applyBufferRenamed } from './bufferLifecycle.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useNetworksStore } from '../stores/networks.js';
import { useNavHistoryStore } from '../stores/navHistory.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useDraftStore } from '../stores/drafts.js';
import { useInputHistoryStore } from '../stores/inputHistory.js';
import { usePinsStore } from '../stores/pins.js';
import { useFavoritesStore } from '../stores/favorites.js';
import { useNicklistCollapseStore } from '../stores/nicklistCollapse.js';
import { useChannelNotifyStore } from '../stores/channelNotify.js';

const NET = 7;
const TARGET = '#lifecycle';
const KEY = `${NET}::${TARGET}`;

function seedEverything() {
  useBuffersStore().ensure(NET, TARGET, 42);
  useNetworksStore().activeKey = KEY;
  useNavHistoryStore().stack = [KEY, `${NET}::#other`];
  useNavHistoryStore().index = 0;
  useRecentBuffersStore().keys = [KEY, `${NET}::#other`];
  useDraftStore().drafts[KEY] = 'half-typed';
  useInputHistoryStore().seed(42, ['first line']);
  usePinsStore().byNetwork[NET] = [42, 43];
  useFavoritesStore().entries = [
    { networkId: NET, target: TARGET, bufferId: 42 },
    { networkId: NET, target: '#other', bufferId: 43 },
  ];
  useNicklistCollapseStore().byId = { 42: true };
  useChannelNotifyStore().byId = { 42: { bufferId: 42, networkId: NET, target: TARGET } };
}

// One assertion per participating store, so a regression names its store.
function presence() {
  return {
    buffer: !!useBuffersStore().buffers[KEY],
    activeKey: useNetworksStore().activeKey === KEY,
    navHistory: useNavHistoryStore().stack.includes(KEY),
    recent: useRecentBuffersStore().keys.includes(KEY),
    draft: KEY in useDraftStore().drafts,
    inputHistory: useInputHistoryStore().forBuffer(42).length > 0,
    pin: usePinsStore().isPinned(42),
    favorite: useFavoritesStore().isFavorite(NET, TARGET),
    nicklist: useNicklistCollapseStore().override(42) !== undefined,
    notify: useChannelNotifyStore().notifyAlways(42),
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
});

describe('bufferClosed', () => {
  it('sweeps every participating store in one call', () => {
    seedEverything();
    expect(Object.values(presence()).every(Boolean)).toBe(true);

    bufferClosed(NET, TARGET);

    expect(presence()).toEqual({
      buffer: false,
      activeKey: false,
      navHistory: false,
      recent: false,
      draft: false,
      inputHistory: false,
      favorite: false,
      // State keyed by buffer id is the server's: it keeps the notify flag and
      // the nicklist override across a leave and rejoin (#1421), and says so
      // itself (`pins-changed`) when a close takes the pin.
      pin: true,
      nicklist: true,
      notify: true,
    });
    expect(useNavHistoryStore().stack).toEqual([`${NET}::#other`]);
    expect(useFavoritesStore().entries.map((e) => e.target)).toEqual(['#other']);
  });

  it('resolves a divergently-cased close target onto the open buffer', () => {
    seedEverything();
    bufferClosed(NET, '#LIFECYCLE');
    expect(useBuffersStore().buffers[KEY]).toBeUndefined();
  });
});

describe('bufferRenamed', () => {
  it('renames the buffer in place: its handle, id and state stay', () => {
    seedEverything();
    const RENAMED = '#reborn';

    bufferRenamed(NET, TARGET, RENAMED);

    const buffers = useBuffersStore();
    const buf = buffers.findByTarget(NET, RENAMED)!;
    expect(buf.key).toBe(KEY);
    expect(buf.id).toBe(42);
    expect(buffers.findByTarget(NET, TARGET)).toBeNull();
    expect(Object.keys(buffers.buffers).filter((k) => k.startsWith(`${NET}::`))).toEqual([KEY]);
    expect(useNetworksStore().activeKey).toBe(KEY);
    expect(useNetworksStore().activeBuffer).toMatchObject({ networkId: NET, target: RENAMED });
    expect(useNavHistoryStore().stack[0]).toBe(KEY);
    expect(useRecentBuffersStore().keys[0]).toBe(KEY);
    expect(useDraftStore().forBuffer(NET, RENAMED)).toBe('half-typed');
    expect(useDraftStore().forBuffer(NET, TARGET)).toBe('');
    expect(useInputHistoryStore().forBuffer(42)).toEqual(['first line']);
    expect(useFavoritesStore().entries.map((e) => e.target)).toEqual([RENAMED, '#other']);
    // Keyed by id: a rename moves nothing.
    expect(usePinsStore().byNetwork[NET]).toEqual([42, 43]);
    expect(useNicklistCollapseStore().override(42)).toBe(true);
    expect(useChannelNotifyStore().notifyAlways(42)).toBe(true);
  });

  it('a new buffer under the old name is a different buffer', () => {
    seedEverything();
    bufferRenamed(NET, TARGET, '#reborn');
    const again = useBuffersStore().ensure(NET, TARGET, 77);
    expect(again.key).not.toBe(KEY);
    expect(useBuffersStore().byKey(again.key)).toBe(again);
    expect(useDraftStore().forBuffer(NET, TARGET)).toBe('');
    expect(useNetworksStore().activeBuffer?.target).toBe('#reborn');
  });

  it('a frame by id lands on the renamed buffer, whatever name it carries', () => {
    seedEverything();
    bufferRenamed(NET, TARGET, '#reborn');
    // A frame carrying bufferId 42 under the old name resolves by id.
    const buf = useBuffersStore().ensure(NET, TARGET, 42);
    expect(buf.target).toBe('#reborn');
  });
});

describe('divergent casing reaches every store, not just buffers', () => {
  it('sweeps exact-string-keyed stores using the canonical casing', () => {
    // Drafts, pins and trails key exact strings in the canonical casing; a
    // raw-cased sweep would clear the buffer and leak the rest.
    seedEverything();
    bufferClosed(NET, '#LIFECYCLE');
    expect(KEY in useDraftStore().drafts).toBe(false);
    expect(useRecentBuffersStore().keys).toEqual([`${NET}::#other`]);
  });
});

describe('rename collisions: destination wins everywhere', () => {
  it('drops the source entry instead of clobbering or duplicating', () => {
    seedEverything();
    const DEST = '#other';
    // The destination has its own state, so a clobber is detectable.
    const dest = useBuffersStore().ensure(NET, DEST, 43);
    useDraftStore().drafts[dest.key] = 'dest draft';
    useRecentBuffersStore().keys = [KEY, dest.key];

    bufferRenamed(NET, TARGET, DEST);

    expect(useDraftStore().forBuffer(NET, DEST)).toBe('dest draft');
    expect(useFavoritesStore().entries.map((e) => e.target)).toEqual([DEST]);
    expect(useRecentBuffersStore().keys).toEqual([dest.key]);
    expect(KEY in useDraftStore().drafts).toBe(false);
    expect(useBuffersStore().buffers[KEY]).toBeUndefined();
    // The reader was in the source.
    expect(useNetworksStore().activeKey).toBe(dest.key);
  });
});

describe('applyBufferRenamed — the full frame contract', () => {
  it('plain rename: moves everything, learns the id, keeps the slice', () => {
    seedEverything();
    const buf = useBuffersStore().buffers[KEY]!;
    buf.messages.push({ id: 1, networkId: NET, target: TARGET, type: 'message' });

    applyBufferRenamed({ networkId: NET, from: TARGET, to: '#fresh', bufferId: 42 });

    const moved = useBuffersStore().findByTarget(NET, '#fresh')!;
    expect(moved.id).toBe(42);
    expect(moved.messages).toHaveLength(1);
    expect(useNetworksStore().activeKey).toBe(moved.key);
  });

  it('merge: drops the absorbed buffer everywhere FIRST, then renames with no collision', () => {
    seedEverything();
    // A stale buffer already holds the new name.
    const ABSORBED = '#stale';
    useBuffersStore().ensure(NET, ABSORBED, 99);
    useDraftStore().drafts[useBuffersStore().findByTarget(NET, ABSORBED)!.key] = 'stale draft';
    usePinsStore().byNetwork[NET] = [42, 99];
    useNicklistCollapseStore().byId[99] = false;
    const live = useBuffersStore().buffers[KEY]!;
    live.messages.push({ id: 5, networkId: NET, target: TARGET, type: 'message' });

    applyBufferRenamed({
      networkId: NET,
      from: TARGET,
      to: ABSORBED,
      bufferId: 42,
      merged: true,
    });

    const survivor = useBuffersStore().findByTarget(NET, ABSORBED)!;
    expect(survivor.key).toBe(KEY);
    expect(survivor.id).toBe(42);
    // Merged history interleaves server-side, so the slice is wiped and
    // flagged for a fresh hydrate.
    expect(survivor.messages).toHaveLength(0);
    expect(survivor.unseeded).toBe(true);
    expect(survivor.hasMoreOlder).toBe(true);
    // The absorbed side is swept before the rename, so destination-wins never
    // fires and the live buffer keeps its state.
    expect(useDraftStore().forBuffer(NET, ABSORBED)).toBe('half-typed');
    expect(Object.values(useDraftStore().drafts)).toEqual(['half-typed']);
    // Keyed by id: the survivor keeps its own state and the absorbed id is gone.
    expect(usePinsStore().byNetwork[NET]).toEqual([42]);
    expect(useNicklistCollapseStore().byId).toEqual({ 42: true });
    expect(useChannelNotifyStore().byId).toEqual({
      42: { bufferId: 42, networkId: NET, target: ABSORBED },
    });
  });

  // The server moves the absorbed row's flags onto a survivor that has none.
  it('merge: the survivor takes the absorbed buffer’s server-owned state', () => {
    useBuffersStore().ensure(NET, 'bob', 42);
    useBuffersStore().ensure(NET, 'bob_', 99);
    usePinsStore().byNetwork[NET] = [99];
    useNicklistCollapseStore().byId = { 99: true };
    useChannelNotifyStore().byId = { 99: { bufferId: 99, networkId: NET, target: 'bob_' } };

    applyBufferRenamed({
      networkId: NET,
      from: 'bob_',
      to: 'bob',
      bufferId: 42,
      merged: true,
      mergedFromBufferId: 99,
    });

    expect(usePinsStore().byNetwork[NET]).toEqual([42]);
    expect(useNicklistCollapseStore().byId).toEqual({ 42: true });
    expect(useChannelNotifyStore().byId).toEqual({
      42: { bufferId: 42, networkId: NET, target: 'bob' },
    });
  });

  it('a reader in the buffer that was merged away follows into the one that stays', () => {
    // A user-requested merge (#1007), from the buffer that goes or from
    // another device.
    useBuffersStore().ensure(NET, 'bob', 42);
    useBuffersStore().ensure(NET, 'bob_', 99);
    useBuffersStore().activate(NET, 'bob_');
    applyBufferRenamed({
      networkId: NET,
      from: 'bob_',
      to: 'bob',
      bufferId: 42,
      merged: true,
      mergedFromBufferId: 99,
    });
    expect(useNetworksStore().activeKey).toBe(`${NET}::bob`);

    // A reader elsewhere stays put.
    useBuffersStore().ensure(NET, 'amy', 7);
    useBuffersStore().ensure(NET, 'amy_', 8);
    applyBufferRenamed({
      networkId: NET,
      from: 'amy_',
      to: 'amy',
      bufferId: 7,
      merged: true,
      mergedFromBufferId: 8,
    });
    expect(useNetworksStore().activeKey).toBe(`${NET}::bob`);
  });

  it('refold orientation: the absorbed row is identified by id, never by `to`', () => {
    // The casemapping refold (#707) absorbs the `from` row; the survivor
    // already sits at `to`. Dropping `to` would sweep the open channel out of
    // every store.
    useBuffersStore().ensure(NET, '#foo{bar}', 42); // survivor
    useBuffersStore().ensure(NET, '#foo[bar]', 99); // absorbed bracket-twin
    useDraftStore().drafts[`${NET}::#foo[bar]`] = 'stale';

    applyBufferRenamed({
      networkId: NET,
      from: '#foo[bar]',
      to: '#foo{bar}',
      bufferId: 42,
      merged: true,
      mergedFromBufferId: 99,
    });

    const survivor = useBuffersStore().buffers[`${NET}::#foo{bar}`]!;
    expect(survivor.id).toBe(42);
    expect(survivor.unseeded).toBe(true); // history interleaved → refetch
    expect(useBuffersStore().buffers[`${NET}::#foo[bar]`]).toBeUndefined();
    expect(useDraftStore().drafts[`${NET}::#foo[bar]`]).toBeUndefined();
    // Catches drop-`to`-then-rekey: ids converge, but the absorbed side's
    // stale draft lands under the survivor's key.
    expect(useDraftStore().drafts[`${NET}::#foo{bar}`]).toBeUndefined();
  });

  it('refold merge with the new fold known: the survivor keeps its own state (#1425)', () => {
    // The `casemapping` frame lands before the merge it causes, so `from`
    // already folds onto the survivor; rekeying it onto its own key would run
    // every store's destination-wins branch against it.
    // The twins are created before the fold is known; after, the store would
    // not hold two.
    useBuffersStore().ensure(NET, '#keep{it}', 4242); // survivor
    useBuffersStore().ensure(NET, '#keep[it]', 9999); // absorbed bracket-twin
    useNetworksStore().applyCasemapping({ networkId: NET, casemapping: 'rfc1459' });
    const key = `${NET}::#keep{it}`;
    useDraftStore().drafts[key] = 'mine';
    usePinsStore().byNetwork[NET] = [4242];
    useRecentBuffersStore().keys = [key];
    useNetworksStore().activeKey = key;

    applyBufferRenamed({
      networkId: NET,
      from: '#keep[it]',
      to: '#keep{it}',
      bufferId: 4242,
      merged: true,
      mergedFromBufferId: 9999,
    });

    expect(useBuffersStore().buffers[key]?.id).toBe(4242);
    expect(useBuffersStore().buffers[`${NET}::#keep[it]`]).toBeUndefined();
    expect(useDraftStore().drafts[key]).toBe('mine');
    expect(usePinsStore().byNetwork[NET]).toEqual([4242]);
    expect(useRecentBuffersStore().keys).toEqual([key]);
    expect(useNetworksStore().activeKey).toBe(key);
  });

  it('a merge frame can never leave the survivor rowless — worst case it re-materializes', () => {
    // Both twins have no learned ids, so neither the id lookup nor the
    // survivor proof can orient the sweep.
    // Names and ids are unused by any other test: the id→key index is
    // module-level and outlives each test's pinia, so reused values would
    // take the id-known path.
    useBuffersStore().ensure(NET, '#twin{a}');
    useBuffersStore().ensure(NET, '#twin[a]');

    applyBufferRenamed({
      networkId: NET,
      from: '#twin[a]',
      to: '#twin{a}',
      bufferId: 4200,
      merged: true,
      mergedFromBufferId: 9900,
    });

    const survivor = useBuffersStore().findByTarget(NET, '#twin{a}');
    expect(survivor).toBeTruthy();
    expect(useBuffersStore().forNetwork(NET)).toHaveLength(1);
    expect(survivor?.id).toBe(4200);
    expect(survivor?.unseeded).toBe(true);
  });

  it('a refold merge with the absorbed id unknown still spares the proven survivor', () => {
    // No local row carries mergedFromBufferId, so the DM orientation would
    // drop `to`; the row at `to` holds the surviving id, which proves it stays.
    useBuffersStore().ensure(NET, '#foo{bar}', 42);

    applyBufferRenamed({
      networkId: NET,
      from: '#foo[bar]',
      to: '#foo{bar}',
      bufferId: 42,
      merged: true,
      mergedFromBufferId: 99,
    });

    expect(useBuffersStore().buffers[`${NET}::#foo{bar}`]?.id).toBe(42);
  });
});

describe('a merge into a buffer scrolled back past the ring (#1711)', () => {
  it.each([
    [true, 0],
    [false, 1],
  ])('refetches it, and leaves a jump alone (pagedAway %s)', (pagedAway, left) => {
    const buf = useBuffersStore().ensure(NET, 'bob', 50);
    buf.messages = [{ id: 5, networkId: NET, target: 'bob', type: 'message' }];
    buf.detached = true;
    buf.pagedAway = pagedAway;
    applyBufferRenamed({ networkId: NET, from: 'bobby', to: 'bob', bufferId: 50, merged: true });
    expect(useBuffersStore().findByTarget(NET, 'bob')!.messages).toHaveLength(left);
  });
});
