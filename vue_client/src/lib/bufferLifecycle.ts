// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Every store holding per-buffer state, and the lifecycle sweeps over it. A
// store that keys anything by buffer must join the list below.

import { useBuffersStore, bufferKeyForId } from '../stores/buffers.js';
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

export interface BufferLifecycleParticipant {
  dropBuffer(networkId: number | string | null, target: string): void;
  rekeyBuffer(networkId: number | string | null, from: string, to: string): void;
}

// Getter thunks: a Pinia store needs an active pinia to instantiate.
// Not registered: search scope (display string), whois/nickNotes/relayBots
// (nick-keyed), bookmarks/highlights (message-id-keyed, outlive the buffer).
const participants: Array<() => BufferLifecycleParticipant> = [
  () => useBuffersStore(),
  () => useNetworksStore(),
  () => useNavHistoryStore(),
  () => useRecentBuffersStore(),
  () => useDraftStore(),
  () => useInputHistoryStore(),
  () => usePinsStore(),
  () => useFavoritesStore(),
  () => useCategoriesStore(),
  () => useNicklistCollapseStore(),
  () => useChannelNotifyStore(),
];

// State the server keeps across a close and rejoin (#1421). Still swept on a
// rename and on a merge-absorbed buffer.
const keptOnClose: Array<() => BufferLifecycleParticipant> = [() => useChannelNotifyStore()];

// The server can send a differently-cased name (#289/#327); most other stores
// key by the exact casing the buffers store holds.
function canonicalTarget(networkId: number | string | null, target: string): string {
  return useBuffersStore().findByTarget(networkId, target)?.target ?? target;
}

export function bufferClosed(networkId: number | string | null, target: string): void {
  const canonical = canonicalTarget(networkId, target);
  const kept = new Set(keptOnClose.map((get) => get()));
  for (const get of participants) {
    const store = get();
    if (!kept.has(store)) store.dropBuffer(networkId, canonical);
  }
}

function bufferAbsorbed(networkId: number | string | null, target: string): void {
  const canonical = canonicalTarget(networkId, target);
  for (const get of participants) get().dropBuffer(networkId, canonical);
}

/** The buffers store is first in the list and must rekey first; `from` is
 *  canonicalized before that, while the old name still resolves. */
export function bufferRenamed(networkId: number | string | null, from: string, to: string): void {
  const canonicalFrom = canonicalTarget(networkId, from);
  // Casemapping refold merge: names fold by the network's casemapping (#1425),
  // so `from` resolves to the survivor itself, and rekeying a buffer onto its
  // own key would run every store's destination-wins branch, deleting its
  // pins, draft and history.
  if (canonicalFrom === to) return;
  for (const get of participants) get().rekeyBuffer(networkId, canonicalFrom, to);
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
