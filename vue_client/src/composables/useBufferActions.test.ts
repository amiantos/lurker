// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('./useSocket.js', () => ({
  socketSend: vi.fn<(payload: unknown) => boolean>(() => true),
}));

import { useBufferActions } from './useBufferActions.js';
import { useChannelModal } from './useChannelModal.js';
import { useContextMenu } from './useContextMenu.js';
import { socketSend } from './useSocket.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useCategoriesStore } from '../stores/categories.js';
import { useNetworksStore } from '../stores/networks.js';
import { useConfigStore } from '../stores/config.js';
import { useDccStore } from '../stores/dcc.js';

// Seeded the way production seeds it: the buffer exists, then a channel-joined /
// channel-parted frame (or the snapshot's live `joined`) sets the flag.
function channel(target: string, joined: boolean): void {
  const buffers = useBuffersStore();
  buffers.ensure(1, target);
  buffers.setJoined(1, target, joined);
}

function networkState(state: string): void {
  useNetworksStore().states[1] = { networkId: 1, channels: [], state };
}

describe('useBufferActions', () => {
  // Custom categories (#1531): flat rows, one per category.
  describe('Category', () => {
    const block = (target: string) => {
      const items = useBufferActions().buildItems({ networkId: 1, target });
      const from = items.findIndex((i) => i.heading === 'Category');
      const rest = items.slice(from + 1);
      const end = rest.findIndex((i) => i.divider || i.heading);
      return rest.slice(0, end === -1 ? undefined : end);
    };
    const sentLast = () => vi.mocked(socketSend).mock.calls.at(-1)?.[0];

    it.each(['#lurker', '&local', 'alice'])('files %s in a category, or a new one', (target) => {
      networkState('connected');
      useBuffersStore().ensure(1, target);
      useCategoriesStore().apply([
        { id: 3, name: 'Work', collapsed: false, buffers: [] },
        { id: 5, name: 'Play', collapsed: false, buffers: [] },
      ]);
      const items = block(target);
      expect(items.map((i) => i.label)).toEqual(['Work', 'Play', 'New Category…']);
      items[1].onClick?.();
      expect(sentLast()).toMatchObject({
        type: 'set-buffer-category',
        networkId: 1,
        target,
        categoryId: 5,
      });
      items[2].onClick?.();
      expect(useCategoriesStore().editor).toEqual({
        open: true,
        renameId: null,
        place: { networkId: 1, target },
      });
    });

    it('marks the one it is in, and offers the way out', () => {
      networkState('connected');
      channel('#lurker', true);
      useCategoriesStore().apply([
        {
          id: 3,
          name: 'Work',
          collapsed: false,
          buffers: [{ networkId: 1, target: '#Lurker', bufferId: 1 }],
        },
        { id: 5, name: 'Play', collapsed: false, buffers: [] },
      ]);
      const items = block('#lurker');
      expect(items.map((i) => [i.label, !!i.disabled])).toEqual([
        ['Work', true],
        ['Play', false],
        ['New Category…', false],
        ['Remove from Work', false],
      ]);
      items[3].onClick?.();
      expect(sentLast()).toMatchObject({
        type: 'set-buffer-category',
        target: '#lurker',
        categoryId: null,
      });
    });

    it('offers only New Category… when there are none', () => {
      networkState('connected');
      channel('#lurker', true);
      expect(block('#lurker').map((i) => i.label)).toEqual(['New Category…']);
    });
  });

  beforeEach(() => {
    setActivePinia(createPinia());
    // The context menu is a module-level singleton — reset between cases.
    useContextMenu().close();
    vi.mocked(socketSend).mockClear();
  });

  describe('Join Channel', () => {
    // Every channel sigil, not just '#'.
    it.each(['#lurker', '&local', '+modeless', '!12345safe'])(
      'leads the menu of a parted %s and sends a JOIN for it',
      (target) => {
        networkState('connected');
        channel(target, false);
        const items = useBufferActions().buildItems({ networkId: 1, target });
        expect(items[0]).toMatchObject({ label: 'Join Channel', disabled: false });
        expect(items[1]).toEqual({ divider: true });
        items[0].onClick?.();
        expect(socketSend).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'join', networkId: 1, channel: target }),
        );
      },
    );

    it('is not offered on a joined channel', () => {
      networkState('connected');
      channel('#lurker', true);
      const items = useBufferActions().buildItems({ networkId: 1, target: '#lurker' });
      expect(items.map((i) => i.label)).not.toContain('Join Channel');
    });

    it('resolves the buffer case-insensitively', () => {
      networkState('connected');
      channel('#Lurker', false);
      const items = useBufferActions().buildItems({ networkId: 1, target: '#lurker' });
      expect(items[0]?.label).toBe('Join Channel');
    });

    it('is disabled while the network is not connected', () => {
      // A dropped network parts every channel, so the rows all carry the item
      // through a reconnect — there is no socket to send the JOIN on yet.
      networkState('reconnecting');
      channel('#lurker', false);
      const items = useBufferActions().buildItems({ networkId: 1, target: '#lurker' });
      expect(items[0]).toMatchObject({ label: 'Join Channel', disabled: true });
    });
  });

  describe('Channel Settings…', () => {
    afterEach(() => useChannelModal().close());

    it("opens the modal for the menu's channel, not whichever is on screen", () => {
      networkState('connected');
      channel('#elsewhere', true);
      const item = useBufferActions()
        .buildItems({ networkId: 1, target: '#elsewhere' })
        .find((i) => i.label === 'Channel Settings…');
      item!.onClick?.();
      expect(useChannelModal().current.value).toEqual({ networkId: 1, target: '#elsewhere' });
    });

    it('is not offered for a DM', () => {
      networkState('connected');
      const items = useBufferActions().buildItems({ networkId: 1, target: 'alice' });
      expect(items.map((i) => i.label)).not.toContain('Channel Settings…');
    });
  });

  describe('Send File (DCC)…', () => {
    function grant(send: boolean): void {
      useConfigStore().features.dcc = true;
      useDccStore().account = { chat: false, receive: true, send };
    }
    const sendItem = (target: string) =>
      useBufferActions()
        .buildItems({ networkId: 1, target })
        .find((i) => i.label === 'Send File (DCC)…');

    it("opens the DCC window picking a file for a DM's peer, or a DCC chat's", () => {
      grant(true);
      sendItem('alice')!.onClick?.();
      expect(useDccStore().pick).toMatchObject({ networkId: 1, nick: 'alice' });
      sendItem('=bob')!.onClick?.();
      expect(useDccStore().pick).toMatchObject({ networkId: 1, nick: 'bob' });
    });

    it('is not offered without the send grant, or for a channel', () => {
      grant(false);
      expect(sendItem('alice')).toBeUndefined();
      grant(true);
      expect(sendItem('#lurker')).toBeUndefined();
    });

    // The secure entry (#1157) picks the same way, for an SSEND.
    it('has a secure twin that picks a file for an SSEND', () => {
      grant(true);
      useBufferActions()
        .buildItems({ networkId: 1, target: 'alice' })
        .find((i) => i.label === 'Secure Send File (DCC)…')!
        .onClick?.();
      expect(useDccStore().pick).toMatchObject({ networkId: 1, nick: 'alice', secure: true });
    });

    // A DM with yourself has nobody to offer to: the server ignores its own
    // offer and a listener would wait on nobody (Codex, #1157 follow-up).
    it('is not offered on a DM with yourself', () => {
      useConfigStore().features.dcc = true;
      useDccStore().account = { chat: true, receive: true, send: true };
      useNetworksStore().states[1] = { networkId: 1, channels: [], state: 'connected', nick: 'Me' };
      const labels = useBufferActions()
        .buildItems({ networkId: 1, target: 'me' })
        .map((i) => i.label ?? i.heading);
      expect(labels.filter((l) => l?.includes('DCC'))).toEqual([]);
      expect(sendItem('alice')).toBeDefined();
    });

    // The chat pair rides the same menu, on the chat grant (#1157).
    it('offers a DCC chat, plain and secure, on the chat grant', () => {
      useConfigStore().features.dcc = true;
      useDccStore().account = { chat: true, receive: true, send: false };
      const labels = useBufferActions()
        .buildItems({ networkId: 1, target: 'alice' })
        .map((i) => i.label);
      expect(labels).toContain('Chat (DCC)');
      expect(labels).toContain('Secure Chat (DCC)');
      expect(labels).not.toContain('Send File (DCC)…');
    });
  });
});
