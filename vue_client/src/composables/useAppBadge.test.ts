// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';

let setAppBadge: Mock<(count?: number) => Promise<void>>;
let clearAppBadge: Mock<() => Promise<void>>;

beforeEach(() => {
  // useAppBadge holds a module-level effect scope, so each test needs a fresh module.
  vi.resetModules();
  setAppBadge = vi.fn<(count?: number) => Promise<void>>(() => Promise.resolve());
  clearAppBadge = vi.fn<() => Promise<void>>(() => Promise.resolve());
});

afterEach(() => vi.unstubAllGlobals());

// The suite runs in node, with no DOM. A fresh target per load() keeps one
// test's listeners from firing in another.
function makeEventTarget() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    fire(type: string) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
}

// `vue` is imported after the module reset so the ref and the composable's
// `watch` share one reactivity instance; a statically imported ref would never
// trigger the watcher. `supported: false` is a browser without the Badging API.
async function load(supported = true) {
  const { ref, nextTick } = await import('vue');
  const total = ref(0);
  vi.doMock('../stores/buffers.js', () => ({
    useBuffersStore: () => ({
      get totalHighlights() {
        return total.value;
      },
    }),
  }));
  vi.stubGlobal('navigator', supported ? { setAppBadge, clearAppBadge } : {});
  const doc = Object.assign(makeEventTarget(), { hidden: false });
  const win = makeEventTarget();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  const mod = await import('./useAppBadge.js');
  return { ...mod, total, nextTick, doc, win };
}

describe('useAppBadge', () => {
  it('wires a watcher that sets the badge to the highlight total and clears at zero', async () => {
    const { startAppBadge, total, nextTick } = await load();
    startAppBadge();
    // immediate: true fires at the current total, 0, which clears.
    expect(clearAppBadge).toHaveBeenCalledTimes(1);
    expect(setAppBadge).not.toHaveBeenCalled();

    total.value = 3;
    await nextTick();
    expect(setAppBadge).toHaveBeenLastCalledWith(3);

    total.value = 0;
    await nextTick();
    expect(clearAppBadge).toHaveBeenCalledTimes(2);
  });

  it('is idempotent — repeated startAppBadge calls add only one watcher', async () => {
    const { startAppBadge, total, nextTick } = await load();
    startAppBadge();
    startAppBadge();
    startAppBadge();
    setAppBadge.mockClear(); // drops the immediate fire
    total.value = 7;
    await nextTick();
    expect(setAppBadge).toHaveBeenCalledTimes(1);
    expect(setAppBadge).toHaveBeenLastCalledWith(7);
  });

  it('clearAppBadgeNow clears the badge', async () => {
    const { clearAppBadgeNow } = await load();
    clearAppBadgeNow();
    expect(clearAppBadge).toHaveBeenCalledTimes(1);
    expect(setAppBadge).not.toHaveBeenCalled();
  });

  it('re-clears the badge on return to visibility even when the total did not change (#463)', async () => {
    // The service worker sets the badge from a push while hidden. Back in the
    // foreground the total is still 0, so the change-only watcher never fires.
    const { startAppBadge, nextTick, doc } = await load();
    startAppBadge();
    await nextTick();
    clearAppBadge.mockClear();
    setAppBadge.mockClear();

    doc.fire('visibilitychange');
    expect(clearAppBadge).toHaveBeenCalledTimes(1);
    expect(setAppBadge).not.toHaveBeenCalled();
  });

  it('re-asserts a non-zero total on return to visibility', async () => {
    const { startAppBadge, total, nextTick, doc } = await load();
    total.value = 2;
    startAppBadge();
    await nextTick();
    setAppBadge.mockClear();
    clearAppBadge.mockClear();

    doc.fire('visibilitychange');
    expect(setAppBadge).toHaveBeenCalledTimes(1);
    expect(setAppBadge).toHaveBeenLastCalledWith(2);
  });

  it('re-asserts the total on window focus (desktop PWA that never went hidden)', async () => {
    // A desktop window can regain the foreground without ever having been
    // document.hidden, e.g. across OS sleep, so visibilitychange misses it (#463).
    const { startAppBadge, total, nextTick, win } = await load();
    total.value = 3;
    startAppBadge();
    await nextTick();
    setAppBadge.mockClear();

    win.fire('focus');
    expect(setAppBadge).toHaveBeenCalledTimes(1);
    expect(setAppBadge).toHaveBeenLastCalledWith(3);
  });

  it('reconciles when visible but not while the page is hidden', async () => {
    const { startAppBadge, total, nextTick, doc } = await load();
    total.value = 4;
    startAppBadge();
    await nextTick();
    setAppBadge.mockClear();

    // Proves the listener is wired, so the hidden case below is not vacuous.
    doc.fire('visibilitychange');
    expect(setAppBadge).toHaveBeenCalledTimes(1);
    expect(setAppBadge).toHaveBeenLastCalledWith(4);

    setAppBadge.mockClear();
    doc.hidden = true;
    doc.fire('visibilitychange');
    expect(setAppBadge).not.toHaveBeenCalled();
    expect(clearAppBadge).not.toHaveBeenCalled();
  });

  it('no-ops when the Badging API is unavailable', async () => {
    const { startAppBadge, clearAppBadgeNow, total, nextTick } = await load(false);
    startAppBadge();
    clearAppBadgeNow();
    total.value = 5;
    await nextTick();
    expect(setAppBadge).not.toHaveBeenCalled();
    expect(clearAppBadge).not.toHaveBeenCalled();
  });
});
