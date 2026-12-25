// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { idFor, useBuffersStore } from './buffers.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { sameName } from '../utils/foldName.js';

// One per-user ordered list across networks, shown as two sections (Friends =
// queries, Favorites = channels). Mutations wait for the server's
// `favorites-changed` echo, which carries the full list.

export interface FavoriteEntry {
  networkId: number;
  target: string;
  bufferId: number;
}

function isEntry(e: FavoriteEntry, networkId: number | string, target: string): boolean {
  return e.networkId === Number(networkId) && sameName(networkId, e.target, target);
}

export const useFavoritesStore = defineStore('favorites', {
  state: () => ({
    entries: [] as FavoriteEntry[],
  }),
  getters: {
    // Compared by the network's casemapping: under rfc1459 `nick[a]` and
    // `nick{a}` are one name.
    isFavorite: (state) => (networkId: number | string, target: string) =>
      state.entries.some((e) => isEntry(e, networkId, target)),
    // Entries with no buffer yet are skipped. `target` takes the local buffer's
    // casing, which can differ from the server's (#327): consumers look up the
    // exact `${networkId}::${target}` key.
    sections(state): { friends: FavoriteEntry[]; channels: FavoriteEntry[] } {
      const buffers = useBuffersStore();
      const friends: FavoriteEntry[] = [];
      const channels: FavoriteEntry[] = [];
      for (const e of state.entries) {
        const buf = buffers.findByTarget(e.networkId, e.target);
        if (!buf) continue;
        if (buf.kind === 'server' || buf.kind === 'system') continue;
        const resolved = buf.target === e.target ? e : { ...e, target: buf.target };
        // Split by prefix, not buf.kind: the client's deriveKind only knows
        // '#', and '&', '+' and '!' are channels too.
        if (isChannelTarget(buf.target)) channels.push(resolved);
        else friends.push(resolved);
      }
      return { friends, channels };
    },
    // The keys the network groups leave out. Built from `sections` so each key
    // has the local buffer's spelling.
    favoriteKeys(): Set<string> {
      const { friends, channels } = this.sections;
      return new Set([...friends, ...channels].map((e) => `${e.networkId}::${e.target}`));
    },
    // The bufferOrder injection for keyboard nav and the quick switcher.
    orderInjection(): {
      friends: FavoriteEntry[];
      channels: FavoriteEntry[];
      excludeKeys: Set<string>;
    } {
      const secs = this.sections;
      return { friends: secs.friends, channels: secs.channels, excludeKeys: this.favoriteKeys };
    },
  },
  actions: {
    apply(entries: FavoriteEntry[]) {
      this.entries = Array.isArray(entries) ? [...entries] : [];
    },
    favorite(networkId: number | string, target: string) {
      socketSend({
        type: 'favorite-buffer',
        networkId,
        target,
        bufferId: idFor(networkId, target),
      });
    },
    unfavorite(networkId: number | string, target: string) {
      socketSend({
        type: 'unfavorite-buffer',
        networkId,
        target,
        bufferId: idFor(networkId, target),
      });
    },
    // A drag sends one section's ids; the server keeps unmentioned favorites
    // in their relative order.
    reorder(bufferIds: number[]) {
      socketSend({ type: 'reorder-favorites', bufferIds });
    },
    // bufferLifecycle hooks: they cover the gap before the server's
    // favorites-changed echo.
    dropBuffer(networkId: number | string | null, target: string) {
      if (networkId == null) return;
      this.entries = this.entries.filter((e) => !isEntry(e, networkId, target));
    },
    rekeyBuffer(networkId: number | string | null, from: string, to: string) {
      if (networkId == null) return;
      // If `to` is already a favorite, drop `from` rather than duplicate it.
      // A rename that folds to the same name is a rekey: the server sends no
      // favorites-changed for it.
      const toExists = this.entries.some(
        (e) => isEntry(e, networkId, to) && !isEntry(e, networkId, from),
      );
      this.entries = toExists
        ? this.entries.filter((e) => !isEntry(e, networkId, from))
        : this.entries.map((e) => (isEntry(e, networkId, from) ? { ...e, target: to } : e));
    },
  },
});
