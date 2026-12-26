// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A buffer is held because the server named it by id. A network's console is
// named by the networks list, so one that has never connected can be opened.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../api.js', () => ({ api: vi.fn<(path: string) => Promise<unknown>>() }));
vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => boolean>(() => true),
}));

import { api } from '../api.js';
import { useNetworksStore } from './networks.js';
import { useBuffersStore } from './buffers.js';

const net = (id: number, server_buffer_id: number | null) => ({
  id,
  name: `net${id}`,
  host: 'h',
  port: 6697,
  nick: 'n',
  tls: true,
  server_buffer_id,
});

describe('a network’s console buffer', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('is held once the network is listed', async () => {
    vi.mocked(api).mockResolvedValue({ networks: [net(1, 40), net(2, 41)] });
    await useNetworksStore().fetchAll();
    const buffers = useBuffersStore();
    expect(buffers.findByTarget(1, ':server:1')).toMatchObject({ id: 40, key: '40' });
    expect(buffers.findByTarget(2, ':server:2')).toMatchObject({ id: 41 });
    expect(buffers.activate(2, ':server:2')).toBe(true);
  });

  it('is held for a network just added', async () => {
    vi.mocked(api).mockResolvedValue({ network: net(3, 42) });
    await useNetworksStore().create({ name: 'net3' });
    expect(useBuffersStore().findByTarget(3, ':server:3')?.id).toBe(42);
  });

  it('is not made up when the list does not name it', async () => {
    vi.mocked(api).mockResolvedValue({ networks: [net(4, null)] });
    await useNetworksStore().fetchAll();
    expect(useBuffersStore().findByTarget(4, ':server:4')).toBeNull();
  });
});
