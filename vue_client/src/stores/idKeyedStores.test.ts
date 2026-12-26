// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: unknown) => boolean>(() => true),
}));

import { socketSend } from '../composables/useSocket.js';
import { useChannelNotifyStore } from './channelNotify.js';
import { useInputHistoryStore } from './inputHistory.js';
import { useNicklistCollapseStore } from './nicklistCollapse.js';
import { usePinsStore } from './pins.js';

// Server-owned state is keyed by buffer id. The names beside the ids are the
// buffer row's spelling, which is not always the open buffer's (`#Chan` in the
// row, `#chan` from the ircd): keyed by name, the lookup missed.
const snapshot = [
  {
    networkId: 1,
    pinned: ['#Two', '#one'],
    pinnedIds: [12, 11],
    collapsedNicklists: { '#Two': true, '#one': false },
    collapsedNicklistIds: { 12: true, 11: false },
    channelNotify: { '#Two': { notifyAlways: true } },
    channelNotifyBuffers: [{ bufferId: 12, target: '#Two' }],
  },
  { networkId: 2, pinnedIds: [21] },
];

describe('stores of server-owned buffer state', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
  });

  it('read the snapshot by buffer id', () => {
    const notify = useChannelNotifyStore();
    const collapse = useNicklistCollapseStore();
    const pins = usePinsStore();
    notify.applySnapshot(snapshot);
    collapse.applySnapshot(snapshot);
    pins.applySnapshot(snapshot);

    expect(notify.notifyAlways(12)).toBe(true);
    expect(notify.notifyAlways(11)).toBe(false);
    expect(notify.alwaysNotifyChannels).toEqual([{ bufferId: 12, networkId: 1, target: '#Two' }]);
    expect(collapse.override(12)).toBe(true);
    expect(collapse.override(11)).toBe(false);
    expect(collapse.override(13)).toBeUndefined();
    expect(pins.forNetwork(1)).toEqual([12, 11]);
    expect(pins.forNetwork(3)).toEqual([]);
    expect(pins.isPinned(21)).toBe(true);
    expect(pins.isPinned(13)).toBe(false);
  });

  it('have nothing for a buffer whose id is not known yet', () => {
    useChannelNotifyStore().applySnapshot(snapshot);
    useNicklistCollapseStore().applySnapshot(snapshot);
    usePinsStore().applySnapshot(snapshot);
    expect(useChannelNotifyStore().notifyAlways(undefined)).toBe(false);
    expect(useNicklistCollapseStore().override(undefined)).toBeUndefined();
    expect(usePinsStore().isPinned(undefined)).toBe(false);
  });

  it('a snapshot replaces what was held', () => {
    const notify = useChannelNotifyStore();
    const pins = usePinsStore();
    notify.applySnapshot(snapshot);
    pins.applySnapshot(snapshot);
    notify.applySnapshot([{ networkId: 1 }]);
    pins.applySnapshot([{ networkId: 1 }]);
    expect(notify.alwaysNotifyChannels).toEqual([]);
    expect(pins.byNetwork).toEqual({ 1: [] });
  });

  it('apply a change frame by its buffer id, whatever name it carries', () => {
    const notify = useChannelNotifyStore();
    const collapse = useNicklistCollapseStore();
    notify.applyChange({ bufferId: 7, networkId: 1, target: '#Chan', notifyAlways: true });
    expect(notify.notifyAlways(7)).toBe(true);
    notify.applyChange({ bufferId: 7, networkId: 1, target: '#chan', notifyAlways: false });
    expect(notify.notifyAlways(7)).toBe(false);
    // The frame for a row the server could not resolve carries a null id.
    notify.applyChange({ bufferId: null, networkId: 1, target: '#x', notifyAlways: true });
    expect(notify.alwaysNotifyChannels).toEqual([]);

    collapse.applyChange(7, true);
    collapse.applyChange(7, false);
    collapse.applyChange(null, true);
    expect(collapse.byId).toEqual({ 7: false });
  });

  it('send the id, and the names for a buffer that has none yet', () => {
    useChannelNotifyStore().setNotifyAlways({ id: 7, networkId: 1, target: '#chan' }, true);
    usePinsStore().pin({ networkId: 1, target: '#new' });
    usePinsStore().reorder(1, [12, 11]);
    expect(vi.mocked(socketSend).mock.calls.map((c) => c[0])).toEqual([
      {
        type: 'set-channel-notify-always',
        networkId: 1,
        target: '#chan',
        notifyAlways: true,
        bufferId: 7,
      },
      { type: 'pin-buffer', networkId: 1, target: '#new', bufferId: undefined },
      { type: 'reorder-pins', networkId: 1, bufferIds: [12, 11] },
    ]);
  });

  // The server's merge: UPDATE OR IGNORE onto the survivor's id.
  describe('a merge', () => {
    it('hands the absorbed buffer’s state to a survivor that has none', () => {
      const notify = useChannelNotifyStore();
      const collapse = useNicklistCollapseStore();
      const pins = usePinsStore();
      notify.applyChange({ bufferId: 9, networkId: 1, target: '#old', notifyAlways: true });
      collapse.applyChange(9, true);
      pins.setNetwork(1, [3, 9, 4]);

      notify.absorbBuffer(9, 5);
      collapse.absorbBuffer(9, 5);
      pins.absorbBuffer(9, 5);

      expect(notify.notifyAlways(5)).toBe(true);
      expect(notify.notifyAlways(9)).toBe(false);
      expect(collapse.byId).toEqual({ 5: true });
      expect(pins.byNetwork[1]).toEqual([3, 5, 4]);
    });

    it('keeps the survivor’s own state', () => {
      const collapse = useNicklistCollapseStore();
      const pins = usePinsStore();
      collapse.applyChange(9, true);
      collapse.applyChange(5, false);
      pins.setNetwork(1, [5, 9]);

      collapse.absorbBuffer(9, 5);
      pins.absorbBuffer(9, 5);

      expect(collapse.byId).toEqual({ 5: false });
      expect(pins.byNetwork[1]).toEqual([5]);
    });
  });

  describe('input history', () => {
    it('is held by buffer id, with each line’s reply beside it', () => {
      const history = useInputHistoryStore();
      const reply = { messageId: 3, nick: 'amy', type: 'message', text: 'hi', self: false };
      history.seed(7, ['one', 'two'], [null, reply as never]);
      history.add(7, 'three');
      expect(history.forBuffer(7)).toEqual(['one', 'two', 'three']);
      expect(history.replyAt(7, 1)).toEqual(reply);
      expect(history.replyAt(7, 2)).toBeNull();
      expect(history.forBuffer(8)).toEqual([]);
    });

    it('holds nothing for a buffer whose id is not known yet', () => {
      const history = useInputHistoryStore();
      history.seed(null, ['lost']);
      history.add(undefined, 'lost');
      expect(history.history).toEqual({});
      expect(history.forBuffer(undefined)).toEqual([]);
      expect(history.replyAt(undefined, 0)).toBeNull();
    });

    it('a merge keeps the survivor’s slice, else takes the absorbed buffer’s', () => {
      const history = useInputHistoryStore();
      history.seed(9, ['absorbed']);
      history.absorbBuffer(9, 5);
      expect(history.history).toEqual({ 5: ['absorbed'] });
      history.seed(9, ['again']);
      history.absorbBuffer(9, 5);
      expect(history.history).toEqual({ 5: ['absorbed'] });
    });
  });

  it('a rename changes only the name shown for a notify entry', () => {
    const notify = useChannelNotifyStore();
    notify.applyChange({ bufferId: 7, networkId: 1, target: '#old', notifyAlways: true });
    notify.renameBuffer(7, '#new');
    notify.renameBuffer(8, '#nobody');
    expect(notify.alwaysNotifyChannels).toEqual([{ bufferId: 7, networkId: 1, target: '#new' }]);
  });
});
