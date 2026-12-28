// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { quickRow, useTopReactionsStore } from './topReactions.js';

const QUICK = ['👍', '❤️', '😂', '🎉', '😮', '😢', '👀', '🙏'];

describe('quickRow', () => {
  it('is the defaults when nothing was sent', () => {
    expect(quickRow([], QUICK)).toEqual(QUICK);
  });

  it('leads with the most used emoji and pushes the defaults along', () => {
    expect(quickRow(['🦴', '🔥'], QUICK)).toEqual(['🦴', '🔥', ...QUICK]);
  });

  it('shows a default once, at its place among the most used', () => {
    expect(quickRow(['🎉', '🦴'], QUICK)).toEqual([
      '🎉',
      '🦴',
      '👍',
      '❤️',
      '😂',
      '😮',
      '😢',
      '👀',
      '🙏',
    ]);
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

  it('keeps every default after the most used, however many there are', () => {
    const many = ['🦴', '🔥', '🌮', '🚀', '🐝', '🍕', '🎸', '🌈', '🧀', '🪩'];
    expect(quickRow(many, QUICK)).toEqual([...many, ...QUICK]);
  });
});

describe('topReactions store', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('replaces the list wholesale and drops what is not a string', () => {
    const store = useTopReactionsStore();
    store.apply(['🦴', 3, null, 'lol']);
    expect(store.values).toEqual(['🦴', 'lol']);
    store.apply(undefined);
    expect(store.values).toEqual([]);
  });
});
