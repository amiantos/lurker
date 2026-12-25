// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Whether a buffer's message list is drawing the unread divider, by buffer key.
// Only the list knows: rows past the read pointer can be hidden (ignored
// sender, filtered join), and a boundary with nothing visible under it is none.
// null (buffer opened, list unmounted) is no answer, not false: the store then
// keeps the boundary wherever rows sit past it.

const shown = new Map<string, boolean>();

export function setUnreadDividerShown(key: string, on: boolean | null): void {
  if (on === null) shown.delete(key);
  else shown.set(key, on);
}

export function unreadDividerShown(key: string): boolean | null {
  return shown.get(key) ?? null;
}
