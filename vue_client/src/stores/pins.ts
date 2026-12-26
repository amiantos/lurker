// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';

// Pinned buffers per network, in user order. Server-authoritative: pin, unpin
// and reorder change state only on the `pins-changed` echo.
// Held as buffer ids, never names: the server's spelling of a channel is not
// always the open buffer's.
export const usePinsStore = defineStore('pins', {
  state: () => ({
    byNetwork: {} as Record<number | string, number[]>,
  }),
  getters: {
    forNetwork: (state) => (networkId: number | string) => state.byNetwork[networkId] || [],
    // Searches every network: a buffer id is unique across them.
    isPinned: (state) => (bufferId: number | null | undefined) =>
      bufferId != null && Object.values(state.byNetwork).some((ids) => ids.includes(bufferId)),
  },
  actions: {
    setNetwork(networkId: number | string, pinnedIds: unknown) {
      this.byNetwork[networkId] = Array.isArray(pinnedIds)
        ? pinnedIds.filter((id): id is number => typeof id === 'number')
        : [];
    },
    applySnapshot(networks: any[]) {
      this.byNetwork = {};
      for (const n of networks || []) {
        if (n?.networkId != null) this.setNetwork(n.networkId, n.pinnedIds);
      }
    },
    // The names address a buffer whose id this client has not learned yet.
    pin(buf: { id?: number; networkId: number | string | null; target: string }) {
      socketSend({
        type: 'pin-buffer',
        networkId: buf.networkId,
        target: buf.target,
        bufferId: buf.id,
      });
    },
    unpin(buf: { id?: number; networkId: number | string | null; target: string }) {
      socketSend({
        type: 'unpin-buffer',
        networkId: buf.networkId,
        target: buf.target,
        bufferId: buf.id,
      });
    },
    reorder(networkId: number | string, bufferIds: number[]) {
      socketSend({ type: 'reorder-pins', networkId, bufferIds });
    },
    // A merge. Keeps the local mirror right until the authoritative
    // pins-changed echo arrives: the survivor takes the absorbed buffer's
    // place unless it is pinned itself.
    absorbBuffer(absorbedId: number, survivorId: number) {
      for (const [networkId, ids] of Object.entries(this.byNetwork)) {
        if (!ids.includes(absorbedId)) continue;
        this.byNetwork[networkId] = ids.includes(survivorId)
          ? ids.filter((id) => id !== absorbedId)
          : ids.map((id) => (id === absorbedId ? survivorId : id));
      }
    },
  },
});
