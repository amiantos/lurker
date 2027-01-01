// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Every store holding per-buffer state is swept by one bufferClosed(), and a
// rename changes a buffer's name and nothing else: all of it is held by the
// buffer's id. A store that skips its hooks fails here.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
  socketSendWithAck: vi.fn<() => null>(() => null),
}));

import { bufferClosed, applyBufferRenamed } from './bufferLifecycle.js';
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
import { useSettingsStore } from '../stores/settings.js';
import { useNickMetadataStore } from '../stores/nickMetadata.js';

const NET = 7;
const TARGET = '#lifecycle';
// A buffer's key is its id.
const KEY = '42';
const OTHER = '43';

function seedEverything() {
  useBuffersStore().ensure(NET, TARGET, 42);
  useBuffersStore().ensure(NET, '#other', 43);
  useNetworksStore().activeKey = KEY;
  useNavHistoryStore().stack = [KEY, OTHER];
  useNavHistoryStore().index = 0;
  useRecentBuffersStore().keys = [KEY, OTHER];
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
    buffer: !!useBuffersStore().byId(42),
    activeKey: useNetworksStore().activeKey === KEY,
    navHistory: useNavHistoryStore().stack.includes(KEY),
    recent: useRecentBuffersStore().keys.includes(KEY),
    draft: KEY in useDraftStore().drafts,
    inputHistory: useInputHistoryStore().forBuffer(42).length > 0,
    pin: usePinsStore().isPinned(42),
    favorite: useFavoritesStore().entries.some((e) => e.bufferId === 42),
    nicklist: useNicklistCollapseStore().override(42) !== undefined,
    notify: useChannelNotifyStore().notifyAlways(42),
  };
}

const SWEPT = {
  buffer: false,
  activeKey: false,
  navHistory: false,
  recent: false,
  draft: false,
  inputHistory: false,
  favorite: false,
  // The server keeps the notify flag and the nicklist override across a leave
  // and rejoin (#1421), and says so itself (`pins-changed`) when a close takes
  // the pin.
  pin: true,
  nicklist: true,
  notify: true,
};

beforeEach(() => {
  setActivePinia(createPinia());
});

describe('bufferClosed', () => {
  it('sweeps every participating store in one call', () => {
    seedEverything();
    expect(Object.values(presence()).every(Boolean)).toBe(true);

    bufferClosed(NET, TARGET, 42);

    expect(presence()).toEqual(SWEPT);
    expect(useNavHistoryStore().stack).toEqual([OTHER]);
    expect(useRecentBuffersStore().keys).toEqual([OTHER]);
    expect(useFavoritesStore().entries.map((e) => e.target)).toEqual(['#other']);
  });

  it('goes by the id, whatever name the frame carries', () => {
    seedEverything();
    bufferClosed(NET, '#an-older-name', 42);
    expect(presence()).toEqual(SWEPT);
  });

  it('finds the buffer by a differently-cased name when the frame has no id', () => {
    seedEverything();
    bufferClosed(NET, '#LIFECYCLE');
    expect(presence()).toEqual(SWEPT);
  });

  it('drops a draft held for a buffer that never arrived', () => {
    useDraftStore().seed([{ networkId: NET, target: '#gone', bufferId: 60, body: 'kept' }]);
    bufferClosed(NET, '#gone', 60);
    expect(useDraftStore().drafts).toEqual({});
  });
});

