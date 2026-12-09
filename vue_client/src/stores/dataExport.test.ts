// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useDataExportStore, type ClientExportJob } from './dataExport.js';

const job = (over: Partial<ClientExportJob>): ClientExportJob => ({
  id: 1,
  status: 'running',
  includeMessages: true,
  total: 10,
  processed: 0,
  filename: null,
  byteSize: null,
  error: null,
  createdAt: null,
  expiresAt: null,
  downloadable: false,
  ...over,
});

describe('the export job slots', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('keep a finished job when an older word on it arrives late', () => {
    const store = useDataExportStore();
    // The done frame first, then the reply to the request that started it.
    store.applyLogs(job({ status: 'done', processed: 10 }));
    store.applyLogs(job({ status: 'running', processed: 0 }));
    expect(store.logJob?.status).toBe('done');
    store.apply(job({ status: 'error' }));
    store.apply(job({ status: 'pending' }));
    expect(store.job?.status).toBe('error');
  });

  it('never step a job’s progress back', () => {
    const store = useDataExportStore();
    store.applyLogs(job({ processed: 6 }));
    store.applyLogs(job({ processed: 4 }));
    expect(store.logJob?.processed).toBe(6);
    store.applyLogs(job({ processed: 8 }));
    expect(store.logJob?.processed).toBe(8);
  });

  it('take a newer job, and never an older one', () => {
    const store = useDataExportStore();
    store.applyLogs(job({ id: 2, status: 'done' }));
    store.applyLogs(job({ id: 1, status: 'running' }));
    expect(store.logJob?.id).toBe(2);
    store.applyLogs(job({ id: 3, status: 'pending' }));
    expect(store.logJob?.id).toBe(3);
  });

  it('hold the .lurk and the logs apart', () => {
    const store = useDataExportStore();
    store.apply(job({ id: 5 }));
    store.applyLogs(job({ id: 6 }));
    expect(store.job?.id).toBe(5);
    expect(store.logJob?.id).toBe(6);
  });
});
