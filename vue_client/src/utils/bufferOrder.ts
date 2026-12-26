// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Sidebar order across all networks, as BufferList draws it, for keyboard
// navigation and the quick switcher.

import { isChannelTarget, stripChannelPrefix, dccChatPeer } from '../../../shared/channels.js';

interface BufferEntry {
  // The buffer's handle (buffers store).
  key: string;
  target: string;
  // The server's id; absent until the client has learned it.
  id?: number;
}

interface Network {
  id: string | number;
}

interface PinsStore {
  // Buffer ids, in pin order.
  forNetwork(networkId: string | number): number[] | null | undefined;
}

interface BuffersStore {
  forNetwork(networkId: string | number): BufferEntry[];
  byKey(key: string): { unread: number } | null | undefined;
  findByTarget(networkId: string | number, target: string): { key: string } | null | undefined;
}

// FRIENDS and FAVORITES are two kind-filtered views of the one global favorites list.
export interface FavoritesOrder {
  friends: Array<{ networkId: string | number; target: string }>;
  channels: Array<{ networkId: string | number; target: string }>;
  // Custom categories (#1531), in sidebar order; walked after FAVORITES and before the networks.
  categories?: Array<{
    id: number;
    buffers: Array<{ networkId: string | number; target: string }>;
  }>;
  // The handles of every favorite and categorised buffer; their network
  // groups leave these out.
  excludeKeys: Set<string>;
}

interface BufferOrderArgs {
  networks: Network[];
  buffers: BuffersStore;
  pins: PinsStore;
  favorites?: FavoritesOrder;
}

// Non-numeric strings, so they cannot alias a network id.
export const FRIENDS_GROUP_ID = 'group:friends';
export const FAVORITES_GROUP_ID = 'group:favorites';
export const categoryGroupId = (id: number): string => `group:category:${id}`;
/** Null when the group id is not a category's. */
export function categoryIdOfGroup(groupId: string | number): number | null {
  const m = typeof groupId === 'string' ? /^group:category:(\d+)$/.exec(groupId) : null;
  return m ? Number(m[1]) : null;
}

interface BufferOrderEntry {
  networkId: string | number;
  target: string;
  // The buffer's handle: what networks.activeKey and buffers.byKey take.
  key: string;
  // The networkId, or a section's group id for a favorite or categorised buffer.
  groupId: string | number;
}

function isServerTarget(target: string): boolean {
  return typeof target === 'string' && target.startsWith(':server:');
}

// Exported so the quick switcher's sort (#393) alphabetises as the sidebar does.
// All four channel sigils are stripped (#724).
export function bufferSortKey(target: string): string {
  // A `=nick` DCC chat sorts under its peer, beside a DM with the same person.
  return stripChannelPrefix(dccChatPeer(target)).toLowerCase();
}

function bufferOrder(target: string): number {
  return isChannelTarget(target) ? 0 : 1;
}

export function flattenBufferOrder({
  networks,
  buffers,
  pins,
  favorites,
}: BufferOrderArgs): BufferOrderEntry[] {
  const listed: Array<Omit<BufferOrderEntry, 'key'> & { key: string | null }> = [];
  const out = { push: (entry: (typeof listed)[number]) => listed.push(entry) };
  // A row is a buffer the client holds; a name with none is left out.
  const keyOf = (networkId: string | number, target: string): string | null =>
    buffers.findByTarget(networkId, target)?.key ?? null;
  const exclude = favorites?.excludeKeys;
  const isExcluded = (b: BufferEntry): boolean => !!exclude && exclude.has(b.key);

  for (const dm of favorites?.friends || []) {
    out.push({
      networkId: dm.networkId,
      target: dm.target,
      key: keyOf(dm.networkId, dm.target),
      groupId: FRIENDS_GROUP_ID,
    });
  }
  for (const ch of favorites?.channels || []) {
    out.push({
      networkId: ch.networkId,
      target: ch.target,
      key: keyOf(ch.networkId, ch.target),
      groupId: FAVORITES_GROUP_ID,
    });
  }
  for (const category of favorites?.categories || []) {
    for (const row of category.buffers) {
      out.push({
        networkId: row.networkId,
        target: row.target,
        key: keyOf(row.networkId, row.target),
        groupId: categoryGroupId(category.id),
      });
    }
  }

  for (const net of networks) {
    const serverTarget = `:server:${net.id}`;
    out.push({
      networkId: net.id,
      target: serverTarget,
      key: keyOf(net.id, serverTarget),
      groupId: net.id,
    });

    const pinnedIds = pins.forNetwork(net.id) || [];
    const pinnedSet = new Set(pinnedIds);
    const all = buffers.forNetwork(net.id);
    const byId = new Map<number, BufferEntry>();
    for (const b of all) if (b.id != null) byId.set(b.id, b);

    // A pin with no open buffer (the pin persists on the server) is left out.
    for (const id of pinnedIds) {
      const b = byId.get(id);
      if (b && !isExcluded(b))
        out.push({
          networkId: net.id,
          target: b.target,
          key: b.key,
          groupId: net.id,
        });
    }

    const unpinned = all
      .filter(
        (b) =>
          !isServerTarget(b.target) && !(b.id != null && pinnedSet.has(b.id)) && !isExcluded(b),
      )
      .toSorted((a, b) => {
        const oa = bufferOrder(a.target);
        const ob = bufferOrder(b.target);
        if (oa !== ob) return oa - ob;
        return bufferSortKey(a.target).localeCompare(bufferSortKey(b.target));
      });
    for (const b of unpinned)
      out.push({
        networkId: net.id,
        target: b.target,
        key: b.key,
        groupId: net.id,
      });
  }
  return listed.filter((entry): entry is BufferOrderEntry => entry.key != null);
}

// Server pseudo-buffers count: network-level notices land there.
export function flattenUnreadOrder(args: BufferOrderArgs): BufferOrderEntry[] {
  const { buffers } = args;
  return flattenBufferOrder(args).filter((entry) => {
    const buf = buffers.byKey(entry.key);
    return !!buf && buf.unread > 0;
  });
}