describe('applyBufferRenamed: a rename', () => {
  const rename = (to: string) =>
    applyBufferRenamed({ networkId: NET, from: TARGET, to, bufferId: 42 });

  it('changes the name and nothing else', () => {
    seedEverything();
    const buf = useBuffersStore().byId(42)!;
    buf.messages.push({ id: 1, networkId: NET, target: TARGET, type: 'message' });

    rename('#reborn');

    const buffers = useBuffersStore();
    expect(buffers.findByTarget(NET, '#reborn')).toBe(buffers.byId(42));
    expect(buffers.byId(42)).toMatchObject({ key: KEY, id: 42, target: '#reborn' });
    expect(buffers.byId(42)!.messages).toHaveLength(1);
    expect(buffers.findByTarget(NET, TARGET)).toBeNull();
    expect(buffers.forNetwork(NET)).toHaveLength(2);
    expect(useNetworksStore().activeKey).toBe(KEY);
    expect(useNetworksStore().activeBuffer).toMatchObject({ networkId: NET, target: '#reborn' });
    expect(useNavHistoryStore().stack).toEqual([KEY, OTHER]);
    expect(useRecentBuffersStore().keys).toEqual([KEY, OTHER]);
    expect(useDraftStore().forBuffer(NET, '#reborn')).toBe('half-typed');
    expect(useInputHistoryStore().forBuffer(42)).toEqual(['first line']);
    expect(usePinsStore().byNetwork[NET]).toEqual([42, 43]);
    expect(useNicklistCollapseStore().override(42)).toBe(true);
    expect(useChannelNotifyStore().notifyAlways(42)).toBe(true);
    // The name these lists show follows.
    expect(useFavoritesStore().entries.map((e) => e.target)).toEqual(['#reborn', '#other']);
    expect(useChannelNotifyStore().byId[42].target).toBe('#reborn');
  });

  it('a new buffer under the old name is a different buffer', () => {
    seedEverything();
    rename('#reborn');
    const again = useBuffersStore().ensure(NET, TARGET, 77)!;
    expect(again.key).toBe('77');
    expect(useDraftStore().forBuffer(NET, TARGET)).toBe('');
    expect(useNetworksStore().activeBuffer?.target).toBe('#reborn');
  });

  it('a later frame by id lands on the renamed buffer, whatever name it carries', () => {
    seedEverything();
    rename('#reborn');
    expect(useBuffersStore().ensure(NET, TARGET, 42)!.target).toBe('#reborn');
    expect(useBuffersStore().forNetwork(NET)).toHaveLength(2);
  });

  // The server holds one buffer per name. One held here under the new name is
  // one the server has since replaced (its own frame raced or was missed).
  it('onto a name another buffer holds: the renamed buffer is the one that stays', () => {
    seedEverything();
    useDraftStore().drafts[OTHER] = 'left behind';

    rename('#other');

    const buffers = useBuffersStore();
    expect(buffers.forNetwork(NET).map((b) => b.id)).toEqual([42]);
    expect(buffers.findByTarget(NET, '#other')!.id).toBe(42);
    expect(useDraftStore().drafts).toEqual({ [KEY]: 'half-typed' });
    expect(useRecentBuffersStore().keys).toEqual([KEY]);
    expect(useNetworksStore().activeKey).toBe(KEY);
  });

  it('a reader in the buffer that goes lands in the one that stays', () => {
    seedEverything();
    useNetworksStore().activeKey = OTHER;
    rename('#other');
    expect(useNetworksStore().activeKey).toBe(KEY);
  });

  it('of a buffer not held here does nothing', () => {
    seedEverything();
    applyBufferRenamed({ networkId: NET, from: '#closed', to: '#renamed', bufferId: 500 });
    expect(
      useBuffersStore()
        .forNetwork(NET)
        .map((b) => b.target),
    ).toEqual([TARGET, '#other']);
  });
});

