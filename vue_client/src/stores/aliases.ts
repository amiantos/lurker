// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { api } from '../api.js';
import type { Alias } from '../../../shared/aliases.js';

// Command aliases (#276). The server keeps the list and fans `aliases-changed`
// so other sessions re-fetch; the composer expands them.

const path = (name: string): string => `/api/aliases/${encodeURIComponent(name)}`;
const byName = (a: Alias, b: Alias): number => a.name.localeCompare(b.name);

// A change that lands mid-fetch sets `stale` to force a re-read: the answer in
// flight may predate it and would put a removed alias back.
let inflight: Promise<void> | null = null;
let stale = false;
// Bumped on sign-out, so the last account's in-flight answer is discarded.
let session = 0;

// Until the first load succeeds the composer has no aliases, and nothing else
// retries it.
const RETRY_AFTER_MS = [2_000, 10_000, 30_000];
let retryTimer: ReturnType<typeof setTimeout> | null = null;

export function resetAliases(): void {
  session += 1;
  inflight = null;
  stale = false;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  useAliasesStore().$reset();
}

export const useAliasesStore = defineStore('aliases', {
  state: () => ({
    aliases: [] as Alias[],
    loaded: false,
    loading: false,
    error: '',
  }),
  getters: {
    find:
      (state) =>
      (verb: string): Alias | undefined => {
        const name = verb.replace(/^\//, '').toLowerCase();
        return state.aliases.find((a) => a.name === name);
      },
  },
  actions: {
    fetchAll(): Promise<void> {
      if (inflight) {
        stale = true;
        return inflight;
      }
      this.loading = true;
      this.error = '';
      const mine = session;
      const run = (async () => {
        try {
          do {
            stale = false;
            const { aliases } = await api('/api/aliases');
            if (mine !== session) return;
            this.aliases = aliases || [];
            this.loaded = true;
          } while (stale);
        } catch (e: any) {
          if (mine === session) this.error = e.message || 'failed to load aliases';
          throw e;
        } finally {
          if (mine === session) {
            this.loading = false;
            inflight = null;
          }
        }
      })();
      inflight = run;
      return run;
    },
    /** Resolves once the first load is no longer in flight; never rejects. */
    settled(): Promise<void> {
      return this.loaded || !inflight ? Promise.resolve() : inflight.catch(() => {});
    },
    load(attempt = 0) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      this.fetchAll().catch(() => {
        const wait = RETRY_AFTER_MS[attempt];
        if (this.loaded || wait === undefined || retryTimer) return;
        retryTimer = setTimeout(() => this.load(attempt + 1), wait);
      });
    },
    async set(name: string, body: string): Promise<{ alias: Alias; created: boolean }> {
      const { alias, created } = await api(path(name), { method: 'PUT', body: { body } });
      this.aliases = [...this.aliases.filter((a) => a.name !== alias.name), alias].sort(byName);
      this.reconcile();
      return { alias, created };
    },
    async update(name: string, fields: { name?: string; body?: string }): Promise<Alias> {
      const { alias } = await api(path(name), { method: 'PATCH', body: fields });
      this.aliases = [
        ...this.aliases.filter((a) => a.name !== name && a.name !== alias.name),
        alias,
      ].sort(byName);
      this.reconcile();
      return alias as Alias;
    },
    async remove(name: string) {
      await api(path(name), { method: 'DELETE' });
      this.aliases = this.aliases.filter((a) => a.name !== name);
      this.reconcile();
    },
    // Read the list back after applying a write's answer: a fetch that already
    // held another device's later write would otherwise be undone by it.
    reconcile() {
      this.fetchAll().catch(() => {});
    },
    applyServerChanged() {
      this.fetchAll().catch(() => {
        /* the list as it stood keeps working */
      });
    },
  },
});
