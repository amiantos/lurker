// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Where the reader is in the list on screen, for the buffers store (#1711). The
// store keeps a ring of rows and drops the oldest as live lines land, and only
// the list knows when the oldest are the ones being read. The mounted list
// answers; with none mounted nobody is reading, and the ring does as it likes.

/**
 * What dropping the buffer's oldest rows would do to its reader, when this many
 * are over the ring:
 *   'fine' — nothing they would notice.
 *   an id  — nothing, up to that row: it and the ones after it have to stay.
 *            Not a count, as 500 folded joins can draw five lines.
 *   'away' — take the rows they are reading; they are far from the newest ones,
 *            so those can wait instead.
 *   'hold' — take the rows they are reading, with the newest close below too.
 */
export type ReaderPlace = (key: string, evicting: number) => 'fine' | 'away' | 'hold' | number;

let place: ReaderPlace | null = null;

/** Register the mounted list. Returns what takes it away again. */
export function setReaderPlace(fn: ReaderPlace): () => void {
  place = fn;
  return () => {
    if (place === fn) place = null;
  };
}

export function readerPlace(key: string, evicting: number): ReturnType<ReaderPlace> {
  return place?.(key, evicting) ?? 'fine';
}
