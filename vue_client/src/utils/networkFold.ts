// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Folding networks in the sidebar (#1432). A network is folded down to its
// header row by hand (`collapsed`, stored on the server so it follows the
// user between devices).
//
// Going into a folded network opens it for the visit and leaving folds it
// again. The visit is not stored: it follows the active buffer, so
// every way of getting somewhere (a click, Alt+arrow, the quick switcher, a
// notification) is covered and keyboard order is untouched. Folding a network
// while in it ends the visit early: it drops to its header and the one buffer
// you have open.
//
// Pure, so the rules stay unit-testable; BufferList supplies the stores.

export interface ActivePlace {
  // null for the system buffer, which belongs to no network.
  networkId: number | null;
  // Shown under FRIENDS / FAVORITES, not under its network.
  favorite: boolean;
}

export interface VisitState {
  // The network open for a visit, or null.
  open: number | null;
  // The network the active buffer was last in. A visit starts on ARRIVAL, a
  // change of this, so a visit ended by hand stays ended while you move about
  // inside the same network.
  last: number | null;
}

// The visit after the active buffer changed. A favorite or the system buffer
// is not "in" any network group, so going to one is leaving: the visit ends,
// and coming back is a new arrival. Favorites never open a network, so
// stepping through favorites on three networks leaves the list below still.
const NOWHERE: VisitState = { open: null, last: null };
export function stepVisit(state: VisitState, active: ActivePlace | null): VisitState {
  if (!active) return state;
  if (active.networkId == null || active.favorite) {
    return state.open == null && state.last == null ? state : NOWHERE;
  }
  if (active.networkId === state.last) return state;
  return { open: active.networkId, last: active.networkId };
}

// Whether a network lists all its channels right now.
export function isNetworkOpen(net: {
  id: number;
  // Folded by hand.
  collapsed: boolean;
  // VisitState.open.
  openNetworkId: number | null;
}): boolean {
  if (net.openNetworkId === net.id) return true;
  return !net.collapsed;
}

// What a closed network still lists, in sidebar order: the buffer you are in,
// and any with a highlight or unread lines (#1533), which stay one click away.
// Nothing is left for the header to speak for: a row that is not listed has
// nothing new, or is muted.
//
// `bufs` is its channels and DMs in sidebar order, server buffer excluded.
// `isUnread` is the list's own per-row rule (mutes), so a folded network lists
// exactly the rows an open one would colour.
export function closedNetworkRows<T extends { highlighted: number }>(
  bufs: T[],
  rules: {
    isUnread: (buf: T) => boolean;
    isActive: (buf: T) => boolean;
  },
): T[] {
  return bufs.filter((buf) => buf.highlighted > 0 || rules.isUnread(buf) || rules.isActive(buf));
}
