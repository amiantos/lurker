// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { idFor } from './buffers.js';

// Pinned buffers per network, in user order. Server-authoritative: pin, unpin
// and reorder change state only on the `pins-changed` echo.
export const usePinsStore = defineStore('pins', {
  state: () => ({
    byNetwork: {} as Record<number | string, string[]>,
  }),
  getters: {
    forNetwork: (state) => (networkId: number | string) => state.byNetwork[networkId] || [],
    isPinned: (state) => (networkId: number | string, target: string) =>
      (state.byNetwork[networkId] || []).includes(target),
  },
  actions: {
    setNetwork(networkId: number | string, pinned: string[]) {
      this.byNetwork[networkId] = Array.isArray(pinned) ? [...pinned] : [];
    },
    applySnapshot(networks: any[]) {
      const next: Record<number | string, string[]> = {};
      for (const n of networks || []) {
        if (n?.networkId != null) next[n.networkId] = [...(n.pinned || [])];
      }
      this.byNetwork = next;
    },
    pin(networkId: number | string, target: string) {
      socketSend({ type: 'pin-buffer', networkId, target, bufferId: idFor(networkId, target) });
    },
    unpin(networkId: number | string, target: string) {
      socketSend({ type: 'unpin-buffer', networkId, target, bufferId: idFor(networkId, target) });
    },
    reorder(networkId: number | string, targets: string[]) {
      socketSend({ type: 'reorder-pins', networkId, targets });
    },
    // Keeps the local mirror right until the authoritative pins-changed echo arrives.
    dropBuffer(networkId: number | string | null, target: string) {
      if (networkId == null) return;
      const list = this.byNetwork[networkId];
      if (list?.includes(target)) {
        this.byNetwork[networkId] = list.filter((t) => t !== target);
      }
    },
    rekeyBuffer(networkId: number | string | null, from: string, to: string) {
      if (networkId == null) return;
      const list = this.byNetwork[networkId];
      if (!list?.includes(from)) return;
      // If `to` is already pinned, drop the source pin rather than duplicate it.
      this.byNetwork[networkId] = list.includes(to)
        ? list.filter((t) => t !== from)
        : list.map((t) => (t === from ? to : t));
    },
  },
});
