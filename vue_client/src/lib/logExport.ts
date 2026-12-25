// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client half of chat log export (#1335). The server builds it and reports
// on `log-export` frames (stores/dataExport).

import { watch } from 'vue';
import { api, type ApiError } from '../api.js';
import { useDataExportStore, type ClientExportJob } from '../stores/dataExport.js';

export type LogExportRequest =
  | { scope: 'buffer'; bufferId: number }
  | { scope: 'network'; networkId: number }
  | { scope: 'all' };

export type LogExportStart =
  | { job: ClientExportJob }
  // The job already being built, which may cover another scope.
  | { busy: ClientExportJob }
  // The scope holds no lines, or is gone.
  | { empty: true };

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

export function logExportSettled(id: number): Promise<ClientExportJob> {
  const store = useDataExportStore();
  return new Promise((resolve) => {
    const stop = watch(
      () => store.logJob,
      (job) => {
        if (!job || job.id < id) return;
        // A newer job in the slot means this one was replaced.
        if (job.id === id && job.status !== 'done' && job.status !== 'error') return;
        // With `immediate` the first call runs before `watch` has returned `stop`.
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

export function downloadExport(id: number): void {
  const a = document.createElement('a');
  a.href = exportDownloadUrl(id);
  a.download = '';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
