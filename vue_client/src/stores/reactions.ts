// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { useHighlightsStore } from './highlights.js';
import { useBuffersStore } from './buffers.js';
import { tagSupport, useNetworksStore } from './networks.js';
import type { MessageReaction } from '../../../shared/reactions.js';

// IRCv3 reactions by message id, kept beside the message rows: the buffers
// store swaps whole slices and never patches a row in place.

export interface ReactionGroup {
  value: string;
  nicks: string[];
  mine: boolean;
}

export interface ReactionFrame {
  networkId: number;
  bufferId: number;
  target: string;
  messageId: number;
  nick: string;
  value: string;
  self: boolean;
  remove: boolean;
  toSelf: boolean;
  time: string;
}

const sameNick = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// SYNC_MAX_IDS matches the server's MAX_REACTION_SYNC_IDS; the server ignores ids past it.
const SYNC_PER_BUFFER = 200;
const SYNC_MAX_IDS = 5000;

export const useReactionsStore = defineStore('reactions', {
  state: () => ({
    byMessage: new Map<number, MessageReaction[]>(),
    picker: {
      open: false,
      messageId: null as number | null,
      networkId: null as number | null,
      nick: '',
      text: '',
    },
  }),
  getters: {
    // Grouped by value, first-reacted first.
    groupsFor:
      (state) =>
      (messageId: number | string | null | undefined): ReactionGroup[] => {
        if (messageId == null) return [];
        const list = state.byMessage.get(Number(messageId));
        if (!list || list.length === 0) return [];
        const groups: ReactionGroup[] = [];
        for (const r of list) {
          let g = groups.find((x) => x.value === r.value);
          if (!g) {
            g = { value: r.value, nicks: [], mine: false };
            groups.push(g);
          }
          g.nicks.push(r.nick);
          if (r.self) g.mine = true;
        }
        return groups;
      },
  },
  actions: {
    // Each row is authoritative for itself: no `reactions` means none stand on
    // it. Skipped for the system buffer, whose ids are a separate, overlapping
    // sequence.
    noteFromEvents(
      events: Array<{ id?: number | string | null; reactions?: MessageReaction[] }>,
      networkId: number | null | undefined,
    ) {
      if (!Array.isArray(events) || networkId == null) return;
      for (const e of events) {
        if (e?.id == null) continue;
        const id = Number(e.id);
        if (!Number.isFinite(id)) continue;
        if (Array.isArray(e.reactions) && e.reactions.length) this.byMessage.set(id, e.reactions);
        else this.byMessage.delete(id);
      }
    },

    applyFrame(frame: ReactionFrame) {
      const id = Number(frame.messageId);
      if (!Number.isFinite(id)) return;
      const current = this.byMessage.get(id) ?? [];
      const same = (r: MessageReaction) => r.value === frame.value && sameNick(r.nick, frame.nick);
      if (frame.remove) {
        // The user's own goes by `self`, not nick: it may have been made under
        // an older nick.
        const list = current.filter((r) =>
          frame.self ? !(r.self && r.value === frame.value) : !same(r),
        );
        if (list.length) this.byMessage.set(id, list);
        else this.byMessage.delete(id);
      } else if (!current.some(same)) {
        this.byMessage.set(id, [
          ...current,
          { nick: frame.nick, value: frame.value, self: frame.self },
        ]);
      }

      // Only a removal is spliced out of the activity feed; an addition waits
      // for the next load, since the frame does not carry the line's text.
      if (frame.toSelf && !frame.self && frame.remove) {
        const feed = useHighlightsStore();
        const idx = feed.items.findIndex(
          (it) =>
            it.kind === 'reaction' &&
            it.id === id &&
            it.value === frame.value &&
            sameNick(it.nick, frame.nick),
        );
        if (idx >= 0) feed.items.splice(idx, 1);
      }
    },

    // After a resume, which ships only new rows: a react/unreact on an
    // already-loaded line while the socket was away would otherwise never land.
    resync() {
      const buffers = useBuffersStore();
      const ids: number[] = [];
      for (const buf of Object.values(buffers.buffers)) {
        if (buf.networkId == null) continue; // system lines: their own id space
        const msgs = buf.messages;
        for (let i = msgs.length - 1, n = 0; i >= 0 && n < SYNC_PER_BUFFER; i--) {
          const id = Number(msgs[i]?.id);
          if (!Number.isFinite(id)) continue;
          ids.push(id);
          n += 1;
        }
        if (ids.length >= SYNC_MAX_IDS) break;
      }
      if (ids.length)
        socketSend({ type: 'sync-reactions', messageIds: ids.slice(0, SYNC_MAX_IDS) });
    },

    // Every id asked about is authoritative, present or not.
    applySync(frame: { messageIds: number[]; reactions: Record<string, MessageReaction[]> }) {
      for (const id of frame.messageIds ?? []) {
        const list = frame.reactions?.[String(id)];
        if (Array.isArray(list) && list.length) this.byMessage.set(id, list);
        else this.byMessage.delete(id);
      }
    },

    // Removing a reaction needs +draft/unreact, which a network can deny while
    // still allowing +draft/react (irc.so, #1101).
    canToggle(messageId: number | string, value: string, networkId: number | null | undefined) {
      if (networkId == null) return false;
      const support = tagSupport(useNetworksStore().states[networkId]);
      return this.isMine(messageId, value) ? support.unreact : support.react;
    },

    isMine(messageId: number | string, value: string) {
      const id = Number(messageId);
      return (this.byMessage.get(id) ?? []).some((r) => r.self && r.value === value);
    },

    // Not optimistic: the server's echo is what shows the reaction.
    toggle(messageId: number | string, value: string, networkId: number | null | undefined) {
      const id = Number(messageId);
      if (!Number.isFinite(id) || !this.canToggle(id, value, networkId)) return false;
      return socketSend({
        type: 'react',
        messageId: id,
        value,
        remove: this.isMine(id, value),
      });
    },

    openPicker(message: {
      id?: number | string | null;
      networkId?: number | null;
      nick?: string | null;
      text?: string | null;
    }) {
      if (message?.id == null || message.networkId == null) return;
      this.picker = {
        open: true,
        messageId: Number(message.id),
        networkId: message.networkId,
        nick: message.nick ?? '',
        text: message.text ?? '',
      };
    },
    closePicker() {
      this.picker = { open: false, messageId: null, networkId: null, nick: '', text: '' };
    },
  },
});
