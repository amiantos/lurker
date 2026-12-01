// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Folding networks in the sidebar (#1432). A network is folded down to its
// header row by hand (`collapsed`, stored on the server so it follows the
// user between devices), and stays folded until it is unfolded by hand.
// Going into one of its buffers does not open it (#1533): with its unread
// rows listed, a click on one would unroll the whole network.
//
// Pure, so the rule stays unit-testable; BufferList and the keyboard
// shortcuts supply the stores.

// Whether a folded network still lists a row: the buffer you are in, and any
// with a highlight or unread lines, which stay one click away. A row that is
// not listed has nothing new, or is muted.
export function listedWhenFolded(row: {
  highlighted: number;
  // By the list's own rule (mutes), so a folded network lists exactly the
  // rows an open one would colour.
  unread: boolean;
  active: boolean;
}): boolean {
  return row.highlighted > 0 || row.unread || row.active;
}

// What a folded network lists. `bufs` is its channels and DMs in sidebar
// order, server buffer excluded.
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
