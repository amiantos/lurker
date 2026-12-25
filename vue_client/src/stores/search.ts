// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { api } from '../api.js';
import { useNetworksStore } from './networks.js';
import { parseSearchQuery } from '../utils/searchQuery.js';

const PAGE_SIZE = 50;

// Rows are full decorated events; only the fields the UI reads are typed.
export interface SearchResult {
  id: number;
  networkId: number;
  target: string;
  nick: string;
  text?: string;
  time?: string;
  networkName?: string;
  // Sender hostmask, when known; used for client-side ignore filtering.
  userhost?: string | null;
}

// Aborting cancels a superseded search server-side (it checks req.destroyed).
// Module-level because an AbortController does not belong in reactive state.
let inflight: AbortController | null = null;

// Full-text message search over GET /api/search (#676). The reference
// implementation that docs/MIGRATION_2_7.md points clients at.
export const useSearchStore = defineStore('search', {
  state: () => ({
    query: '', // Raw input, including the from:/in:/on: syntax.
    results: [] as SearchResult[],
    nextBefore: null as number | null, // Message id cursor for the next page.
    loading: false,
    error: '',
    // Bumped by each fresh search; a response whose token was superseded is
    // dropped. Pagination reuses the current token.
    token: 0,
    // True once a search was dispatched: tells "no matches" from "not searched".
    searched: false,
    // URL of the last fresh search. Input changes that parse to the same query
    // keep the standing results; history is immutable, so they are still right.
    lastUrl: null as string | null,
    // The modal's scroll position, kept across close and reopen.
    scrollTop: 0,
  }),
  getters: {
    hasMore: (state) => state.nextBefore != null,
  },
  actions: {
    setQuery(raw: string) {
      this.query = raw;
    },
    // Null when there is nothing to search on: no free text and no filter.
    buildUrl(before: number | null): string | null {
      const parsed = parseSearchQuery(this.query);
      const params = new URLSearchParams();
      params.set('limit', String(PAGE_SIZE));
      if (parsed.query) params.set('q', parsed.query);
      // `from:` may repeat; the server OR-matches every nick.
      for (const nick of parsed.from) params.append('nick', nick);
      if (parsed.in) params.set('target', parsed.in);
      let networkId: number | null = null;
      if (parsed.on) {
        const networks = useNetworksStore();
        const match = networks.networks.find(
          (n) => n.name.toLowerCase() === parsed.on.toLowerCase(),
        );
        if (match) networkId = match.id;
      }
      if (networkId != null) params.set('networkId', String(networkId));
      if (!parsed.query && !parsed.from.length && !parsed.in && networkId == null) {
        return null;
      }
      if (before) params.set('before', String(before));
      return `/api/search?${params.toString()}`;
    },
    async runSearch() {
      const url = this.buildUrl(null);
      // Same effective query as the one on screen. The scoped modal patches
      // `searched` to false for a fresh slate, and an errored search is retried.
      if (url !== null && this.searched && !this.error && url === this.lastUrl) return;
      this.lastUrl = url;
      const token = (this.token += 1);
      inflight?.abort();
      this.results = [];
      this.nextBefore = null;
      this.error = '';
      this.scrollTop = 0;
      if (!url) {
        this.loading = false;
        this.searched = false;
        return;
      }
      const controller = new AbortController();
      inflight = controller;
      this.loading = true;
      this.searched = true;
      try {
        const { items, nextBefore } = await api(url, { signal: controller.signal });
        if (token !== this.token) return;
        this.results = items || [];
        this.nextBefore = nextBefore ?? null;
      } catch (e: any) {
        if (token !== this.token || controller.signal.aborted) return;
        this.error = e.message || 'search failed';
      } finally {
        if (token === this.token) this.loading = false;
      }
    },
    async loadMore() {
      if (this.loading || this.nextBefore == null) return;
      const url = this.buildUrl(this.nextBefore);
      if (!url) return;
      const token = this.token;
      this.loading = true;
      this.error = '';
      try {
        const { items, nextBefore } = await api(url);
        if (token !== this.token) return;
        // Pages can overlap.
        const seen = new Set(this.results.map((r) => r.id));
        for (const r of (items || []) as SearchResult[]) {
          if (!seen.has(r.id)) this.results.push(r);
        }
        this.nextBefore = nextBefore ?? null;
      } catch (e: any) {
        if (token !== this.token) return;
        this.error = e.message || 'search failed';
      } finally {
        if (token === this.token) this.loading = false;
      }
    },
    reset() {
      inflight?.abort();
      this.query = '';
      this.results = [];
      this.nextBefore = null;
      this.loading = false;
      this.error = '';
      this.searched = false;
      this.lastUrl = null;
      this.scrollTop = 0;
    },
  },
});
