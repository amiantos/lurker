// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { api } from '../api.js';

// The latest data-export job of each kind (.lurk archive; chat logs as text, #1335).
// Only one job per kind runs at a time, so a slot per kind is enough.
export interface ClientExportJob {
  id: number;
  status: 'pending' | 'running' | 'done' | 'error';
  // Absent from a server older than log exports, where every job is the .lurk.
  kind?: 'account' | 'logs';
  // Logs jobs only; scopeLabel is the display name.
  scope?: 'buffer' | 'network' | 'all' | null;
  scopeLabel?: string | null;
  includeMessages: boolean;
  total: number;
  processed: number;
  filename: string | null;
  byteSize: number | null;
  error: string | null;
  createdAt: string | null;
  expiresAt: string | null;
  downloadable: boolean;
}

const inFlight = (job: ClientExportJob | null): boolean =>
  job?.status === 'pending' || job?.status === 'running';

// False for a frame about an older job, or an older state of the same job: the
// reply to the request that started a small export can land after its done frame.
function supersedes(next: ClientExportJob | null, held: ClientExportJob | null): boolean {
  if (!next || !held) return true;
  if (next.id !== held.id) return next.id > held.id;
  if (!inFlight(held)) return !inFlight(next);
  return !inFlight(next) || next.processed >= held.processed;
}

export const useDataExportStore = defineStore('dataExport', {
  state: () => ({
    job: null as ClientExportJob | null,
    logJob: null as ClientExportJob | null,
  }),
  actions: {
    apply(job: ClientExportJob | null) {
      if (supersedes(job, this.job)) this.job = job;
    },
    applyLogs(job: ClientExportJob | null) {
      if (supersedes(job, this.logJob)) this.logJob = job;
    },
    // Re-asks about a job held as in flight when the socket dropped: its final
    // frame, or the restart that ended it, may have been missed.
    async resync() {
      const slots = [
        { held: this.job, url: '/api/exports/latest', apply: this.apply },
        { held: this.logJob, url: '/api/exports/logs/latest', apply: this.applyLogs },
      ];
      for (const { held, url, apply } of slots) {
        if (!inFlight(held)) continue;
        try {
          const res = await api<{ job: ClientExportJob | null }>(url);
          if (res.job) apply(res.job);
        } catch {
          /* the next snapshot asks again */
        }
      }
    },
    clear() {
      this.job = null;
      this.logJob = null;
    },
  },
});
