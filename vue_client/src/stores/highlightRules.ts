// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { api } from '../api.js';
import { compileRules, matchEvent, type CompiledRule } from '../utils/highlightMatch.js';

// Highlight rules (#349). The server matches at insert for notifications and
// counts; the client also matches at render so a rule change re-colors lines
// already on screen.

export interface HighlightRule {
  id: number;
  pattern: string | null;
  mask: string | null;
  channels: string[] | null;
  kind: string;
  case_sensitive: boolean;
  enabled: boolean;
  auto_managed: boolean;
  // [] = every network.
  networkIds: number[];
}

interface HighlightInput {
  nick?: string | null;
  userhost?: string | null;
  target?: string;
  type?: string;
  text?: string | null;
  self?: boolean;
}

// Compiled per network and invalidated by the rules array's identity, so
// actions must assign a fresh array, never mutate in place.
let cacheRef: HighlightRule[] | null = null;
const perNetwork = new Map<number, CompiledRule[]>();
function compiledFor(rules: HighlightRule[], networkId: number): CompiledRule[] {
  if (cacheRef !== rules) {
    perNetwork.clear();
    cacheRef = rules;
  }
  let c = perNetwork.get(networkId);
  if (!c) {
    const effective = rules.filter(
      (r) => r.networkIds.length === 0 || r.networkIds.includes(networkId),
    );
    c = compileRules(effective);
    perNetwork.set(networkId, c);
  }
  return c;
}

export const useHighlightRulesStore = defineStore('highlightRules', {
  state: () => ({
    rules: [] as HighlightRule[],
    loaded: false,
    loading: false,
    error: '',
  }),
  getters: {
    userRules: (state) => state.rules.filter((r) => !r.auto_managed),
    autoRules: (state) => state.rules.filter((r) => r.auto_managed),

    // networkId null lists only global rules.
    rulesFor: (state) => (networkId: number | null) =>
      networkId == null
        ? state.rules.filter((r) => r.networkIds.length === 0)
        : state.rules.filter(
            (r) => r.networkIds.length === 0 || r.networkIds.includes(Number(networkId)),
          ),

    // Render hot path. Mirrors the server's insert-time matchEvent.
    evaluate:
      (state) =>
      (networkId: number | string, msg: HighlightInput): boolean => {
        const nid = Number(networkId);
        const compiled = compiledFor(state.rules, nid);
        if (compiled.length === 0) return false;
        return matchEvent(
          {
            type: msg.type ?? 'message',
            self: msg.self,
            text: msg.text ?? null,
            nick: msg.nick ?? null,
            userhost: msg.userhost ?? null,
            target: msg.target ?? '',
          },
          compiled,
        ).matched;
      },
  },
  actions: {
    async fetchAll() {
      if (this.loading) return;
      this.loading = true;
      this.error = '';
      try {
        const { rules } = await api('/api/highlight-rules');
        this.rules = rules || [];
        this.loaded = true;
      } catch (e: any) {
        this.error = e.message || 'failed to load rules';
        throw e;
      } finally {
        this.loading = false;
      }
    },
    async create(fields: Partial<HighlightRule> & { networkId?: number | null }) {
      const { rule } = await api('/api/highlight-rules', { method: 'POST', body: fields });
      this.rules = [...this.rules, rule];
      return rule as HighlightRule;
    },
    async update(id: number, fields: Partial<HighlightRule> & { networkId?: number | null }) {
      const { rule } = await api(`/api/highlight-rules/${id}`, { method: 'PATCH', body: fields });
      this.rules = this.rules.map((r) => (r.id === id ? rule : r));
      return rule as HighlightRule;
    },
    async remove(id: number) {
      await api(`/api/highlight-rules/${id}`, { method: 'DELETE' });
      this.rules = this.rules.filter((r) => r.id !== id);
    },
    applyServerChanged() {
      this.fetchAll().catch(() => {
        /* ignore */
      });
    },
  },
});
