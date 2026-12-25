// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Rows display by server time, id as the tiebreak. Ids are storage order, and
// history replayed after a reconnect (#1283) is stored after the JOIN it precedes. gamja,
// goguma and halloy also place history by time. Ids stay the paging cursor,
// the dedupe key and the unread boundary (CLIENT_PROTOCOL §9).
//
// `time` is canonical UTC ISO, so it compares as a string. A row without one
// (an ephemeral echo) orders by id; a row without an id is being sent and
// sorts last among rows of its time.

interface Ordered {
  id?: number | null;
  time?: string;
}

function compare(a: Ordered, b: Ordered): number {
  if (a.time && b.time && a.time !== b.time) return a.time < b.time ? -1 : 1;
  const ai = a.id ?? Number.POSITIVE_INFINITY;
  const bi = b.id ?? Number.POSITIVE_INFINITY;
  return ai === bi ? 0 : ai < bi ? -1 : 1;
}

/** Returns the same array when it is already in order. */
export function orderByTime<T extends Ordered>(rows: readonly T[]): readonly T[] {
  for (let i = 1; i < rows.length; i++) {
    if (compare(rows[i - 1]!, rows[i]!) > 0) return rows.toSorted(compare);
  }
  return rows;
}
