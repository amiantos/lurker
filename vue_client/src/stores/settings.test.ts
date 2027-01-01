// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { api } from '../api.js';
import { useSettingsStore } from './settings.js';

vi.mock('../api.js', () => ({ api: vi.fn<(path: string) => Promise<unknown>>() }));

const KEY = 'look.title.buffer_names';

describe('the settings store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(api).mockReset();
  });

  // #1464: a `settings` frame sent while this device was disconnected never
  // arrived; the snapshot on reconnect restates the stored overrides.
  describe('applySnapshot', () => {
    async function loaded(values: Record<string, unknown>) {
      vi.mocked(api).mockResolvedValue({ values, themes: [] });
      const store = useSettingsStore();
      await store.fetchAll();
      return store;
    }

    it('picks up a setting changed elsewhere while disconnected', async () => {
      const store = await loaded({});
      expect(store.effective(KEY)).toBe(false);
      store.applySnapshot({ [KEY]: true });
      expect(store.effective(KEY)).toBe(true);
    });

    it('drops an override that was reset elsewhere', async () => {
      const store = await loaded({ [KEY]: true });
      store.applySnapshot({});
      expect(KEY in store.values).toBe(false);
      expect(store.effective(KEY)).toBe(false);
    });

    // The bootstrap brings the saved themes with the values; values alone
    // would point the resolver at a theme that has not arrived.
    it('waits for the bootstrap before taking anything', () => {
      const store = useSettingsStore();
      store.applySnapshot({ [KEY]: true });
      expect(store.values).toEqual({});
      expect(store.loaded).toBe(false);
    });
  });

  // #1768: a value for one buffer or one network.
  describe('scoped values', () => {
    const EVENTS = 'chat.events';
    const NOTICES = 'chat.notice_buffer';
    const here = { networkId: 1, bufferId: 10 };

    async function loaded(scoped: unknown, values: Record<string, unknown> = {}) {
      vi.mocked(api).mockResolvedValue({ values, themes: [], scoped });
      const store = useSettingsStore();
      await store.fetchAll();
      return store;
    }

    it('reads the buffer, then its network, then the user, then the default', async () => {
      const store = await loaded({ networks: {}, buffers: {} });
      expect(store.effectiveFor(EVENTS, here)).toBe('all');
      expect(store.sourceFor(EVENTS, here)).toBe('default');

      store.values = { [EVENTS]: 'smart' };
      expect(store.effectiveFor(EVENTS, here)).toBe('smart');
      expect(store.sourceFor(EVENTS, here)).toBe('global');

      store.applyScopedRemote({ networkId: 1, changes: { [EVENTS]: 'none' } });
      expect(store.effectiveFor(EVENTS, here)).toBe('none');
      expect(store.sourceFor(EVENTS, here)).toBe('network');
      expect(store.effectiveFor(EVENTS, { networkId: 2, bufferId: 20 })).toBe('smart');

      store.applyScopedRemote({ bufferId: 10, changes: { [EVENTS]: 'all' } });
      expect(store.effectiveFor(EVENTS, here)).toBe('all');
      expect(store.sourceFor(EVENTS, here)).toBe('buffer');
      expect(store.effectiveFor(EVENTS, { networkId: 1, bufferId: 11 })).toBe('none');
      expect(store.effective(EVENTS)).toBe('smart');
    });

    it('a reset clears the value, and the last one takes the entry with it', async () => {
      const store = await loaded({ networks: {}, buffers: { 10: { [EVENTS]: 'none' } } });
      store.applyScopedRemote({ bufferId: 10, resets: [EVENTS] });
      expect(store.scoped.buffers).toEqual({});
      expect(store.scopedValue(EVENTS, here)).toBeUndefined();
    });

    it('ignores a value held for a key with no scope, or below its scope', async () => {
      const store = await loaded({
        networks: { 1: { 'look.font.size': 30 } },
        buffers: { 10: { [NOTICES]: 'server' } },
      });
      expect(store.effectiveFor('look.font.size', here)).toBe(store.effective('look.font.size'));
      expect(store.effectiveFor(NOTICES, here)).toBe('auto');
    });

    it('takes a write’s answer, and a snapshot only once loaded', async () => {
      const fresh = useSettingsStore();
      fresh.applyScopedSnapshot({ networks: {}, buffers: { 10: { [EVENTS]: 'none' } } });
      expect(fresh.scoped.buffers).toEqual({});

      const store = await loaded(undefined);
      expect(store.scoped).toEqual({ networks: {}, buffers: {} });
      vi.mocked(api).mockResolvedValue({
        scoped: { networks: {}, buffers: { 10: { [EVENTS]: 'none' } } },
      });
      await store.patchScoped({ bufferId: 10 }, { [EVENTS]: 'none' });
      expect(vi.mocked(api)).toHaveBeenLastCalledWith('/api/settings/scoped', {
        method: 'PATCH',
        body: { bufferId: 10, changes: { [EVENTS]: 'none' }, resets: [] },
      });
      expect(store.effectiveFor(EVENTS, here)).toBe('none');
      store.applyScopedSnapshot({ networks: {}, buffers: {} });
      expect(store.effectiveFor(EVENTS, here)).toBe('all');
    });
  });
});
