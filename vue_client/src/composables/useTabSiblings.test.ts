// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// A Web Locks manager shared by every "tab" in a test, with just the semantics
// in use: shared holders, ifAvailable, and release when the callback settles.
function fakeLocks() {
  const held: { name: string; mode: string }[] = [];
  return {
    held,
    async query() {
      return { held: held.map((l) => ({ ...l })) };
    },
    async request(
      name: string,
      opts: { mode?: string; ifAvailable?: boolean },
      cb: (lock: unknown) => unknown,
    ) {
      const mode = opts.mode ?? 'exclusive';
      const blocked = held.some(
        (l) => l.name === name && (mode !== 'shared' || l.mode !== 'shared'),
      );
      if (blocked) return cb(null);
      const entry = { name, mode };
      held.push(entry);
      try {
        return await cb(entry);
      } finally {
        held.splice(held.indexOf(entry), 1);
      }
    },
  };
}

// One tab: its own module instance and document, on the shared lock manager.
async function tab(locks: unknown, hidden: boolean) {
  vi.resetModules();
  const listeners: (() => void)[] = [];
  const doc = { hidden, addEventListener: (_t: string, fn: () => void) => listeners.push(fn) };
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', locks ? { locks } : {});
  const mod = await import('./useTabSiblings.js');
  mod.startVisibleTabLock();
  return {
    ...mod,
    async setHidden(next: boolean) {
      doc.hidden = next;
      // The module reads the global: make it this tab's document again.
      vi.stubGlobal('document', doc);
      for (const fn of listeners) fn();
      await Promise.resolve();
    },
  };
}

describe('claimHiddenSound', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('lets a lone hidden tab sound', async () => {
    const locks = fakeLocks();
    const b = await tab(locks, true);
    expect(await b.claimHiddenSound('e1')).toBe(true);
  });

  it('refuses while a sibling tab is visible, and allows once it is hidden too', async () => {
    const locks = fakeLocks();
    const a = await tab(locks, false);
    const b = await tab(locks, true);
    expect(await b.claimHiddenSound('e1')).toBe(false);
    await a.setHidden(true);
    expect(await b.claimHiddenSound('e2')).toBe(true);
  });

  it('gives one event to one hidden tab, and the next event to either', async () => {
    const locks = fakeLocks();
    const a = await tab(locks, true);
    const b = await tab(locks, true);
    expect(await a.claimHiddenSound('e1')).toBe(true);
    expect(await b.claimHiddenSound('e1')).toBe(false);
    expect(await b.claimHiddenSound('e2')).toBe(true);
    // The claim is let go, so it cannot pile up.
    await vi.advanceTimersByTimeAsync(5000);
    expect(locks.held).toEqual([]);
  });

  it('takes the visible lock back when the tab returns', async () => {
    const locks = fakeLocks();
    const a = await tab(locks, true);
    const b = await tab(locks, true);
    await a.setHidden(false);
    expect(await b.claimHiddenSound('e1')).toBe(false);
  });

  it('plays where there are no Web Locks, or they fail', async () => {
    const none = await tab(null, true);
    expect(await none.claimHiddenSound('e1')).toBe(true);
    const broken = await tab({ query: async () => Promise.reject(new Error('no')) }, true);
    expect(await broken.claimHiddenSound('e1')).toBe(true);
  });
});
