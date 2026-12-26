// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { idFor, useBuffersStore } from './buffers.js';
import { sameName } from '../utils/foldName.js';

// Pinned buffers per network, in user order. Server-authoritative: pin, unpin
// and reorder change state only on the `pins-changed` echo.
export const usePinsStore = defineStore('pins', {
  state: () => ({
    byNetwork: {} as Record<number | string, string[]>,
  }),
  getters: {
    // Each target takes the open buffer's casing, which can differ from the
    // server's (#327): consumers match it against buffer targets exactly.
    forNetwork: (state) => (networkId: number | string) => {
      const buffers = useBuffersStore();
      return (state.byNetwork[networkId] || []).map(
        (t) => buffers.findByTarget(networkId, t)?.target ?? t,
      );
    },
    isPinned: (state) => (networkId: number | string, target: string) =>
      (state.byNetwork[networkId] || []).some((t) => sameName(networkId, t, target)),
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
      // Exact: the twin a refold merge absorbs folds onto the survivor's name
      // (#1425), and the entry may be the survivor's.
      if (list?.includes(target)) {
        this.byNetwork[networkId] = list.filter((t) => t !== target);
      }
    },
    rekeyBuffer(networkId: number | string | null, from: string, to: string) {
      if (networkId == null) return;
      const list = this.byNetwork[networkId];
      const isFrom = (t: string) => sameName(networkId, t, from);
      if (!list?.some(isFrom)) return;
      // If `to` is already pinned, drop the source pin rather than duplicate it.
      // A rename that folds to the same name is a rekey of the one pin.
      const toPinned = list.some((t) => sameName(networkId, t, to) && !isFrom(t));
      this.byNetwork[networkId] = toPinned
        ? list.filter((t) => !isFrom(t))
        : list.map((t) => (isFrom(t) ? to : t));
    },
  },
});
