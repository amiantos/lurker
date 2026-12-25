// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { api } from '../api.js';
import type { LiveClient, PushLogRow } from '../utils/pushLog.js';

/** The server's default page; a full page means there may be more. */
const LOG_PAGE = 100;

export interface PushSubscription {
  endpoint: string;
  label: string | null;
  createdAt: string;
}

export const usePushSubscriptionsStore = defineStore('pushSubscriptions', {
  state: () => ({
    subscriptions: [] as PushSubscription[],
    loaded: false,
    loading: false,
    error: '',
    log: [] as PushLogRow[],
    logLoaded: false,
    logHasMore: false,
    clients: [] as LiveClient[],
    // Request counters: a refetch can overlap an earlier load, and the older
    // answer must not overwrite the newer.
    logSeq: 0,
    clientsSeq: 0,
  }),
  actions: {
    async fetchLog() {
      const seq = ++this.logSeq;
      const { log } = await api('/api/push/log');
      if (seq !== this.logSeq) return;
      this.log = log || [];
      this.logLoaded = true;
      this.logHasMore = this.log.length >= LOG_PAGE;
    },
    async fetchOlderLog() {
      const last = this.log.at(-1);
      if (!last) return;
      const seq = ++this.logSeq;
      const { log } = await api(`/api/push/log?before=${last.id}`);
      if (seq !== this.logSeq) return;
      const older: PushLogRow[] = log || [];
      this.log = [...this.log, ...older];
      this.logHasMore = older.length >= LOG_PAGE;
    },
    async fetchClients() {
      const seq = ++this.clientsSeq;
      const { clients } = await api('/api/push/clients');
      if (seq !== this.clientsSeq) return;
      this.clients = clients || [];
    },
    /** Pushes to every device, skipping the gates. */
    async sendTest(): Promise<{
      sent: number;
      dropped: number;
      devices: number;
      disabled: number;
    }> {
      return api('/api/push/test', { method: 'POST' });
    },
    async fetchAll() {
      if (this.loading) return;
      this.loading = true;
      this.error = '';
      try {
        const { subscriptions } = await api('/api/push/subscriptions');
        this.subscriptions = subscriptions || [];
        this.loaded = true;
      } catch (e: any) {
        this.error = e.message || 'failed to load subscriptions';
        throw e;
      } finally {
        this.loading = false;
      }
    },
    async removeByEndpoint(endpoint: string) {
      await api('/api/push/subscriptions', { method: 'DELETE', body: { endpoint } });
      this.subscriptions = this.subscriptions.filter((s) => s.endpoint !== endpoint);
    },
  },
});
