// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { quickRow, useRecentReactionsStore } from './recentReactions.js';

const QUICK = ['👍', '❤️', '😂', '🎉', '😮', '😢', '👀', '🙏'];

describe('quickRow', () => {
  it('is the defaults when nothing was sent', () => {
    expect(quickRow([], QUICK)).toEqual(QUICK);
  });

  it('leads with recent emoji and pushes the defaults along', () => {
    expect(quickRow(['🦴', '🔥'], QUICK)).toEqual(['🦴', '🔥', '👍', '❤️', '😂', '🎉', '😮', '😢']);
  });

  it('shows a default once, moved to where it was last used', () => {
    expect(quickRow(['🎉', '🦴'], QUICK)).toEqual(['🎉', '🦴', '👍', '❤️', '😂', '😮', '😢', '👀']);
    // With and without the variation selector is one emoji.
    expect(quickRow(['❤'], QUICK)).toEqual(['❤', '👍', '😂', '🎉', '😮', '😢', '👀', '🙏']);
  });

  it('leaves text reactions out, and keeps a toned or flag emoji', () => {
    expect(quickRow(['lol', '+1', '👍🏽', '🇨🇦', '1️⃣', '🦴🦴'], QUICK).slice(0, 4)).toEqual([
      '👍🏽',
      '🇨🇦',
      '1️⃣',
      '👍',
    ]);
  });

  it('never grows past the defaults', () => {
    const many = ['🦴', '🔥', '🌮', '🚀', '🐝', '🍕', '🎸', '🌈', '🧀', '🪩'];
    expect(quickRow(many, QUICK)).toEqual(many.slice(0, QUICK.length));
  });
});

describe('recentReactions store', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('replaces the list wholesale and drops what is not a string', () => {
    const store = useRecentReactionsStore();
    store.apply(['🦴', 3, null, 'lol']);
    expect(store.values).toEqual(['🦴', 'lol']);
    store.apply(undefined);
    expect(store.values).toEqual([]);
  });
});
