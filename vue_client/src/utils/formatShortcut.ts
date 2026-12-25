// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { FormatStyle } from '../composables/useComposerOverlay.js';

/** A KeyboardEvent fits. */
export interface ShortcutKey {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

// Reverse has no shortcut: the keys that would suit it reload the page.
// On a Mac only Cmd counts. Ctrl belongs to the text field there: Ctrl+B is
// "back a character", Ctrl+E "end of line".
export function formatShortcut(e: ShortcutKey, isMac: boolean): FormatStyle | null {
  const mod = isMac ? e.metaKey : e.metaKey || e.ctrlKey;
  if (!mod || e.altKey) return null;
  const key = e.key.toLowerCase();
  if (e.shiftKey) return key === 'x' ? 'strike' : null;
  if (key === 'b') return 'bold';
  if (key === 'i') return 'italic';
  if (key === 'u') return 'underline';
  if (key === 'e') return 'monospace';
  return null;
}
