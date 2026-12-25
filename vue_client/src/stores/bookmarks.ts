// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { api } from '../api.js';
import { socketSend } from '../composables/useSocket.js';

// `ids` caches the bookmarked ids seen so far (each message row carries a
// `bookmarked` flag), not everything the account owns, so no count can come
// from it. `items` is the paginated list the modal lazy-loads; a save marks it
// stale because the echo carries no row to insert.
const PAGE_SIZE = 50;

// The same row shape highlights and search return, so one HistoryMessageRow renders all three.
export interface BookmarkMessage {
  id: number;
  networkId: number;
  target: string;
  nick: string;
  text?: string;
  time?: string;
  networkName?: string;
  // Sender hostmask, when known; drives client-side ignore filtering.
  userhost?: string | null;
  [key: string]: unknown;
}

export const useBookmarksStore = defineStore('bookmarks', {
  state: () => ({
    ids: new Set<number>(),
    items: [] as BookmarkMessage[],
    nextBefore: null as number | null,
    loading: false,
    error: '',
    listDirty: true,
  }),
  getters: {
    hasMore: (state) => state.nextBefore != null,
    isSaved: (state) => (messageId: number | string) => state.ids.has(Number(messageId)),
  },
  actions: {
    // Each row is authoritative for itself: the server omits `bookmarked` when
    // false, so a row without it clears the id. Adding only would miss an unsave
    // made elsewhere while this tab was disconnected. Ids the page does not mention
    // are left alone. `networkId` gates it because the system buffer's rows
    // come from another table with overlapping ids and never carry the flag.
    noteFromEvents(
      events: Array<{ id?: number | string | null; bookmarked?: boolean }>,
      networkId: number | null | undefined,
    ) {
      if (!Array.isArray(events) || networkId == null) return;
      for (const e of events) {
        if (e?.id == null) continue;
        const n = Number(e.id);
        if (!Number.isFinite(n)) continue;
        if (e.bookmarked) this.ids.add(n);
        else this.ids.delete(n);
      }
    },

    // Saves made elsewhere during a disconnect are not replayed, so the list
    // refetches on next open. The backlog frames reconcile the id set.
    markListStale() {
      this.listDirty = true;
    },
    applyUpdate({ messageId, saved }: { messageId: number | string; saved: boolean }) {
      const id = Number(messageId);
      if (!Number.isFinite(id)) return;
      if (saved) {
        if (!this.ids.has(id)) {
          this.ids.add(id);
          this.listDirty = true;
        }
      } else {
        if (this.ids.delete(id)) {
          const idx = this.items.findIndex((m) => m.id === id);
          if (idx >= 0) this.items.splice(idx, 1);
        }
      }
    },
    toggle(message: { id?: number | string | null }) {
      if (!message || message.id == null) return;
      this.setSaved(message, !this.ids.has(Number(message.id)));
    },
    // Explicit rather than a toggle, so a menu does what its label said when it opened (#1136).
    setSaved(message: { id?: number | string | null }, saved: boolean) {
      if (!message || message.id == null) return;
      const id = Number(message.id);
      if (!Number.isFinite(id)) return;
      socketSend({ type: saved ? 'set-bookmark' : 'unset-bookmark', messageId: id });
    },
    // The REST rows carry no `bookmarked` flag: every row in the list is saved.
    noteFromList(items: Array<{ id?: number | string | null }>) {
      for (const m of items || []) {
        if (m?.id == null) continue;
        const n = Number(m.id);
        if (Number.isFinite(n)) this.ids.add(n);
      }
    },
    remove(messageId: number | string) {
      const id = Number(messageId);
      if (!Number.isFinite(id)) return;
      socketSend({ type: 'unset-bookmark', messageId: id });
    },
    async loadInitial() {
      this.loading = true;
      this.error = '';
      try {
        const { items, nextBefore } = await api(`/api/bookmarks?limit=${PAGE_SIZE}`);
        this.items = items || [];
        this.nextBefore = nextBefore ?? null;
        this.listDirty = false;
        this.noteFromList(this.items);
      } catch (e: any) {
        this.error = e.message || 'failed to load bookmarks';
      } finally {
        this.loading = false;
      }
    },
    async loadMore() {
      if (this.loading || this.nextBefore == null) return;
      this.loading = true;
      this.error = '';
      try {
        const { items, nextBefore } = await api(
          `/api/bookmarks?limit=${PAGE_SIZE}&before=${this.nextBefore}`,
        );
        this.items = this.items.concat(items || []);
        this.nextBefore = nextBefore ?? null;
        this.noteFromList(items || []);
      } catch (e: any) {
        this.error = e.message || 'failed to load more bookmarks';
      } finally {
        this.loading = false;
      }
    },
    async ensureLoaded() {
      if (this.listDirty || this.items.length === 0) {
        await this.loadInitial();
      }
    },
  },
});
