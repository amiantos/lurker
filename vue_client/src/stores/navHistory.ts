// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { useBuffersStore } from './buffers.js';
import { isVirtualKey } from '../lib/virtualBuffers.js';
import { createNavHistory, recordVisit, stepIndex } from '../utils/navHistory.js';

// True only for the synchronous span of a back()/forward() activation, so the
// activeKey watcher does not record the hop as a new visit.
let navigating = false;

// Back/forward across recently visited buffers (#309). In-memory only. A hop
// activates through the path a click takes, so its side effects run.
export const useNavHistoryStore = defineStore('navHistory', {
  state: () => createNavHistory(),
  getters: {
    // back()/forward() can still no-op when every buffer that way is gone.
    canBack: (s) => s.index > 0,
    canForward: (s) => s.index < s.stack.length - 1,
  },
  actions: {
    record(activeKey: string) {
      if (navigating) return;
      recordVisit(this, activeKey);
    },
    back() {
      this.move(-1);
    },
    forward() {
      this.move(1);
    },
    move(delta: number) {
      const target = stepIndex(this, delta, (k) => this.exists(k));
      if (target === -1) return; // nothing live that way
      this.index = target;
      navigating = true;
      try {
        this.go(this.stack[target]);
      } finally {
        navigating = false;
      }
    },
    exists(activeKey: string): boolean {
      return isVirtualKey(activeKey) || !!useBuffersStore().byKey(activeKey);
    },
    // Lifecycle hooks (lib/bufferLifecycle.ts).
    dropBuffer(networkId: number | string | null, target: string) {
      const k = networkId == null ? target : `${networkId}::${target}`;
      const removedBeforeCursor = this.stack
        .slice(0, this.index + 1)
        .filter((x: string) => x === k).length;
      this.stack = this.stack.filter((x: string) => x !== k);
      this.index = Math.min(Math.max(this.index - removedBeforeCursor, -1), this.stack.length - 1);
    },
    rekeyBuffer(networkId: number | string | null, from: string, to: string) {
      const fromKey = networkId == null ? from : `${networkId}::${from}`;
      const toKey = networkId == null ? to : `${networkId}::${to}`;
      this.stack = this.stack.map((x: string) => (x === fromKey ? toKey : x));
    },
    go(activeKey: string) {
      // A bare sentinel (:system:) has no `::` and activates with a null networkId.
      const sep = activeKey.indexOf('::');
      if (sep === -1) useBuffersStore().activate(null, activeKey);
      else useBuffersStore().activate(Number(activeKey.slice(0, sep)), activeKey.slice(sep + 2));
    },
  },
});
