// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import {
  createRecentBuffers,
  markLanding,
  recordRecent,
  recencyRank,
} from '../utils/recentBuffers.js';

// In-memory MRU buffer list for the quick switcher's sort (#393). Unlike
// navHistory it records every activation, including back/forward hops.
export const useRecentBuffersStore = defineStore('recentBuffers', {
  state: () => createRecentBuffers(),
  getters: {
    // 0 = most recent, Infinity = unvisited.
    rank: (s) => (key: string) => recencyRank(s, key),
  },
  actions: {
    record(activeKey: string) {
      recordRecent(this, activeKey);
    },
    // Called before the app opens a buffer the user did not pick.
    landOn(activeKey: string) {
      markLanding(this, activeKey);
    },
    dropBuffer(networkId: number | string | null, target: string) {
      const k = networkId == null ? target : `${networkId}::${target}`;
      this.keys = this.keys.filter((x: string) => x !== k);
    },
    rekeyBuffer(networkId: number | string | null, from: string, to: string) {
      const fromKey = networkId == null ? from : `${networkId}::${from}`;
      const toKey = networkId == null ? to : `${networkId}::${to}`;
      // Entries are unique: on a merge collision the destination keeps its
      // slot and the source entry is dropped.
      this.keys = this.keys.includes(toKey)
        ? this.keys.filter((x: string) => x !== fromKey)
        : this.keys.map((x: string) => (x === fromKey ? toKey : x));
    },
  },
});
