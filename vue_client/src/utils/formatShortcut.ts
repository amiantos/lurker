// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { FormatStyle } from '../composables/useComposerOverlay.js';

/** The modifier state and key of a keydown; a KeyboardEvent fits. */
export interface ShortcutKey {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

// The style a composer formatting shortcut names: Cmd/Ctrl + B, I, U, E
// (monospace) and Cmd/Ctrl + Shift + X (strikethrough). Reverse has none; the
// keys that would suit it reload the page.
// ⚠ On a Mac only Cmd counts for E: Ctrl+E there is the text field's own "end
// of line".
export function formatShortcut(e: ShortcutKey, isMac: boolean): FormatStyle | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return null;
  const key = e.key.toLowerCase();
  if (e.shiftKey) return key === 'x' ? 'strike' : null;
  if (key === 'b') return 'bold';
  if (key === 'i') return 'italic';
  if (key === 'u') return 'underline';
  if (key === 'e' && !(isMac && !e.metaKey)) return 'monospace';
  return null;
}
