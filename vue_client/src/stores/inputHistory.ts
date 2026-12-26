// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import type { PendingReply } from './replies.js';

// Mirrors the most recent slice the server ships on snapshot, plus optimistic
// appends on submit.
// Keyed by buffer id, never by name: the server's spelling of a buffer is not
// always the open buffer's. A buffer whose id is not known yet has no history.
export const useInputHistoryStore = defineStore('inputHistory', {
  state: () => ({
    history: {} as Record<number, string[]>,
    // Index-aligned with `history`; absent for a buffer with no replies.
    replies: {} as Record<number, Array<PendingReply | null>>,
  }),
  getters: {
    forBuffer: (state) => (bufferId: number | null | undefined) =>
      (bufferId != null && state.history[bufferId]) || [],
    replyAt:
      (state) =>
      (bufferId: number | null | undefined, index: number): PendingReply | null =>
        (bufferId != null && state.replies[bufferId]?.[index]) || null,
  },
  actions: {
    seed(
      bufferId: number | null | undefined,
      entries: string[],
      replies?: Array<PendingReply | null>,
    ) {
      if (typeof bufferId !== 'number' || !Array.isArray(entries)) return;
      this.history[bufferId] = entries.slice();
      if (replies?.some(Boolean)) this.replies[bufferId] = replies.slice(0, entries.length);
      else delete this.replies[bufferId];
    },
    add(bufferId: number | null | undefined, text: string, reply: PendingReply | null = null) {
      if (typeof bufferId !== 'number' || !text) return;
      const arr = this.history[bufferId] || [];
      this.history[bufferId] = [...arr, text];
      const replies = this.replies[bufferId];
      if (reply || replies) {
        const aligned = replies ?? Array.from({ length: arr.length }, () => null);
        this.replies[bufferId] = [...aligned, reply];
      }
    },
    // The slice is re-seeded when the buffer is next opened.
    closeBuffer(bufferId: number) {
      delete this.history[bufferId];
      delete this.replies[bufferId];
    },
    // A merge: the survivor's slice wins; the server's merged one re-seeds on
    // next open.
    absorbBuffer(absorbedId: number, survivorId: number) {
      if (!this.history[survivorId] && this.history[absorbedId]) {
        this.history[survivorId] = this.history[absorbedId];
        if (this.replies[absorbedId]) this.replies[survivorId] = this.replies[absorbedId];
      }
      this.closeBuffer(absorbedId);
    },
  },
});
