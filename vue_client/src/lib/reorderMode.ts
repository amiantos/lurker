// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The buffer list's reorder mode (#1658). On a touch screen a row or header
// drags only while this is on, and then by its grip, at once: a hold-to-drag
// competed with scrolling (a thumb that paused picked the row up) and with the
// long-press menu, and no hold length suits both. A mouse drags as it always
// has, mode or no mode.
//
// The page's, not the account's: it is a moment of one screen.

import { ref } from 'vue';

export const reorderMode = ref(false);

// A press that came from a finger. Sortable listens for pointer events where
// it trusts them and touch events elsewhere (Safari).
export function isTouchPress(evt: Event): boolean {
  return evt.type.startsWith('touch') || (evt as PointerEvent).pointerType === 'touch';
}
