// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { idFor } from './buffers.js';
import { findNameKey, findNameKeys } from '../utils/foldName.js';

// Per-channel override of the desktop nicklist's collapsed state.
// Server-authoritative: a toggle changes state only on the
// `nicklist-collapsed-changed` echo.
export const useNicklistCollapseStore = defineStore('nicklistCollapse', {
  state: () => ({
    // true = collapsed.
    byNetwork: {} as Record<number | string, Record<string, boolean>>,
  }),
  getters: {
    // undefined = never toggled; the caller uses look.layout.show_member_list.
    override: (state) => (networkId: number | string, target: string) => {
      const map = state.byNetwork[networkId];
      const key = findNameKey(networkId, map, target);
      return key === undefined ? undefined : map[key];
    },
  },
  actions: {
    setNetwork(networkId: number | string, map: Record<string, boolean>) {
      this.byNetwork[networkId] = { ...map };
    },
    applySnapshot(networks: any[]) {
      const next: Record<number | string, Record<string, boolean>> = {};
      for (const n of networks || []) {
        if (n?.networkId != null) next[n.networkId] = { ...n.collapsedNicklists };
      }
      this.byNetwork = next;
    },
    applyChange(networkId: number | string, target: string, collapsed: boolean) {
      if (!this.byNetwork[networkId]) this.byNetwork[networkId] = {};
      const map = this.byNetwork[networkId];
      for (const key of findNameKeys(networkId, map, target)) delete map[key];
      map[target] = collapsed;
    },
    setCollapsed(networkId: number | string, target: string, collapsed: boolean) {
      socketSend({
        type: 'set-nicklist-collapsed',
        networkId,
        target,
        collapsed,
        bufferId: idFor(networkId, target),
      });
    },
    dropBuffer(networkId: number | string | null, target: string) {
      if (networkId == null) return;
      const map = this.byNetwork[networkId];
      // Exact: the twin a refold merge absorbs folds onto the survivor's name
      // (#1425), and the entry may be the survivor's.
      if (map && target in map) delete map[target];
    },
    rekeyBuffer(networkId: number | string | null, from: string, to: string) {
      if (networkId == null) return;
      const map = this.byNetwork[networkId];
      const fromKey = findNameKey(networkId, map, from);
      if (fromKey === undefined) return;
      const toKey = findNameKey(networkId, map, to);
      const collapsed = map[fromKey];
      delete map[fromKey];
      // Destination wins on a merge collision.
      if (toKey === to && toKey !== fromKey) return;
      // An entry at another casing of `to` is the absorbed buffer's, which the
      // exact drop missed.
      if (toKey !== undefined && toKey !== fromKey) delete map[toKey];
      map[to] = collapsed;
    },
  },
});
