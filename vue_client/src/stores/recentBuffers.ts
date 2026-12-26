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
    // Lifecycle hook (lib/bufferLifecycle.ts).
    dropBuffer(k: string) {
      this.keys = this.keys.filter((x: string) => x !== k);
    },
  },
});
