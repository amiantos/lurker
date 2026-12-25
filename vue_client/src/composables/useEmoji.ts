// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { ref } from 'vue';
import { emojiGlyph, loadEmoji, onEmojiLoaded } from '../utils/emojiShortcodes.js';

// The emoji table is a lazily-loaded chunk. `emojiReady` flips when it resolves,
// so a render that calls `emojiFn()` re-runs and a literal `:tada:` repaints.
const emojiReady = ref(false);

// Fires on a load from any caller, so a failed preload recovers when the
// composer loads the table later.
onEmojiLoaded(() => {
  emojiReady.value = true;
});

export function preloadEmoji(): void {
  // A failed load clears loadEmoji's cache, so a later load retries.
  void loadEmoji().catch(() => {});
}

// Null until the table has loaded. Call inside a render or computed so the
// dependency on `emojiReady` is tracked.
export function emojiFn(): ((name: string) => string | null) | null {
  return emojiReady.value ? emojiGlyph : null;
}
