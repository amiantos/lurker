// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  isChunkLoadError,
  safeSessionStorage,
  shouldReloadFor,
  ATTEMPT_RESET_MS,
  MAX_RELOAD_ATTEMPTS,
} from './chunkReload.js';

describe('isChunkLoadError', () => {
  // The real strings each engine produces.
  it.each([
    'Failed to fetch dynamically imported module: https://lurker.chat/assets/Settings-CT7MEjB_.js',
    'error loading dynamically imported module',
    'Importing a module script failed.',
    "Failed to load module script: Expected a JavaScript module script but the server responded with a MIME type of 'text/html'.",
    // Vite's own, thrown from __vitePreload when a route's CSS dep 404s.
    // Shares no wording with the browser strings, so it needs its own alternate.
    'Unable to preload CSS for /assets/Settings-CbbeX7a5.css',
  ])('detects %s', (message) => {
    expect(isChunkLoadError(new Error(message))).toBe(true);
  });

  it('ignores unrelated navigation errors', () => {
    expect(isChunkLoadError(new Error('Navigation aborted'))).toBe(false);
    expect(isChunkLoadError(new Error('Redirected when going from / to /settings'))).toBe(false);
  });

  it('tolerates non-Error and empty values', () => {
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError('Importing a module script failed.')).toBe(true);
  });
});

describe('shouldReloadFor', () => {
  let storage: Storage;

  beforeEach(() => {
    const map = new Map<string, string>();
    storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
      clear: () => map.clear(),
      key: () => null,
      length: 0,
    } as unknown as Storage;
  });

  it('allows the first attempt for a path', () => {
    expect(shouldReloadFor('/settings', 1000, storage)).toBe(true);
  });

  it('stops after MAX_RELOAD_ATTEMPTS for the same path', () => {
    for (let i = 0; i < MAX_RELOAD_ATTEMPTS; i++) {
      expect(shouldReloadFor('/settings', 1000 + i, storage)).toBe(true);
    }
    expect(shouldReloadFor('/settings', 1000 + MAX_RELOAD_ATTEMPTS, storage)).toBe(false);
  });

  it('stays bounded through a slow fail→reload→fail cycle', () => {
    // A guard on a 30s window reads every stamp of a 45s reload cycle as stale
    // and reloads forever. The bound is per episode: a refusal does not refresh
    // the stamp, so a client idle past ATTEMPT_RESET_MS gets a fresh budget.
    const slowCycleMs = 45_000;
    let now = 1000;
    let reloads = 0;
    for (let i = 0; i < 10; i++) {
      if (shouldReloadFor('/', now, storage)) reloads++;
      now += slowCycleMs;
    }
    expect(now - 1000).toBeLessThan(ATTEMPT_RESET_MS); // still one episode
    expect(reloads).toBe(MAX_RELOAD_ATTEMPTS);
  });

  it('starts a fresh episode once the stamp goes idle', () => {
    for (let i = 0; i < MAX_RELOAD_ATTEMPTS; i++) shouldReloadFor('/settings', 1000, storage);
    expect(shouldReloadFor('/settings', 1000, storage)).toBe(false);
    expect(shouldReloadFor('/settings', 1000 + ATTEMPT_RESET_MS, storage)).toBe(true);
  });

  it('does not let one dead route block a different one', () => {
    for (let i = 0; i < MAX_RELOAD_ATTEMPTS; i++) shouldReloadFor('/settings', 1000, storage);
    expect(shouldReloadFor('/settings', 1500, storage)).toBe(false);
    expect(shouldReloadFor('/admin', 1600, storage)).toBe(true);
  });

  it('treats a pre-upgrade stamp with no attempts count as one attempt', () => {
    // Reading a stamp with no `attempts` field as 0 would grant a full budget
    // on top of the reload already done.
    storage.setItem('lurker:chunk-reload', JSON.stringify({ path: '/settings', at: 1000 }));
    for (let i = 1; i < MAX_RELOAD_ATTEMPTS; i++) {
      expect(shouldReloadFor('/settings', 1000 + i, storage)).toBe(true);
    }
    expect(shouldReloadFor('/settings', 1000 + MAX_RELOAD_ATTEMPTS, storage)).toBe(false);
  });

  it('allows the reload when storage is unavailable', () => {
    const hostile = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('SecurityError');
      },
    } as unknown as Storage;
    expect(shouldReloadFor('/settings', 1000, hostile)).toBe(true);
  });

  it('ignores a corrupt stored attempt', () => {
    storage.setItem('lurker:chunk-reload', 'not json');
    expect(shouldReloadFor('/settings', 1000, storage)).toBe(true);
  });

  it('allows the reload when storage is null', () => {
    expect(shouldReloadFor('/settings', 1000, null)).toBe(true);
  });
});

// Runs in the node project (no DOM), so `window` is stubbed per case.
describe('safeSessionStorage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns the handle when storage is reachable', () => {
    const handle = {} as Storage;
    vi.stubGlobal('window', { sessionStorage: handle });
    expect(safeSessionStorage()).toBe(handle);
  });

  it('returns null when merely READING window.sessionStorage throws', () => {
    // Safari with cookies blocked throws a SecurityError on the property
    // access itself, not on getItem/setItem. A direct window.sessionStorage
    // read would throw out of the onError handler and skip recovery (PR #600).
    vi.stubGlobal('window', {
      get sessionStorage(): Storage {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
    expect(safeSessionStorage()).toBeNull();
    expect(() => shouldReloadFor('/settings', 1000, safeSessionStorage())).not.toThrow();
    expect(shouldReloadFor('/settings', 1000, safeSessionStorage())).toBe(true);
  });

  it('returns null when there is no window at all', () => {
    expect(safeSessionStorage()).toBeNull();
  });
});
