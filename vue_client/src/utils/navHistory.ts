// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Back/forward buffer-navigation stack (#309), with browser history semantics.

// Entries are networks.activeKey strings: `${networkId}::${target}`, or a bare
// sentinel (:system:) for the virtual panes.
export interface NavHistory {
  stack: string[];
  index: number; // -1 when empty
}

export const MAX_HISTORY = 100;

export function createNavHistory(): NavHistory {
  return { stack: [], index: -1 };
}

// Returns true when the stack changed.
export function recordVisit(h: NavHistory, key: string): boolean {
  if (h.stack[h.index] === key) return false;
  if (h.index < h.stack.length - 1) h.stack.splice(h.index + 1);
  h.stack.push(key);
  h.index = h.stack.length - 1;
  if (h.stack.length > MAX_HISTORY) {
    const drop = h.stack.length - MAX_HISTORY;
    h.stack.splice(0, drop);
    h.index -= drop;
  }
  return true;
}

// Skips entries whose buffer no longer exists. Returns -1 when there is no live
// target in that direction.
export function stepIndex(h: NavHistory, delta: number, exists: (key: string) => boolean): number {
  let i = h.index;
  for (;;) {
    const next = i + delta;
    if (next < 0 || next >= h.stack.length) return -1;
    i = next;
    if (exists(h.stack[i])) return i;
  }
}
