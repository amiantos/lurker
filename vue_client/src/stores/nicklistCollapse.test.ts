// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: unknown) => boolean>(() => true),
}));

import { useNicklistCollapseStore } from './nicklistCollapse.js';

// The server keys the override by its buffer row's casing (#327).
describe('nicklistCollapse store across casings', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('answers for a name the server cased differently', () => {
    const store = useNicklistCollapseStore();
    store.applySnapshot([{ networkId: 1, collapsedNicklists: { '#Chan': false } }]);
    expect(store.override(1, '#chan')).toBe(false);
    expect(store.override(1, '#other')).toBeUndefined();
  });

  it('changes the one entry, under whichever casing it is held', () => {
    const store = useNicklistCollapseStore();
    store.applyChange(1, '#Chan', true);
    store.applyChange(1, '#chan', false);
    expect(store.byNetwork[1]).toEqual({ '#chan': false });
  });

  it('rekeys by the folded name', () => {
    const store = useNicklistCollapseStore();
    store.applyChange(1, '#Chan', true);
    // A rename that changes only the casing keeps the entry.
    store.rekeyBuffer(1, '#chan', '#CHAN');
    expect(store.byNetwork[1]).toEqual({ '#CHAN': true });
    store.applyChange(1, '#taken', false);
    // Destination wins on a merge collision.
    store.rekeyBuffer(1, '#chan', '#taken');
    expect(store.byNetwork[1]).toEqual({ '#taken': false });
  });

  // The exact drop misses an absorbed buffer's entry the server cased
  // differently; it must not beat the survivor's.
  it('a rename replaces an entry held under another casing of the new name', () => {
    const store = useNicklistCollapseStore();
    store.applySnapshot([{ networkId: 1, collapsedNicklists: { '#old': false, '#New': true } }]);
    store.dropBuffer(1, '#new');
    store.rekeyBuffer(1, '#old', '#new');
    expect(store.byNetwork[1]).toEqual({ '#new': false });
  });

  it('drops by the exact name: a refold merge drops a twin that folds onto the survivor', () => {
    const store = useNicklistCollapseStore();
    store.applyChange(1, '#taken', false);
    store.dropBuffer(1, '#TAKEN');
    expect(store.byNetwork[1]).toEqual({ '#taken': false });
    store.dropBuffer(1, '#taken');
    expect(store.byNetwork[1]).toEqual({});
  });
});