describe('applyBufferRenamed: a merge', () => {
  it('sweeps the absorbed buffer, and the survivor refetches its history', () => {
    seedEverything();
    useBuffersStore().ensure(NET, '#stale', 99);
    useDraftStore().drafts['99'] = 'stale draft';
    usePinsStore().byNetwork[NET] = [42, 99];
    useNicklistCollapseStore().byId[99] = false;
    // #1698: the channel had a name of the user's own under its old name.
    useNickMetadataStore().applyUpdate(NET, TARGET, { 'display-name': 'Side room' });
    // #1768: the survivor has one setting of its own, the absorbed buffer two.
    useSettingsStore().scoped = {
      networks: {},
      buffers: {
        42: { 'chat.events': 'none' },
        99: { 'chat.events': 'all', 'chat.link_previews.enabled': true },
      },
    };
    const live = useBuffersStore().byId(42)!;
    live.messages.push({ id: 5, networkId: NET, target: TARGET, type: 'message' });

    applyBufferRenamed({
      networkId: NET,
      from: TARGET,
      to: '#stale',
      bufferId: 42,
      merged: true,
      mergedFromBufferId: 99,
    });

    const survivor = useBuffersStore().findByTarget(NET, '#stale')!;
    expect(survivor).toMatchObject({ key: KEY, id: 42 });
    expect(useBuffersStore().byId(99)).toBeNull();
    // Merged history interleaves server-side, so the slice is wiped and
    // flagged for a fresh hydrate.
    expect(survivor.messages).toHaveLength(0);
    expect(survivor.unseeded).toBe(true);
    expect(survivor.hasMoreOlder).toBe(true);
    expect(useDraftStore().drafts).toEqual({ [KEY]: 'half-typed' });
    // The survivor keeps its own server-owned state; the absorbed id is gone.
    expect(usePinsStore().byNetwork[NET]).toEqual([42]);
    expect(useNicklistCollapseStore().byId).toEqual({ 42: true });
    expect(useChannelNotifyStore().byId).toEqual({
      42: { bufferId: 42, networkId: NET, target: '#stale' },
    });
    expect(useNickMetadataStore().valuesFor(NET, TARGET)).toBeNull();
    expect(useNickMetadataStore().valuesFor(NET, '#stale')).toEqual({
      'display-name': 'Side room',
    });
    expect(useSettingsStore().scoped.buffers).toEqual({
      42: { 'chat.events': 'none', 'chat.link_previews.enabled': true },
    });
  });

  it('with no absorbed id on the frame, the buffer at the new name is the absorbed one', () => {
    seedEverything();
    useBuffersStore().ensure(NET, '#stale', 99);
    applyBufferRenamed({ networkId: NET, from: TARGET, to: '#stale', bufferId: 42, merged: true });
    expect(useBuffersStore().byId(99)).toBeNull();
    expect(useBuffersStore().findByTarget(NET, '#stale')!.id).toBe(42);
  });

  // The server moves the absorbed row's flags onto a survivor that has none.
  it('the survivor takes the absorbed buffer’s server-owned state', () => {
    useBuffersStore().ensure(NET, 'bob', 42);
    useBuffersStore().ensure(NET, 'bob_', 99);
    usePinsStore().byNetwork[NET] = [99];
    useNicklistCollapseStore().byId = { 99: true };
    useChannelNotifyStore().byId = { 99: { bufferId: 99, networkId: NET, target: 'bob_' } };
    useFavoritesStore().entries = [{ networkId: NET, target: 'bob_', bufferId: 99 }];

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
    expect(useFavoritesStore().entries).toEqual([{ networkId: NET, target: 'bob', bufferId: 42 }]);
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
    expect(useNetworksStore().activeKey).toBe('42');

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
    expect(useNetworksStore().activeKey).toBe('42');
  });

  it('into a buffer not held here: the reader of the absorbed one still lands in it', () => {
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
    expect(
      useBuffersStore()
        .forNetwork(NET)
        .map((b) => b.id),
    ).toEqual([42]);
    expect(useNetworksStore().activeBuffer).toMatchObject({ target: 'bob' });
  });

  // The casemapping refold (#707) absorbs the `from` row; the survivor already
  // sits at `to`. The absorbed one is named by id, never by `to`.
  it('refold: the absorbed twin goes and the survivor at `to` stays', () => {
    useBuffersStore().ensure(NET, '#foo{bar}', 42); // survivor
    useBuffersStore().ensure(NET, '#foo[bar]', 99); // absorbed bracket-twin
    useDraftStore().drafts['99'] = 'stale';
    useDraftStore().drafts['42'] = 'mine';

    applyBufferRenamed({
      networkId: NET,
      from: '#foo[bar]',
      to: '#foo{bar}',
      bufferId: 42,
      merged: true,
      mergedFromBufferId: 99,
    });

    expect(
      useBuffersStore()
        .forNetwork(NET)
        .map((b) => b.id),
    ).toEqual([42]);
    expect(useBuffersStore().byId(42)!.unseeded).toBe(true); // history interleaved → refetch
    expect(useDraftStore().drafts).toEqual({ 42: 'mine' });
  });

  it('refold with the new fold already known: the survivor keeps its own state (#1425)', () => {
    // The `casemapping` frame lands before the merge it causes, so both names
    // already fold alike. The twins are announced before the fold is known.
    useBuffersStore().ensure(NET, '#keep{it}', 4242); // survivor
    useBuffersStore().ensure(NET, '#keep[it]', 9999); // absorbed bracket-twin
    useNetworksStore().applyCasemapping({ networkId: NET, casemapping: 'rfc1459' });
    useDraftStore().drafts['4242'] = 'mine';
    usePinsStore().byNetwork[NET] = [4242];
    useRecentBuffersStore().keys = ['4242'];
    useNetworksStore().activeKey = '4242';

    applyBufferRenamed({
      networkId: NET,
      from: '#keep[it]',
      to: '#keep{it}',
      bufferId: 4242,
      merged: true,
      mergedFromBufferId: 9999,
    });

    expect(
      useBuffersStore()
        .forNetwork(NET)
        .map((b) => b.id),
    ).toEqual([4242]);
    expect(useBuffersStore().byId(4242)!.target).toBe('#keep{it}');
    expect(useDraftStore().drafts).toEqual({ 4242: 'mine' });
    expect(usePinsStore().byNetwork[NET]).toEqual([4242]);
    expect(useRecentBuffersStore().keys).toEqual(['4242']);
    expect(useNetworksStore().activeKey).toBe('4242');
  });

  it('with the absorbed buffer not held here, the survivor is left in place', () => {
    useBuffersStore().ensure(NET, '#foo{bar}', 42);
    applyBufferRenamed({
      networkId: NET,
      from: '#foo[bar]',
      to: '#foo{bar}',
      bufferId: 42,
      merged: true,
      mergedFromBufferId: 99,
    });
    expect(
      useBuffersStore()
        .forNetwork(NET)
        .map((b) => b.id),
    ).toEqual([42]);
  });
});

describe('a merge into a buffer scrolled back past the ring (#1711)', () => {
  it.each([
    [true, 0],
    [false, 1],
  ])('refetches it, and leaves a jump alone (pagedAway %s)', (pagedAway, left) => {
    const buf = useBuffersStore().ensure(NET, 'bob', 50)!;
    buf.messages = [{ id: 5, networkId: NET, target: 'bob', type: 'message' }];
    buf.detached = true;
    buf.pagedAway = pagedAway;
    applyBufferRenamed({ networkId: NET, from: 'bobby', to: 'bob', bufferId: 50, merged: true });
    expect(useBuffersStore().findByTarget(NET, 'bob')!.messages).toHaveLength(left);
  });
});
