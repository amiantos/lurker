// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Chat logs as text (#1335), the client half: ask the server for an export,
// and hear how it ended. The build runs on the server and reports on
// `log-export` frames (stores/dataExport); `/export` and Settings › Data both
// start one here.

import { watch } from 'vue';
import { api, type ApiError } from '../api.js';
import { useDataExportStore, type ClientExportJob } from '../stores/dataExport.js';

export type LogExportRequest =
  | { scope: 'buffer'; bufferId: number }
  | { scope: 'network'; networkId: number }
  | { scope: 'all' };

export type LogExportStart =
  | { job: ClientExportJob }
  // One is already being built: that job, which may cover something else.
  | { busy: ClientExportJob }
  // The scope holds no line to write (or is no longer there).
  | { empty: true };

/** Ask for an export. Throws what `api` throws for anything but "nothing there". */
export async function startLogExport(request: LogExportRequest): Promise<LogExportStart> {
  const store = useDataExportStore();
  try {
    const res = await api<{ job: ClientExportJob; alreadyRunning: boolean }>('/api/exports/logs', {
      method: 'POST',
      body: request,
    });
    store.applyLogs(res.job);
    return res.alreadyRunning ? { busy: res.job } : { job: res.job };
  } catch (err) {
    const status = (err as ApiError).status;
    if (status === 404 || status === 409) return { empty: true };
    throw err;
  }
}

/** The job `id` once it is done or has failed, as the frames report it. */
export function logExportSettled(id: number): Promise<ClientExportJob> {
  const store = useDataExportStore();
  return new Promise((resolve) => {
    const stop = watch(
      () => store.logJob,
      (job) => {
        if (!job || job.id < id) return;
        // A newer job in the slot means ours was replaced: it ended.
        if (job.id === id && job.status !== 'done' && job.status !== 'error') return;
        // Not `stop()` inline: with `immediate` the first call runs before
        // `watch` has returned it.
        queueMicrotask(() => stop());
        resolve(job);
      },
      { immediate: true },
    );
  });
}

export function exportDownloadUrl(id: number): string {
  return `/api/exports/${id}/download`;
}

/** Hand a finished export to the browser as a download. */
export function downloadExport(id: number): void {
  const a = document.createElement('a');
  a.href = exportDownloadUrl(id);
  a.download = '';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
