// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Every store holding per-buffer state, and the lifecycle sweeps over it. A
// store that keys anything by buffer must join one of the three lists below:
// by the buffer's handle (`handleKeyed`), by its server id (`idKeyed`), or,
// where what it holds IS a name, by name (`nameKeyed`).

import { useBuffersStore, bufferKeyForId, handleFor } from '../stores/buffers.js';
import { useNetworksStore } from '../stores/networks.js';
import { useNavHistoryStore } from '../stores/navHistory.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useDraftStore } from '../stores/drafts.js';
import { useInputHistoryStore } from '../stores/inputHistory.js';
import { usePinsStore } from '../stores/pins.js';
import { useFavoritesStore } from '../stores/favorites.js';
import { useCategoriesStore } from '../stores/categories.js';
import { useNicklistCollapseStore } from '../stores/nicklistCollapse.js';
import { useChannelNotifyStore } from '../stores/channelNotify.js';

/** A store of this client's own state, keyed by the buffer's handle
 *  (`Buffer.key`). The handle outlives a rename, so only the buffer's end
 *  touches it. */
export interface HandleKeyedParticipant {
  dropBuffer(key: string): void;
  /** For a store with something to send under the buffer's name. */
  renameBuffer?(key: string): void;
}

// Getter thunks: a Pinia store needs an active pinia to instantiate.
// Not registered: search scope (display string), whois/nickNotes/relayBots
// (nick-keyed), bookmarks/highlights (message-id-keyed, outlive the buffer).
const handleKeyed: Array<() => HandleKeyedParticipant> = [
  () => useBuffersStore(),
  () => useNetworksStore(),
  () => useNavHistoryStore(),
  () => useRecentBuffersStore(),
  () => useDraftStore(),
];

/** A store of server lists whose entries name a buffer for display, matched by
 *  the network's fold. */
export interface NameKeyedParticipant {
  dropBuffer(networkId: number | string | null, target: string): void;
  rekeyBuffer(networkId: number | string | null, from: string, to: string): void;
}

const nameKeyed: Array<() => NameKeyedParticipant> = [
  () => useFavoritesStore(),
  () => useCategoriesStore(),
];

/** A store of server-owned state, keyed by buffer id. A rename does not touch
 *  it and neither does a close: the server keeps the row (#1421), and where it
 *  does not, its own echo says so. Only a merge moves anything. */
export interface IdKeyedParticipant {
  /** The survivor keeps its own state, else takes the absorbed buffer's. */
  absorbBuffer(absorbedId: number, survivorId: number): void;
  /** For a store that holds the name for display. */
  renameBuffer?(bufferId: number, to: string): void;
  /** For a store of what is fetched again when the buffer is next opened. */
  closeBuffer?(bufferId: number): void;
}

const idKeyed: Array<() => IdKeyedParticipant> = [
  () => usePinsStore(),
  () => useNicklistCollapseStore(),
  () => useChannelNotifyStore(),
  () => useInputHistoryStore(),
];

// Read before the sweep: the buffers store forgets the buffer in it.
function gone(networkId: number | string | null, target: string) {
  const buf = useBuffersStore().findByTarget(networkId, target);
  return {
    // With no buffer open, the handle its state was held under (a draft).
    key: buf?.key ?? handleFor(networkId, target),
    // The server can send a differently-cased name (#289/#327).
    canonical: buf?.target ?? target,
    id: buf?.id,
  };
}

function sweep(networkId: number | string | null, key: string, canonical: string): void {
  for (const get of handleKeyed) get().dropBuffer(key);
  for (const get of nameKeyed) get().dropBuffer(networkId, canonical);
}

export function bufferClosed(networkId: number | string | null, target: string): void {
  const { key, canonical, id } = gone(networkId, target);
  sweep(networkId, key, canonical);
  if (id !== undefined) for (const get of idKeyed) get().closeBuffer?.(id);
}

function bufferAbsorbed(networkId: number | string | null, target: string): void {
  const { key, canonical } = gone(networkId, target);
  sweep(networkId, key, canonical);
}

