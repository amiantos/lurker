// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Where the reader is in the mounted list, for the buffers store (#1711): its
// ring drops the oldest rows, and only the list knows when those are being read.

/**
 * What dropping the buffer's `evicting` oldest rows would do to its reader:
 *   'fine' — nothing they would notice.
 *   an id  — nothing, up to that row: it and the ones after it have to stay.
 *            Not a count, as 500 folded joins can draw five lines.
 *   'away' — take rows being read, far from the newest ones.
 *   'hold' — take rows being read, with the newest close below.
 */
export type ReaderPlace = (key: string, evicting: number) => 'fine' | 'away' | 'hold' | number;

let place: ReaderPlace | null = null;

export function setReaderPlace(fn: ReaderPlace): () => void {
  place = fn;
  return () => {
    if (place === fn) place = null;
  };
}

export function readerPlace(key: string, evicting: number): ReturnType<ReaderPlace> {
  return place?.(key, evicting) ?? 'fine';
}
