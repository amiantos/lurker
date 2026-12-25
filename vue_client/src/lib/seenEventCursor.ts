// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The highest event id received in any buffer: the WS resume cursor (`?since=N`).
// A separate module so the buffers store can read it without importing useSocket.

let cursor = 0;

export function seenEventCursor(): number {
  return cursor;
}

export function setSeenEventCursor(id: number): void {
  cursor = id;
}
