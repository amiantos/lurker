// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Move-to-front recency list of buffers for the quick switcher's smart sort (#393).

// Keys are networks.activeKey strings: `${networkId}::${target}`, or a bare sentinel
// (:system:) for the virtual panes.
export interface RecentBuffers {
  keys: string[]; // most-recent first
  // A buffer the app opened by itself, which is not a visit (see markLanding).
  landing: string | null;
}

export const MAX_RECENT = 50;

export function createRecentBuffers(): RecentBuffers {
  return { keys: [], landing: null };
}

// Returns true when the list changed. Re-visiting the front key is a no-op, so a flush:'sync'
// watcher firing on an unrelated activeKey settle does not churn the list.
export function recordRecent(r: RecentBuffers, key: string): boolean {
  if (key === r.landing) return false;
  r.landing = null;
  if (r.keys[0] === key) return false;
  const existing = r.keys.indexOf(key);
  if (existing !== -1) r.keys.splice(existing, 1);
  r.keys.unshift(key);
  if (r.keys.length > MAX_RECENT) r.keys.length = MAX_RECENT;
  return true;
}

// Marks `key` as opened by the app itself rather than picked (#1634). It is not recorded as a
// visit until another buffer has been. Set before the activation, so watcher order is irrelevant.
export function markLanding(r: RecentBuffers, key: string): void {
  r.landing = key;
}

// 0 = most recent, Infinity = unvisited this session.
export function recencyRank(r: RecentBuffers, key: string): number {
  const i = r.keys.indexOf(key);
  return i === -1 ? Infinity : i;
}
