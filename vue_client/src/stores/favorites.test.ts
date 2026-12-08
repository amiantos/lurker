// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Favorites match their buffers by the network's casemapping. The server
// spells an entry its own way; the local buffer can hold another spelling of
// the same name, and under rfc1459 that is more than letter case.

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
  for (const target of ['Nick{a}', '#Chan']) {
    buffers.buffers[`1::${target}`] = { networkId: 1, target, members: [], messages: [] } as never;
  }
  const store = useFavoritesStore();
  store.apply([
    { networkId: 1, target: 'nick[a]', bufferId: 1 },
    { networkId: 1, target: '#chan', bufferId: 2 },
  ]);
  return store;
}

describe('favorites store', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('keys a favorite by its local buffer, whatever the server spells it', () => {
    const store = seed('rfc1459');
    expect(store.sections.friends.map((e) => e.target)).toEqual(['Nick{a}']);
    expect(store.sections.channels.map((e) => e.target)).toEqual(['#Chan']);
    // What the network group tests a buffer against: its own key.
    expect([...store.favoriteKeys].toSorted()).toEqual(['1::#Chan', '1::Nick{a}']);
    expect(store.orderInjection.excludeKeys).toEqual(store.favoriteKeys);
  });

  it('knows a favorite by any spelling the network folds together', () => {
    const store = seed('rfc1459');
    expect(store.isFavorite(1, 'NICK{A}')).toBe(true);
    expect(store.isFavorite(1, 'nick[a]')).toBe(true);
    expect(store.isFavorite(2, 'nick[a]')).toBe(false);
  });

  it('does not fold brackets on a network that does not', () => {
    const store = seed('ascii');
    expect(store.isFavorite(1, 'nick{a}')).toBe(false);
    expect(store.sections.friends).toEqual([]);
    expect([...store.favoriteKeys]).toEqual(['1::#Chan']);
  });

  // The server sends favorites-changed for a merge, not for a rename: the
  // entry has to follow its buffer here.
  it('keeps a favorite whose buffer is renamed to another spelling of its name', () => {
    const store = seed('rfc1459');
    store.rekeyBuffer(1, 'nick[a]', 'NICK{a}');
    store.rekeyBuffer(1, '#chan', '#CHAN');
    expect(store.entries.map((e) => e.target)).toEqual(['NICK{a}', '#CHAN']);
  });

  it('drops the source when its new name is already a favorite', () => {
    const store = seed('rfc1459');
    store.rekeyBuffer(1, '#chan', 'nick{a}');
    expect(store.entries.map((e) => e.target)).toEqual(['nick[a]']);
  });

  it('drops and renames by the folded name', () => {
    const store = seed('rfc1459');
    store.rekeyBuffer(1, 'Nick{a}', 'other');
    expect(store.entries.map((e) => e.target)).toEqual(['other', '#chan']);
    store.dropBuffer(1, '#CHAN');
    expect(store.entries.map((e) => e.target)).toEqual(['other']);
  });
});
