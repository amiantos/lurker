// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Message redaction (#1013): deleted lines by message id. Rows in the buffers
// store are never patched, so views ask here when they draw a line.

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
  // The line's text (#1593), when the server kept it.
  text?: string;
}

// The line awaiting delete confirmation (#1591).
export interface DeletePromptState {
  open: boolean;
  messageId: number | null;
  networkId: number | null;
  // The REDACT target; decides whether a reason can go with it.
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
    // Deleted lines the reader chose to reveal (#1593). Kept here because the
    // message list unmounts on navigation. Not saved, not synced.
    revealed: new Set<number>(),
  }),
  getters: {
    // The row's own field is the fallback, so a line loaded after its deletion
    // needs no entry here.
    get:
      (state) =>
      (message: { id?: number | string | null; redaction?: Redaction } | null | undefined) => {
        if (!message || message.id == null) return undefined;
        const id = Number(message.id);
        return (Number.isFinite(id) ? state.byMessage.get(id) : undefined) ?? message.redaction;
      },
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

    // The `sync-reactions` answer also names lines deleted while the socket
    // was away. A deletion is permanent, so a sync only ever adds entries.
    applySync(frame: { redactions?: Record<string, Redaction> }) {
      for (const [key, redaction] of Object.entries(frame.redactions ?? {})) {
        const id = Number(key);
        if (Number.isFinite(id) && redaction) this.noteDeleted(id, redaction);
      }
    },

    noteDeleted(id: number, redaction: Redaction) {
      this.byMessage.set(id, redaction);
      // The server drops the line's reactions with it; the activity feed's
      // reaction items quote the line, so they go too.
      const reactions = useReactionsStore();
      reactions.byMessage.delete(id);
      const feed = useHighlightsStore();
      for (let i = feed.items.length - 1; i >= 0; i--) {
        const it = feed.items[i];
        if (it.kind === 'reaction' && Number(it.id) === id) feed.items.splice(i, 1);
      }
      if (reactions.picker.open && Number(reactions.picker.messageId) === id) {
        reactions.closePicker();
      }
      if (this.prompt.open && this.prompt.messageId === id) this.closePrompt();
      const drafts = useDraftStore();
      for (const [key, reply] of Object.entries(drafts.replies)) {
        if (reply && Number(reply.messageId) === id) drafts.setReplyForKey(key, null);
      }
    },
  },
});
