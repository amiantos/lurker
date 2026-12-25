// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { api } from '../api.js';
import { useNetworksStore } from './networks.js';
import { parseSearchQuery } from '../utils/searchQuery.js';

const PAGE_SIZE = 50;

// A highlight, or a reaction to one of the user's lines. `id` is always the
// line's; `time` is the reaction's for a reaction.
// A type alias, not an interface, so it is assignable to HistoryMessage's
// index-signatured row shape.
export type ActivityItem = {
  kind: 'highlight' | 'reaction';
  id: number;
  networkId: number;
  target: string;
  // The line's buffer, which may have been renamed since `target` was stored.
  bufferId?: number | null;
  // The sender of a highlight; whoever reacted, for a reaction.
  nick: string;
  text?: string;
  time?: string;
  networkName?: string;
  // For client-side ignore filtering.
  userhost?: string | null;
  // Reactions only.
  reactionId?: number;
  value?: string;
};

// Opaque: handed back to the server as is.
interface ActivityCursor {
  beforeMessage?: number;
  beforeReaction?: number;
}

// The activity modal's feed: highlights and reactions, merged by the server.
export const useHighlightsStore = defineStore('highlights', {
  state: () => ({
    query: '',
    items: [] as ActivityItem[],
    // null once there is nothing older.
    next: null as ActivityCursor | null,
    loading: false,
    error: '',
    // Bumped by each fresh load; a response carrying a stale token is dropped.
    token: 0,
    // URL of the last fresh load; null until the first.
    lastUrl: null as string | null,
  }),
  getters: {
    hasMore: (state) => state.next != null,
  },
  actions: {
    setQuery(raw: string) {
      this.query = raw;
    },
    buildUrl(cursor: ActivityCursor | null): string {
      const params = new URLSearchParams();
      params.set('limit', String(PAGE_SIZE));
      const parsed = parseSearchQuery(this.query);
      if (parsed.query) params.set('q', parsed.query);
      // `from:` may repeat; the server OR-matches the nicks.
      for (const nick of parsed.from) params.append('nick', nick);
      if (parsed.in) params.set('target', parsed.in);
      if (parsed.on) {
        const networks = useNetworksStore();
        const match = networks.networks.find(
          (n) => n.name.toLowerCase() === parsed.on.toLowerCase(),
        );
        if (match) params.set('networkId', String(match.id));
      }
      if (cursor?.beforeMessage) params.set('beforeMessage', String(cursor.beforeMessage));
      if (cursor?.beforeReaction) params.set('beforeReaction', String(cursor.beforeReaction));
      return `/api/activity?${params.toString()}`;
    },
    // `skipIfSameFilter` is for debounced typing, where an edit can parse to
    // the same filter. Mount-time loads must not pass it: the feed is live, so
    // the same filter can have new rows.
    async loadInitial(skipIfSameFilter = false) {
      const url = this.buildUrl(null);
      if (skipIfSameFilter && !this.error && url === this.lastUrl) return;
      this.lastUrl = url;
      const token = (this.token += 1);
      this.items = [];
      this.next = null;
      this.error = '';
      this.loading = true;
      try {
        const { items, next } = await api(url);
        if (token !== this.token) return;
        this.items = items || [];
        this.next = next ?? null;
      } catch (e: any) {
        if (token !== this.token) return;
        this.error = e.message || 'failed to load activity';
      } finally {
        if (token === this.token) this.loading = false;
      }
    },
    async loadMore() {
      if (this.loading || this.next == null) return;
      const token = this.token;
      this.loading = true;
      this.error = '';
      try {
        const { items, next } = await api(this.buildUrl(this.next));
        if (token !== this.token) return;
        this.items = this.items.concat(items || []);
        this.next = next ?? null;
      } catch (e: any) {
        if (token !== this.token) return;
        this.error = e.message || 'failed to load more activity';
      } finally {
        if (token === this.token) this.loading = false;
      }
    },
  },
});
