// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { shallowRef } from 'vue';

// Consolidated runs the reader has opened (#1430): one set per run, of the
// row keys of its events. A run is open while ANY of its rows is in one. A
// run grows at either end (a live join, an older page) and loses rows too
// (the buffer's cap evicts its oldest), so no one key names it for long: the
// message list adds a run's new rows to its set as they are drawn, and
// closing drops the whole set, rows no longer loaded included. Message ids,
// so one list serves every buffer.
//
// Here and not in the message list (#1525): the phone layout takes the list
// down for every trip to the buffer list, and the desktop for Settings, and a
// run someone opened to read was folded again each time they looked
// elsewhere. Kept for the life of the page, until sign-out. Not saved and
// not synced: this is someone looking into one burst of joins.
//
// The array is replaced on open and close, so a shallow ref.
export type RunKeys = Set<string | number>;
export const expandedRuns = shallowRef<RunKeys[]>([]);

// The keys a run is remembered by: its message ids. A row with no id is keyed
// by its place in the list, which names another row in the next buffer, and
// these sets outlive the visit. Only a run with no id at all falls back on
// those, so its chevron still works.
export function runKeys(rows: readonly { key: string | number }[]): (string | number)[] {
  const ids = rows.filter((r) => typeof r.key === 'number').map((r) => r.key);
  return ids.length > 0 ? ids : rows.map((r) => r.key);
}

export function resetExpandedRuns(): void {
  expandedRuns.value = [];
}
