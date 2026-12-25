// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { idFor } from './buffers.js';

// notifyAlways: every message in the channel triggers push/toast without marking it a highlight.
// The server is the source of truth: a toggle changes state only on its `channel-notify-changed` echo.

export interface ChannelNotifyFlags {
  notifyAlways: boolean;
}

export interface ChannelNotifyEntry {
  networkId: number;
  target: string;
}

export const useChannelNotifyStore = defineStore('channelNotify', {
  state: () => ({
    // Only channels with the flag set have an entry.
    byNetwork: {} as Record<number | string, Record<string, ChannelNotifyFlags>>,
  }),
  getters: {
    notifyAlways: (state) => (networkId: number | string, target: string) =>
      !!state.byNetwork[networkId]?.[target]?.notifyAlways,
    alwaysNotifyChannels: (state): ChannelNotifyEntry[] => {
      const out: ChannelNotifyEntry[] = [];
      for (const [networkId, byTarget] of Object.entries(state.byNetwork)) {
        for (const [target, flags] of Object.entries(byTarget || {})) {
          if (flags?.notifyAlways) out.push({ networkId: Number(networkId), target });
        }
      }
      return out;
    },
  },
  actions: {
    applySnapshot(networks: any[]) {
      const next: Record<number | string, Record<string, ChannelNotifyFlags>> = {};
      for (const n of networks || []) {
        if (n?.networkId != null) next[n.networkId] = { ...n.channelNotify };
      }
      this.byNetwork = next;
    },
    applyChange(networkId: number | string, target: string, flags: ChannelNotifyFlags) {
      if (!this.byNetwork[networkId]) this.byNetwork[networkId] = {};
      if (flags.notifyAlways) {
        this.byNetwork[networkId][target] = { notifyAlways: true };
      } else {
        delete this.byNetwork[networkId][target];
      }
    },
    setNotifyAlways(networkId: number | string, target: string, notifyAlways: boolean) {
      socketSend({
        type: 'set-channel-notify-always',
        networkId,
        target,
        notifyAlways,
        bufferId: idFor(networkId, target),
      });
    },
    // A closed buffer keeps its flag, as on the server (#1421); only a buffer
    // absorbed by a merge is dropped.
    dropBuffer(networkId: number | string | null, target: string) {
      if (networkId == null) return;
      const map = this.byNetwork[networkId];
      if (map && target in map) delete map[target];
    },
    rekeyBuffer(networkId: number | string | null, from: string, to: string) {
      if (networkId == null) return;
      const map = this.byNetwork[networkId];
      if (!map || !(from in map)) return;
      // Destination wins on a merge collision.
      if (!(to in map)) map[to] = map[from];
      delete map[from];
    },
  },
});
