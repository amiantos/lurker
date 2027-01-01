// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Every store holding per-buffer state, and the lifecycle sweeps over it. A
// store that keys anything by buffer must join one of the two lists below: this
// client's own state, by the buffer's key (`keyed`), or the server's, by the
// buffer's id (`idKeyed`). The key is the id as a string (buffers store), so
// neither follows a name.

import { useBuffersStore, keyOfId, type Buffer } from '../stores/buffers.js';
import { useNetworksStore } from '../stores/networks.js';
import { useNavHistoryStore } from '../stores/navHistory.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useDraftStore } from '../stores/drafts.js';
import { useInputHistoryStore } from '../stores/inputHistory.js';
import { usePinsStore } from '../stores/pins.js';
import { useFavoritesStore } from '../stores/favorites.js';
import { useCategoriesStore } from '../stores/categories.js';
import { useBufferNumbersStore } from '../stores/bufferNumbers.js';
import { useNicklistCollapseStore } from '../stores/nicklistCollapse.js';
import { useChannelNotifyStore } from '../stores/channelNotify.js';
import { useSettingsStore } from '../stores/settings.js';
import { useNickMetadataStore } from '../stores/nickMetadata.js';

/** A store of this client's own state, keyed by the buffer's key
 *  (`Buffer.key`). A rename does not change it, so only the buffer's end
 *  touches it. */
export interface KeyedParticipant {
  dropBuffer(key: string): void;
  /** For a store with something to send under the buffer's name. */
  renameBuffer?(key: string): void;
}

// Getter thunks: a Pinia store needs an active pinia to instantiate.
// Not registered: search scope (display string), whois/nickNotes/relayBots
// (nick-keyed), bookmarks/highlights (message-id-keyed, outlive the buffer).
const keyed: Array<() => KeyedParticipant> = [
  () => useBuffersStore(),
  () => useNetworksStore(),
  () => useNavHistoryStore(),
  () => useRecentBuffersStore(),
  () => useDraftStore(),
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
  () => useFavoritesStore(),
  () => useCategoriesStore(),
  () => useBufferNumbersStore(),
  () => useSettingsStore(),
];

function sweep(key: string): void {
  for (const get of keyed) get().dropBuffer(key);
}

/** The `buffer-closed` frame. The buffer may not be held here; what was kept
 *  for it (a draft the server sent ahead of it) still goes. */
export function bufferClosed(
  networkId: number | string | null,
  target: string,
  bufferId?: number | null,
): void {
  const buffers = useBuffersStore();
  const buf =
    (typeof bufferId === 'number' ? buffers.byId(bufferId) : null) ??
    buffers.findByTarget(networkId, target);
  const id = buf?.id ?? (typeof bufferId === 'number' ? bufferId : undefined);
  const key = buf?.key ?? (id === undefined ? null : keyOfId(id));
  if (key !== null) sweep(key);
  if (id !== undefined) for (const get of idKeyed) get().closeBuffer?.(id);
}

/**
 * The `buffer-renamed` frame (docs §9.7): buffer `bufferId` is now named `to`.
 * It keeps its key, and everything held under that. On a merge the absorbed
 * buffer (`mergedFromBufferId`) is swept first, the survivor takes what the
 * server moved onto it, and its messages are wiped for a fresh hydrate.
 */
export function applyBufferRenamed(payload: {
  networkId: number | string | null;
  from: string;
  to: string;
  bufferId?: number | null;
  merged?: boolean;
  mergedFromBufferId?: number | null;
}): void {
  const { networkId, to, bufferId, merged, mergedFromBufferId } = payload;
  if (typeof bufferId !== 'number' || networkId == null) return;
  // Keyed by name, not by buffer: it moves whether or not the buffer is held.
  if (payload.from) useNickMetadataStore().renameChannel(networkId, payload.from, to);
  const buffers = useBuffersStore();
  const networks = useNetworksStore();
  let follow = false;
  // A reader in a buffer that goes follows its history (#1007).
  const sweepAway = (gone: Buffer) => {
    follow ||= networks.activeKey === gone.key;
    sweep(gone.key);
  };

  const absorbed =
    merged && typeof mergedFromBufferId === 'number' && mergedFromBufferId !== bufferId
      ? mergedFromBufferId
      : undefined;
  for (const get of idKeyed) {
    const store = get();
    if (absorbed !== undefined) store.absorbBuffer(absorbed, bufferId);
    store.renameBuffer?.(bufferId, to);
  }
  const absorbedBuf = absorbed === undefined ? null : buffers.byId(absorbed);
  if (absorbedBuf) sweepAway(absorbedBuf);

  let buf = buffers.byId(bufferId);
  // The server holds one buffer per name. Another held here under `to` is one
  // it has since replaced with this one (a merge whose frame gave no absorbed
  // id, or frames that raced).
  const atTo = buffers.findByTarget(networkId, to);
  if (atTo && atTo.id !== bufferId) sweepAway(atTo);

  if (buf && buf.target !== to) {
    buffers.rename(buf.key, to);
    for (const get of keyed) get().renameBuffer?.(buf.key);
  }
  // A merge into a buffer not held here (it was closed): the frame names it,
  // and the reader of the absorbed one needs somewhere to land.
  if (!buf && merged) buf = buffers.ensure(networkId, to, bufferId);
  if (!buf) return;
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
  if (follow) buffers.activate(networkId, buf.target);
}
