// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';

// View of the server-owned channel list cache: the latest search page plus refresh progress.

export interface ChanlistRow {
  channel: string;
  num_users: number;
  topic: string;
}

export interface ChanlistNetworkState {
  fetchedAt: string | null;
  inProgress: boolean;
  totalCount: number;
  query: string;
  sortBy: string;
  sortDir: string;
  rows: ChanlistRow[];
  total: number;
  offset: number;
  loading: boolean;
  // (query, sortBy, sortDir) snapshot of the latest request; a result tagged
  // otherwise has been superseded and is dropped.
  requestKey: string;
}

export const useChanlistStore = defineStore('chanlist', {
  state: () => ({
    byNetwork: {} as Record<number | string, ChanlistNetworkState>,
  }),
  getters: {
    forNetwork: (state) => (networkId: number | string) => state.byNetwork[networkId] || null,
  },
  actions: {
    ensure(networkId: number | string) {
      if (!this.byNetwork[networkId]) {
        this.byNetwork[networkId] = {
          fetchedAt: null,
          inProgress: false,
          totalCount: 0,
          query: '',
          sortBy: 'users',
          sortDir: 'desc',
          rows: [],
          total: 0,
          offset: 0,
          loading: false,
          requestKey: '',
        };
      }
      return this.byNetwork[networkId];
    },
    setQuery(networkId: number | string, query: string) {
      const s = this.ensure(networkId);
      s.query = query;
    },
    setSort(networkId: number | string, sortBy: string, sortDir: string) {
      const s = this.ensure(networkId);
      s.sortBy = sortBy;
      s.sortDir = sortDir;
    },
    setLoading(networkId: number | string, loading: boolean, requestKey?: string | null) {
      const s = this.ensure(networkId);
      s.loading = loading;
      if (requestKey != null) s.requestKey = requestKey;
    },
    applyResult(payload: any) {
      const s = this.ensure(payload.networkId);
      const k = resultKey(payload);
      if (k !== s.requestKey) return;
      // Appended batches can overlap when a refresh arrives mid-pagination.
      if (payload.offset === 0) {
        s.rows = payload.rows;
      } else {
        const seen = new Set(s.rows.map((r: ChanlistRow) => r.channel));
        for (const r of payload.rows) {
          if (!seen.has(r.channel)) s.rows.push(r);
        }
      }
      s.offset = payload.offset;
      s.total = payload.total;
      s.fetchedAt = payload.fetchedAt;
      s.inProgress = payload.inProgress;
      s.totalCount = payload.totalCount;
      s.loading = false;
    },
    applyState(payload: any) {
      const s = this.ensure(payload.networkId);
      s.fetchedAt = payload.fetchedAt ?? s.fetchedAt;
      s.inProgress = !!payload.inProgress;
      if (typeof payload.totalCount === 'number') s.totalCount = payload.totalCount;
    },
    applyProgress(networkId: number | string, total: number) {
      const s = this.ensure(networkId);
      s.inProgress = true;
      if (typeof total === 'number') s.totalCount = total;
    },
    applyEnd(networkId: number | string, total: number) {
      const s = this.ensure(networkId);
      s.inProgress = false;
      if (typeof total === 'number') s.totalCount = total;
      // fetchedAt arrives with the next search result, which the modal requests on chanlist-end.
    },
    applyStart(networkId: number | string) {
      const s = this.ensure(networkId);
      s.inProgress = true;
      s.totalCount = 0;
      s.fetchedAt = null;
    },
  },
});

// Offset is excluded: pagination continues a request.
export function resultKey({
  query,
  sortBy,
  sortDir,
}: {
  query: string;
  sortBy: string;
  sortDir: string;
}) {
  return `${query}\x00${sortBy}\x00${sortDir}`;
}
