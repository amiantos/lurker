// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';

// Per-channel override of the desktop nicklist's collapsed state.
// Server-authoritative: a toggle changes state only on the
// `nicklist-collapsed-changed` echo.
// Keyed by buffer id, never by name: the server's spelling of a channel is not
// always the open buffer's.
export const useNicklistCollapseStore = defineStore('nicklistCollapse', {
  state: () => ({
    // true = collapsed.
    byId: {} as Record<number, boolean>,
  }),
  getters: {
    // undefined = never toggled; the caller uses look.layout.show_member_list.
    override: (state) => (bufferId: number | null | undefined) =>
      bufferId == null ? undefined : state.byId[bufferId],
  },
  actions: {
    applySnapshot(networks: any[]) {
      const next: Record<number, boolean> = {};
      for (const n of networks || []) {
        for (const [id, collapsed] of Object.entries(n?.collapsedNicklistIds || {})) {
          if (Number.isInteger(Number(id))) next[Number(id)] = !!collapsed;
        }
      }
      this.byId = next;
    },
    applyChange(bufferId: number | null | undefined, collapsed: boolean) {
      if (typeof bufferId === 'number') this.byId[bufferId] = collapsed;
    },
    // The names address a buffer whose id this client has not learned yet.
    setCollapsed(
      buf: { id?: number; networkId: number | string | null; target: string },
      collapsed: boolean,
    ) {
      socketSend({
        type: 'set-nicklist-collapsed',
        networkId: buf.networkId,
        target: buf.target,
        collapsed,
        bufferId: buf.id,
      });
    },
    // A merge: the survivor keeps its own override, else adopts the absorbed
    // buffer's, as the server does.
    absorbBuffer(absorbedId: number, survivorId: number) {
      if (!(absorbedId in this.byId)) return;
      const collapsed = this.byId[absorbedId];
      delete this.byId[absorbedId];
      if (!(survivorId in this.byId)) this.byId[survivorId] = collapsed;
    },
  },
});
