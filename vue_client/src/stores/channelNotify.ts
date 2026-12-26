// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { idFor } from './buffers.js';
import { findNameKey } from '../utils/foldName.js';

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
    notifyAlways: (state) => (networkId: number | string, target: string) => {
      const map = state.byNetwork[networkId];
      const key = findNameKey(networkId, map, target);
      return key !== undefined && !!map[key]?.notifyAlways;
    },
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
      const map = this.byNetwork[networkId];
      const key = findNameKey(networkId, map, target);
      if (key !== undefined) delete map[key];
      if (flags.notifyAlways) map[target] = { notifyAlways: true };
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
      const flags = map[fromKey];
      delete map[fromKey];
      // Destination wins on a merge collision.
      if (toKey === to && toKey !== fromKey) return;
      // An entry at another casing of `to` is the absorbed buffer's, which the
      // exact drop missed.
      if (toKey !== undefined && toKey !== fromKey) delete map[toKey];
      map[to] = flags;
    },
  },
});
