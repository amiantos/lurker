// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(),
}));

import { useBookmarksStore } from './bookmarks.js';

// The connect burst carries no bookmark snapshot: the id set is fed only by the
// `bookmarked` flag on message rows and the `bookmark-updated` echo.
describe('bookmarks store', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const NET = 1;

  it('seeds the set from the flags on a page of rows', () => {
    const store = useBookmarksStore();
    store.noteFromEvents([{ id: 1 }, { id: 2, bookmarked: true }], NET);
    expect(store.isSaved(2)).toBe(true);
    expect(store.isSaved(1)).toBe(false);
  });

  // The server omits the flag when false. An unsave made on another device while this
  // tab was disconnected arrives only as an unflagged row in the reconnect backlog.
  it('clears a bookmark when the row comes back unflagged', () => {
    const store = useBookmarksStore();
    store.noteFromEvents([{ id: 2, bookmarked: true }], NET);
    store.noteFromEvents([{ id: 2 }], NET);
    expect(store.isSaved(2)).toBe(false);
  });

  // A page speaks only for its own rows; otherwise paging up would clear every
  // bookmark outside it.
  it('does not touch ids the page says nothing about', () => {
    const store = useBookmarksStore();
    store.noteFromEvents([{ id: 2, bookmarked: true }], NET);
    store.noteFromEvents([{ id: 9 }], NET);
    expect(store.isSaved(2)).toBe(true);
  });

  // System-buffer rows have their own id sequence, overlapping message ids, and never
  // carry the flag: reconciling against them would clear a real bookmark sharing an id.
  it('ignores system-buffer pages entirely', () => {
    const store = useBookmarksStore();
    store.noteFromEvents([{ id: 2, bookmarked: true }], NET);
    store.noteFromEvents([{ id: 2 }], null);
    expect(store.isSaved(2)).toBe(true);
  });

  // `ensureLoaded` skips the refetch while the list looks current, so a connect has to
  // mark it stale.
  it('markListStale forces the next open to refetch', () => {
    const store = useBookmarksStore();
    store.listDirty = false;
    store.markListStale();
    expect(store.listDirty).toBe(true);
  });

  it('applyUpdate is the echo path, in both directions', () => {
    const store = useBookmarksStore();
    store.applyUpdate({ messageId: 7, saved: true });
    expect(store.isSaved(7)).toBe(true);
    store.applyUpdate({ messageId: 7, saved: false });
    expect(store.isSaved(7)).toBe(false);
  });

  // An unsave splices the row out of the loaded page, so the modal needs no refetch;
  // the echo carries no row payload.
  it('an unsave echo removes the row from the loaded list', () => {
    const store = useBookmarksStore();
    store.items = [{ id: 7, networkId: NET, target: '#a', nick: 'alice' }];
    store.ids.add(7);
    store.applyUpdate({ messageId: 7, saved: false });
    expect(store.items).toEqual([]);
  });
});
