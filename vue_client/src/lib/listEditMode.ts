// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The buffer list's edit mode (#1658): where a touch screen reorders the list
// and reaches a category's Rename and Delete, as iOS gives a page no
// long-press menu.
// A finger drags only in this mode, by the grip, with no hold: hold-to-drag
// competed with scrolling and with the long-press menu. A mouse drags always.
// The mode is per page, not per account.

import { ref } from 'vue';

export const listEditMode = ref(false);

// A finger has pressed the list on this page. Shows the way into the mode
// where the browser reports no coarse pointer.
export const touchSeen = ref(false);

// Sortable listens for pointer events where it trusts them and touch events
// elsewhere (Safari).
export function isTouchPress(evt: Event): boolean {
  return evt.type.startsWith('touch') || (evt as PointerEvent).pointerType === 'touch';
}
