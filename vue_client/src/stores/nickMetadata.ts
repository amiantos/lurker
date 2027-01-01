// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { dccChatPeer, isChannelTarget } from '../../../shared/channels.js';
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
    // A channel's name (#1698) follows it to a new name, as the server moves
    // the row: a name already held under `to` stays. No frame restates it.
    renameChannel(networkId: number | string, from: string, to: string) {
      if (!isChannelTarget(from) || !isChannelTarget(to)) return;
      const old = key(networkId, from);
      const next = key(networkId, to);
      const held = this.byKey[old];
      if (!held || old === next) return;
      delete this.byKey[old];
      if (!this.byKey[next]) this.byKey[next] = held;
    },
    // A null value hides the one they published (display name or avatar only).
    // False when nothing went out.
    set(
      networkId: number | string,
      nick: string,
      metaKey: NickMetadataKey,
      value: string | null,
    ): boolean {
      if (!networkId || !nick) return false;
      return socketSend({
        type: 'set-nick-metadata',
        networkId,
        nick: dccChatPeer(nick),
        key: metaKey,
        value,
      });
    },
    // Reverts to the value they published.
    reset(networkId: number | string, nick: string, metaKey: NickMetadataKey): boolean {
      if (!networkId || !nick) return false;
      return socketSend({
        type: 'set-nick-metadata',
        networkId,
        nick: dccChatPeer(nick),
        key: metaKey,
        reset: true,
      });
    },
  },
});
