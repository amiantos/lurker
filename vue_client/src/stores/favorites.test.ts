// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// A favorite is a buffer id. The name beside it is the server's spelling,
// which can differ from the held buffer's, under rfc1459 by more than case.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
}));

import { useFavoritesStore } from './favorites.js';
import { useBuffersStore } from './buffers.js';
import { useNetworksStore } from './networks.js';

function seed(casemapping: 'rfc1459' | 'ascii') {
  const networks = useNetworksStore();
  networks.networks = [{ id: 1, name: 'alpha' }] as never;
  networks.states = { 1: { state: 'connected', casemapping } } as never;
  const buffers = useBuffersStore();
  buffers.ensure(1, 'Nick{a}', 1);
  buffers.ensure(1, '#Chan', 2);
  const store = useFavoritesStore();
  store.apply([
    { networkId: 1, target: 'nick[a]', bufferId: 1 },
    { networkId: 1, target: '#chan', bufferId: 2 },
  ]);
  return store;
}

describe('favorites store', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('lists a favorite as its held buffer, whatever the server spells it', () => {
    const store = seed('rfc1459');
    expect(store.sections.friends.map((e) => e.target)).toEqual(['Nick{a}']);
    expect(store.sections.channels.map((e) => e.target)).toEqual(['#Chan']);
    // What the network group tests a buffer against: its own key.
    expect([...store.favoriteKeys].toSorted()).toEqual(['1', '2']);
    expect(store.orderInjection.excludeKeys).toEqual(store.favoriteKeys);
  });

  it('goes by the id on a network that does not fold the two spellings', () => {
    const store = seed('ascii');
    expect(store.sections.friends.map((e) => e.target)).toEqual(['Nick{a}']);
  });

  it('skips a favorite whose buffer is not held', () => {
    const store = seed('rfc1459');
    store.apply([...store.entries, { networkId: 1, target: '#closed', bufferId: 3 }]);
    expect(store.sections.channels.map((e) => e.target)).toEqual(['#Chan']);
  });

  it('knows a favorite by any spelling the network folds together', () => {
    const store = seed('rfc1459');
    expect(store.isFavorite(1, 'NICK{A}')).toBe(true);
    expect(store.isFavorite(1, 'nick[a]')).toBe(true);
    expect(store.isFavorite(2, 'nick[a]')).toBe(false);
  });

  // The server sends favorites-changed for a merge, not for a rename.
  it('keeps a favorite whose buffer is renamed, under its new name', () => {
    const store = seed('rfc1459');
    store.renameBuffer(1, 'robert');
    expect(store.entries).toEqual([
      { networkId: 1, target: 'robert', bufferId: 1 },
      { networkId: 1, target: '#chan', bufferId: 2 },
    ]);
  });

  it('goes with a closed buffer', () => {
    const store = seed('rfc1459');
    store.closeBuffer(2);
    expect(store.entries.map((e) => e.bufferId)).toEqual([1]);
  });

  it('a merge keeps the survivor’s entry, else moves the absorbed buffer’s to it', () => {
    const store = seed('rfc1459');
    store.absorbBuffer(1, 2);
    expect(store.entries.map((e) => e.bufferId)).toEqual([2]);
    store.absorbBuffer(2, 9);
    expect(store.entries.map((e) => e.bufferId)).toEqual([9]);
  });
});
