// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: unknown) => boolean>(() => true),
}));

import { usePinsStore } from './pins.js';
import { useBuffersStore } from './buffers.js';

// The server lists pins by its buffer row's casing; the sidebar matches them
// against the open buffer's (#327).
describe('pins store across casings', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('lists a pin under the open buffer casing', () => {
    useBuffersStore().ensure(1, '#chan');
    const pins = usePinsStore();
    pins.setNetwork(1, ['#Chan', '#Closed']);
    expect(pins.forNetwork(1)).toEqual(['#chan', '#Closed']);
    expect(pins.isPinned(1, '#chan')).toBe(true);
    expect(pins.isPinned(1, '#other')).toBe(false);
    expect(pins.forNetwork(2)).toEqual([]);
  });

  it('drops and rekeys by the folded name', () => {
    const pins = usePinsStore();
    pins.setNetwork(1, ['#Chan', '#two']);
    // A rename that changes only the casing keeps the one pin.
    pins.rekeyBuffer(1, '#chan', '#CHAN');
    expect(pins.byNetwork[1]).toEqual(['#CHAN', '#two']);
    // Onto a pinned name: the source pin goes.
    pins.rekeyBuffer(1, '#chan', '#TWO');
    expect(pins.byNetwork[1]).toEqual(['#two']);
    // A drop is exact: a refold merge drops a twin that folds onto the survivor.
    pins.dropBuffer(1, '#Two');
    expect(pins.byNetwork[1]).toEqual(['#two']);
    pins.dropBuffer(1, '#two');
    expect(pins.byNetwork[1]).toEqual([]);
  });
});
