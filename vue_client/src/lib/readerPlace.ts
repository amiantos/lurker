// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Where the reader is in the list on screen, for the buffers store (#1711). The
// store keeps a ring of rows and drops the oldest as live lines land, and only
// the list knows when the oldest are the ones being read. The mounted list
// answers; with none mounted nobody is reading, and the ring does as it likes.

/** Would dropping this many of the buffer's oldest rows take them from under its reader? */
export type ReaderPlace = (key: string, evicting: number) => boolean;

let place: ReaderPlace | null = null;

/** Register the mounted list. Returns what takes it away again. */
export function setReaderPlace(fn: ReaderPlace): () => void {
  place = fn;
  return () => {
    if (place === fn) place = null;
  };
}

export function readerNeedsOldest(key: string, evicting: number): boolean {
  return place?.(key, evicting) ?? false;
}