export function bufferRenamed(networkId: number | string | null, from: string, to: string): void {
  const buffers = useBuffersStore();
  const src = buffers.findByTarget(networkId, from);
  const canonicalFrom = src?.target ?? from;
  // Casemapping refold merge: names fold by the network's casemapping (#1425),
  // so `from` resolves to the survivor itself, already under its name.
  if (canonicalFrom === to) return;
  const dest = buffers.findByTarget(networkId, to);
  if (src && dest && dest !== src) {
    // A merge whose frames raced: the destination wins and the source goes,
    // mirroring the server's merge. A reader in the source lands in it.
    const networks = useNetworksStore();
    const follow = networks.activeKey === src.key;
    for (const get of handleKeyed) get().dropBuffer(src.key);
    if (follow) networks.setActive(dest.key);
  } else if (src) {
    buffers.rename(src.key, to);
    for (const get of handleKeyed) get().renameBuffer?.(src.key);
  }
  for (const get of nameKeyed) get().rekeyBuffer(networkId, canonicalFrom, to);
}

/**
 * The `buffer-renamed` frame (docs §9.7). On a merge the absorbed buffer
 * (`mergedFromBufferId`) is dropped first so the rename lands with no
 * collision, and the local messages are wiped for a fresh hydrate.
 */
export function applyBufferRenamed(payload: {
  networkId: number | string | null;
  from: string;
  to: string;
  bufferId?: number | null;
  merged?: boolean;
  mergedFromBufferId?: number | null;
}): void {
  const { networkId, from, to, bufferId, merged, mergedFromBufferId } = payload;
  let followToSurvivor = false;
  if (typeof bufferId === 'number') {
    // While the absorbed buffer still resolves: its id may only be known locally.
    const absorbedId = merged
      ? (mergedFromBufferId ?? useBuffersStore().findByTarget(networkId, to)?.id)
      : undefined;
    for (const get of idKeyed) {
      const store = get();
      if (typeof absorbedId === 'number' && absorbedId !== bufferId) {
        store.absorbBuffer(absorbedId, bufferId);
      }
      store.renameBuffer?.(bufferId, to);
    }
  }
  if (merged) {
    // Identify the absorbed row by id, not by from/to: a DM nick collision
    // absorbs the row at `to`, a casemapping refold (#707) the row at `from`.
    const buffers = useBuffersStore();
    const absorbedKey = mergedFromBufferId != null ? bufferKeyForId(mergedFromBufferId) : undefined;
    const absorbed = absorbedKey ? buffers.byKey(absorbedKey) : null;
    if (absorbed) {
      // A reader in the absorbed buffer follows its history (#1007).
      followToSurvivor = useNetworksStore().activeKey === absorbedKey;
      bufferAbsorbed(absorbed.networkId, absorbed.target);
    } else {
      // Absorbed id unknown locally (an optimistic row merged before any
      // id-carrying frame): assume the DM orientation, unless the row at `to`
      // holds the surviving id.
      const atTo = buffers.findByTarget(networkId, to);
      if (atTo && !(typeof bufferId === 'number' && atTo.id === bufferId)) {
        bufferAbsorbed(networkId, to);
      }
    }
  }
  bufferRenamed(networkId, from, to);
  const buffers = useBuffersStore();
  let buf = buffers.findByTarget(networkId, to);
  if (!buf && merged && typeof bufferId === 'number' && networkId != null) {
    // A merged frame means `to` exists server-side. If the fallback swept the
    // wrong id-less twin, recreate the survivor so it stays in the sidebar.
    buf = buffers.ensure(networkId, to, bufferId);
  }
  if (!buf) return;
  // The rename can arrive before the burst that carries the id.
  if (typeof bufferId === 'number' && networkId != null) buffers.ensure(networkId, to, bufferId);
  // Paged back past the ring (#1711) is still this buffer's own view, so the
  // merged history belongs in it.
  if (merged && buf.pagedAway) {
    buffers.clearDetached(buf.networkId, buf.target, { wipeMessages: true });
  }
  // A pending jump must not return to the pre-merge rows.
  if (merged && buf.beforeJump) buf.beforeJump.toPresent = true;
  if (merged && !buf.detached) {
    buf.messages = [];
    buf.oldestId = null;
    buf.newestId = null;
    buf.hasMoreOlder = true;
    // Hydration refetches the merged latest slice, as for a fresh shell.
    buf.unseeded = true;
  }
  if (followToSurvivor && networkId != null) buffers.activate(networkId, buf.target);
}
