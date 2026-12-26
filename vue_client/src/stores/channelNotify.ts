// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';

// notifyAlways: every message in the channel triggers push/toast without marking it a highlight.
// The server is the source of truth: a toggle changes state only on its `channel-notify-changed` echo.
// Keyed by buffer id, never by name: the server's spelling of a channel is not
// always the open buffer's.

export interface ChannelNotifyEntry {
  bufferId: number;
  networkId: number;
  /** As the server spells it. For display; a closed channel has no open buffer to name it. */
  target: string;
}

export const useChannelNotifyStore = defineStore('channelNotify', {
  state: () => ({
    // Only channels with the flag set have an entry.
    byId: {} as Record<number, ChannelNotifyEntry>,
  }),
  getters: {
    // A buffer with no id yet has no row on the server, so no flag.
    notifyAlways: (state) => (bufferId: number | null | undefined) =>
      bufferId != null && bufferId in state.byId,
    alwaysNotifyChannels: (state): ChannelNotifyEntry[] => Object.values(state.byId),
  },
  actions: {
    applySnapshot(networks: any[]) {
      const next: Record<number, ChannelNotifyEntry> = {};
      for (const n of networks || []) {
        if (n?.networkId == null) continue;
        for (const e of n.channelNotifyBuffers || []) {
          if (typeof e?.bufferId !== 'number') continue;
          next[e.bufferId] = {
            bufferId: e.bufferId,
            networkId: Number(n.networkId),
            target: String(e.target ?? ''),
          };
        }
      }
      this.byId = next;
    },
    applyChange(change: {
      bufferId?: number | null;
      networkId: number | string;
      target: string;
      notifyAlways: boolean;
    }) {
      const { bufferId } = change;
      if (typeof bufferId !== 'number') return;
      if (change.notifyAlways) {
        this.byId[bufferId] = {
          bufferId,
          networkId: Number(change.networkId),
          target: change.target,
        };
      } else {
        delete this.byId[bufferId];
      }
    },
    // The names address a buffer whose id this client has not learned yet.
    setNotifyAlways(
      buf: { id?: number; networkId: number | string | null; target: string },
      notifyAlways: boolean,
    ) {
      socketSend({
        type: 'set-channel-notify-always',
        networkId: buf.networkId,
        target: buf.target,
        notifyAlways,
        bufferId: buf.id,
      });
    },
    // A merge: the survivor keeps its own flag, else adopts the absorbed
    // buffer's, as the server does.
    absorbBuffer(absorbedId: number, survivorId: number) {
      const absorbed = this.byId[absorbedId];
      if (!absorbed) return;
      delete this.byId[absorbedId];
      if (!(survivorId in this.byId)) this.byId[survivorId] = { ...absorbed, bufferId: survivorId };
    },
    // The name is for display only.
    renameBuffer(bufferId: number, to: string) {
      const entry = this.byId[bufferId];
      if (entry) entry.target = to;
    },
  },
});
