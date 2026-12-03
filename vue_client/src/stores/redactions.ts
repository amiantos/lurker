// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Message redaction (#1013): which of the lines we hold were deleted, keyed by
// message id, the way reactions and bookmarks are kept — a row that arrives is
// authoritative for itself (its `redaction`, or none), and a `message-redacted`
// frame marks one live. Rows in the buffers store are never patched; MessageList
// and the history rows ask here when they draw a line.

import { defineStore } from 'pinia';
import { useReactionsStore } from './reactions.js';
import { useHighlightsStore } from './highlights.js';
import { useDraftStore } from './drafts.js';
import type { Redaction } from '../../../shared/redaction.js';

export interface RedactedFrame {
  networkId: number;
  bufferId: number;
  target: string;
  messageId: number;
  by: string;
  reason?: string;
  self: boolean;
  time: string;
  // What the line said (#1593), when the server kept it.
  text?: string;
}

// The Delete prompt (#1591): the line the menu's Delete was chosen on, held
// until the user confirms. The modal is mounted once in each chat view and
// watches `open`, as the react picker is.
export interface DeletePromptState {
  open: boolean;
  messageId: number | null;
  networkId: number | null;
  // Where the REDACT goes: decides whether a reason can go with it.
  target: string;
  nick: string;
  text: string;
}

const NO_PROMPT: DeletePromptState = {
  open: false,
  messageId: null,
  networkId: null,
  target: '',
  nick: '',
  text: '',
};

export const useRedactionsStore = defineStore('redactions', {
  state: () => ({
    byMessage: new Map<number, Redaction>(),
    prompt: { ...NO_PROMPT } as DeletePromptState,
    // Deleted lines the reader has asked to see the words of (#1593), by
    // message id. Here and not in the message list, for the reason opened
    // runs are (composables/expandedRuns): the list is taken down on every
    // trip elsewhere. For the life of the page; not saved, not synced.
    revealed: new Set<number>(),
  }),
  getters: {
    // The deletion on a line, from the frame that marked it live or the row it
    // came in on. The row's own field is the fallback, so a line loaded after
    // its deletion needs no entry here.
    get:
      (state) =>
      (message: { id?: number | string | null; redaction?: Redaction } | null | undefined) => {
        if (!message || message.id == null) return undefined;
        const id = Number(message.id);
        return (Number.isFinite(id) ? state.byMessage.get(id) : undefined) ?? message.redaction;
      },
    // Whether the reader has opened this deleted line.
    isRevealed: (state) => (id: number | string | null | undefined) =>
      id != null && state.revealed.has(Number(id)),
  },
  actions: {
    openPrompt(message: {
      id?: number | string | null;
      networkId?: number | null;
      target?: string | null;
      nick?: string | null;
      text?: string | null;
    }) {
      if (message?.id == null) return;
      this.prompt = {
        open: true,
        messageId: Number(message.id),
        networkId: message.networkId ?? null,
        target: message.target ?? '',
        nick: message.nick ?? '',
        text: message.text ?? '',
      };
    },
    closePrompt() {
      this.prompt = { ...NO_PROMPT };
    },

    toggleRevealed(id: number | string) {
      const key = Number(id);
      if (!Number.isFinite(key)) return;
      if (!this.revealed.delete(key)) this.revealed.add(key);
    },

    noteFromEvents(
      events: Array<{ id?: number | string | null; redaction?: Redaction }>,
      networkId: number | null | undefined,
    ) {
      if (!Array.isArray(events) || networkId == null) return;
      for (const e of events) {
        if (e?.id == null) continue;
        const id = Number(e.id);
        if (!Number.isFinite(id)) continue;
        if (e.redaction) {
          this.byMessage.set(id, e.redaction);
          if (this.prompt.open && this.prompt.messageId === id) this.closePrompt();
        } else this.byMessage.delete(id);
      }
    },

    applyFrame(frame: RedactedFrame) {
      const id = Number(frame.messageId);
      if (!Number.isFinite(id)) return;
      const redaction: Redaction = { by: frame.by, time: frame.time };
      if (frame.reason) redaction.reason = frame.reason;
      if (frame.text) redaction.text = frame.text;
      this.noteDeleted(id, redaction);
    },

    // The answer to `sync-reactions` names the deletions among the lines the
    // client asked about (`redactions`), for a line deleted while this socket
    // was away. A deletion is for good, so nothing here is ever taken back.
    applySync(frame: { redactions?: Record<string, Redaction> }) {
      for (const [key, redaction] of Object.entries(frame.redactions ?? {})) {
        const id = Number(key);
        if (Number.isFinite(id) && redaction) this.noteDeleted(id, redaction);
      }
    },

    // A line is gone, live: everything that copied its words lets go of them.
    noteDeleted(id: number, redaction: Redaction) {
      this.byMessage.set(id, redaction);
      // The server took the line's reactions down with it; so does the view,
      // and so does the activity feed, whose reaction items quote the line.
      const reactions = useReactionsStore();
      reactions.byMessage.delete(id);
      const feed = useHighlightsStore();
      for (let i = feed.items.length - 1; i >= 0; i--) {
        const it = feed.items[i];
        if (it.kind === 'reaction' && Number(it.id) === id) feed.items.splice(i, 1);
      }
      // A picker open on it, or a reply being written to it: neither can go
      // anywhere now. The draft's words stay; only the reply link goes.
      if (reactions.picker.open && Number(reactions.picker.messageId) === id) {
        reactions.closePicker();
      }
      // Someone else deleted it while the prompt was up.
      if (this.prompt.open && this.prompt.messageId === id) this.closePrompt();
      const drafts = useDraftStore();
      for (const [key, reply] of Object.entries(drafts.replies)) {
        if (reply && Number(reply.messageId) === id) drafts.setReplyForKey(key, null);
      }
    },
  },
});
