// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { bufferKeyForId, idFor, useBuffersStore } from './buffers.js';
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
    // Entries with no buffer yet are skipped. `target` is the held buffer's
    // name, which the server can spell differently (#327).
    sections(state): { friends: FavoriteEntry[]; channels: FavoriteEntry[] } {
      const buffers = useBuffersStore();
      const friends: FavoriteEntry[] = [];
      const channels: FavoriteEntry[] = [];
      for (const e of state.entries) {
        const buf = buffers.byId(e.bufferId);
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
    // The handles of the buffers the network groups leave out.
    favoriteKeys(): Set<string> {
      const { friends, channels } = this.sections;
      return new Set([...friends, ...channels].flatMap((e) => bufferKeyForId(e.bufferId) ?? []));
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
    // favorites-changed echo. An entry is its buffer's id; the name is for
    // display.
    closeBuffer(bufferId: number) {
      this.entries = this.entries.filter((e) => e.bufferId !== bufferId);
    },
    // The survivor keeps its own entry, else takes the absorbed buffer's place.
    absorbBuffer(absorbedId: number, survivorId: number) {
      const kept = this.entries.some((e) => e.bufferId === survivorId);
      this.entries = kept
        ? this.entries.filter((e) => e.bufferId !== absorbedId)
        : this.entries.map((e) => (e.bufferId === absorbedId ? { ...e, bufferId: survivorId } : e));
    },
    renameBuffer(bufferId: number, to: string) {
      this.entries = this.entries.map((e) => (e.bufferId === bufferId ? { ...e, target: to } : e));
    },
  },
});
