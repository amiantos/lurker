// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import type { PendingReply } from './replies.js';

function key(networkId: number | string, target: string) {
  return `${networkId}::${target}`;
}

// Mirrors the most recent slice the server ships on snapshot, plus optimistic
// appends on submit.
export const useInputHistoryStore = defineStore('inputHistory', {
  state: () => ({
    history: {} as Record<string, string[]>,
    // Index-aligned with `history`; absent for a buffer with no replies.
    replies: {} as Record<string, Array<PendingReply | null>>,
  }),
  getters: {
    forBuffer: (state) => (networkId: number | string, target: string) =>
      state.history[key(networkId, target)] || [],
    replyAt:
      (state) =>
      (networkId: number | string, target: string, index: number): PendingReply | null =>
        state.replies[key(networkId, target)]?.[index] ?? null,
  },
  actions: {
    seed(
      networkId: number | string,
      target: string,
      entries: string[],
      replies?: Array<PendingReply | null>,
    ) {
      if (!Array.isArray(entries)) return;
      const k = key(networkId, target);
      this.history[k] = entries.slice();
      if (replies?.some(Boolean)) this.replies[k] = replies.slice(0, entries.length);
      else delete this.replies[k];
    },
    add(
      networkId: number | string,
      target: string,
      text: string,
      reply: PendingReply | null = null,
    ) {
      if (!text) return;
      const k = key(networkId, target);
      const arr = this.history[k] || [];
      this.history[k] = [...arr, text];
      const replies = this.replies[k];
      if (reply || replies) {
        const aligned = replies ?? Array.from({ length: arr.length }, () => null);
        this.replies[k] = [...aligned, reply];
      }
    },
    drop(networkId: number | string, target: string) {
      delete this.history[key(networkId, target)];
      delete this.replies[key(networkId, target)];
    },
    dropBuffer(networkId: number | string | null, target: string) {
      if (networkId == null) return;
      this.drop(networkId, target);
    },
    rekeyBuffer(networkId: number | string | null, from: string, to: string) {
      if (networkId == null) return;
      const fromKey = key(networkId, from);
      const toKey = key(networkId, to);
      if (!this.history[fromKey]) return;
      // Destination wins on a merge collision; the server's merged slice
      // re-seeds on next open.
      if (!this.history[toKey]) {
        this.history[toKey] = this.history[fromKey];
        if (this.replies[fromKey]) this.replies[toKey] = this.replies[fromKey];
      }
      delete this.history[fromKey];
      delete this.replies[fromKey];
    },
  },
});
