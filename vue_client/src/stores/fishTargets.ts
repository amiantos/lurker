// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { sameName } from '../utils/foldName.js';

// Which names have a FiSH key (#1607). The server holds the keys; a
// `fish-targets-changed` frame replaces one network's list whole.
// Not a bufferLifecycle participant: a key outlives a closed buffer.
export const useFishTargetsStore = defineStore('fishTargets', {
  state: () => ({
    // Names as the key was set for them.
    byNetwork: {} as Record<number | string, string[]>,
  }),
  getters: {
    hasKey:
      (state) =>
      (networkId: number | string | null, target: string): boolean => {
        if (networkId == null) return false;
        const names = state.byNetwork[networkId];
        return !!names?.some((name) => sameName(networkId, name, target));
      },
  },
  actions: {
    applySnapshot(networks: any[]) {
      const next: Record<number | string, string[]> = {};
      for (const n of networks || []) {
        if (n?.networkId != null) next[n.networkId] = stringList(n.fishTargets);
      }
      this.byNetwork = next;
    },
    applyChange(networkId: number | string, targets: unknown) {
      this.byNetwork[networkId] = stringList(targets);
    },
  },
});

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}
