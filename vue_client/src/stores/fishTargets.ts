// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { sameName } from '../utils/foldName.js';

// Which names have a FiSH key (#1607), so a buffer can be marked. The server
// holds the keys and is the source of truth: the snapshot carries each
// network's names as `fishTargets`, and a `fish-targets-changed` frame replaces
// one network's list whole after `/setkey`, `/delkey` or a key exchange.
//
// Not a bufferLifecycle participant, for e2eChannels' reason: a name here is a
// key's, which outlives a closed buffer and needs none to exist.
export const useFishTargetsStore = defineStore('fishTargets', {
  state: () => ({
    // { [networkId]: names as the key was set for them }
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
