// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { formatShortcut, type ShortcutKey } from './formatShortcut.js';

function k(key: string, mods: Partial<ShortcutKey> = {}): ShortcutKey {
  return { key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods };
}

describe('formatShortcut', () => {
  it('reads Ctrl+E as monospace off a Mac', () => {
    expect(formatShortcut(k('e', { ctrlKey: true }), false)).toBe('monospace');
  });

  it('leaves Ctrl+E to the text field on a Mac, where it is end of line', () => {
    expect(formatShortcut(k('e', { ctrlKey: true }), true)).toBeNull();
    expect(formatShortcut(k('e', { metaKey: true }), true)).toBe('monospace');
  });

  it('strikes on Shift+X with either modifier, on either platform', () => {
    for (const isMac of [true, false]) {
      expect(formatShortcut(k('X', { ctrlKey: true, shiftKey: true }), isMac)).toBe('strike');
      expect(formatShortcut(k('X', { metaKey: true, shiftKey: true }), isMac)).toBe('strike');
    }
  });

  it('needs a modifier, and not Alt', () => {
    expect(formatShortcut(k('b'), false)).toBeNull();
    expect(formatShortcut(k('b', { ctrlKey: true, altKey: true }), false)).toBeNull();
  });
});
