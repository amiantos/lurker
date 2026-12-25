// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { dccChatPeer } from '../../../shared/channels.js';
import type { NickMetadataKey, NickMetadataValues } from '../../../shared/nickMetadata.js';

// Metadata the user set on other people (#1449). Server-authoritative: a save
// changes state only on the `nick-metadata-updated` echo.
// A `=bob` DCC chat keys as bob.
function key(networkId: number | string, nick: string) {
  return `${networkId}::${dccChatPeer(nick || '').toLowerCase()}`;
}

export const useNickMetadataStore = defineStore('nickMetadata', {
  state: () => ({
    // No entry = nothing set.
    byKey: {} as Record<string, NickMetadataValues>,
  }),
  getters: {
    valuesFor:
      (state) =>
      (networkId: number | string | null | undefined, nick: string): NickMetadataValues | null => {
        if (networkId == null || !nick) return null;
        return state.byKey[key(networkId, nick)] ?? null;
      },
  },
  actions: {
    applySnapshot(networks: any[]) {
      const next: Record<string, NickMetadataValues> = {};
      for (const n of networks || []) {
        if (n?.networkId == null) continue;
        for (const entry of n.nickMetadata || []) {
          if (!entry?.nick || !entry.values) continue;
          next[key(n.networkId, entry.nick)] = entry.values;
        }
      }
      this.byKey = next;
    },
    // `values` is the nick's whole record, not a patch.
    applyUpdate(networkId: number | string, nick: string, values: NickMetadataValues | null) {
      if (!networkId || !nick) return;
      const k = key(networkId, nick);
      if (values && Object.keys(values).length) this.byKey[k] = values;
      else delete this.byKey[k];
    },
    // A null value hides the one they published (display name or avatar only).
    set(networkId: number | string, nick: string, metaKey: NickMetadataKey, value: string | null) {
      if (!networkId || !nick) return;
      socketSend({
        type: 'set-nick-metadata',
        networkId,
        nick: dccChatPeer(nick),
        key: metaKey,
        value,
      });
    },
    // Reverts to the value they published.
    reset(networkId: number | string, nick: string, metaKey: NickMetadataKey) {
      if (!networkId || !nick) return;
      socketSend({
        type: 'set-nick-metadata',
        networkId,
        nick: dccChatPeer(nick),
        key: metaKey,
        reset: true,
      });
    },
  },
});
