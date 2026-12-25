// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Folding networks in the sidebar (#1432). Entering a buffer of a folded network
// does not unfold it (#1533): a click on a listed unread row would unroll the network.

export function listedWhenFolded(row: {
  highlighted: number;
  // By the list's own rule, which accounts for mutes.
  unread: boolean;
  active: boolean;
}): boolean {
  return row.highlighted > 0 || row.unread || row.active;
}

// `bufs` is the network's channels and DMs in sidebar order, server buffer excluded.
export function closedNetworkRows<T extends { highlighted: number }>(
  bufs: T[],
  rules: {
    isUnread: (buf: T) => boolean;
    isActive: (buf: T) => boolean;
  },
): T[] {
  return bufs.filter((buf) =>
    listedWhenFolded({
      highlighted: buf.highlighted,
      unread: rules.isUnread(buf),
      active: rules.isActive(buf),
    }),
  );
}
