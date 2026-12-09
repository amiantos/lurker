// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { api } from '../api.js';

// Mirror of the user's current/most-recent data-export job. Seeded from
// GET /api/exports/latest when the data settings pane mounts, kept live by the
// `export` WebSocket events the server fans out as the background build
// progresses. One job of each kind per user at a time (the .lurk archive, and
// chat logs as text, #1335), so a slot per kind is enough.
export interface ClientExportJob {
  id: number;
  status: 'pending' | 'running' | 'done' | 'error';
  // Absent from a server older than log exports, where every job is the .lurk.
  kind?: 'account' | 'logs';
  // A logs job: what it covers, and that named for the reader.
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

// Whether `next` is news about the job in a slot. Not an update for an older
// job than the one tracked (a late progress frame after a rebuild), and not an
// older word on the same one: the reply to the request that started a small
// export can land after the frame that says it is done.
function supersedes(next: ClientExportJob | null, held: ClientExportJob | null): boolean {
  if (!next || !held) return true;
  if (next.id !== held.id) return next.id > held.id;
  if (!inFlight(held)) return !inFlight(next);
  return !inFlight(next) || next.processed >= held.processed;
}

export const useDataExportStore = defineStore('dataExport', {
  state: () => ({
    job: null as ClientExportJob | null,
    // The chat-log export, kept by `log-export` frames.
    logJob: null as ClientExportJob | null,
  }),
  actions: {
    apply(job: ClientExportJob | null) {
      if (supersedes(job, this.job)) this.job = job;
    },
    applyLogs(job: ClientExportJob | null) {
      if (supersedes(job, this.logJob)) this.logJob = job;
    },
    // Ask again about a job that was building when the socket went away: the
    // frame that said how it ended (or the restart that ended it) reached
    // nobody. Called on every snapshot; a request only while one is in flight.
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
