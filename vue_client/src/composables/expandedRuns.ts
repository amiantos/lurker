// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { shallowRef } from 'vue';

// Consolidated runs the reader has opened (#1430), one set of row keys per
// run: a run gains and loses rows, so it is open while any row is in a set.
// Outlives the message list (#1525). Shallow ref: the array is replaced.
export type RunKeys = Set<string | number>;
export const expandedRuns = shallowRef<RunKeys[]>([]);

// Keyed by message id: a row without one is keyed by list position, which
// names another row in the next buffer. Only a run with no ids uses those.
export function runKeys(rows: readonly { key: string | number }[]): (string | number)[] {
  const ids = rows.filter((r) => typeof r.key === 'number').map((r) => r.key);
  return ids.length > 0 ? ids : rows.map((r) => r.key);
}

export function resetExpandedRuns(): void {
  expandedRuns.value = [];
}
