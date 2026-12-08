// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { formatShortcut, type ShortcutKey } from './formatShortcut.js';

function k(key: string, mods: Partial<ShortcutKey> = {}): ShortcutKey {
  return { key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods };
}

describe('formatShortcut', () => {
  const KEYS = [
    ['b', false, 'bold'],
    ['i', false, 'italic'],
    ['u', false, 'underline'],
    ['e', false, 'monospace'],
    ['X', true, 'strike'],
  ] as const;

  it.each(KEYS)('reads Ctrl+%s (shift %s) as %s off a Mac', (key, shiftKey, style) => {
    expect(formatShortcut(k(key, { ctrlKey: true, shiftKey }), false)).toBe(style);
  });

  // Ctrl+B is "back a character" there, Ctrl+E "end of line".
  it.each(KEYS)('leaves Ctrl+%s to the text field on a Mac', (key, shiftKey, style) => {
    expect(formatShortcut(k(key, { ctrlKey: true, shiftKey }), true)).toBeNull();
    expect(formatShortcut(k(key, { metaKey: true, shiftKey }), true)).toBe(style);
  });

  it('needs a modifier, and not Alt', () => {
    expect(formatShortcut(k('b'), false)).toBeNull();
    expect(formatShortcut(k('b', { ctrlKey: true, altKey: true }), false)).toBeNull();
  });
});
