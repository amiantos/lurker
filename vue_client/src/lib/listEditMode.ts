// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The buffer list's edit mode (#1658): where a touch screen reorders the
// list, and reaches what has no buffer of its own to be edited from (a
// category's Rename and Delete). The list is designed around a long press not
// being there: iOS gives a page no long-press menu.
//
// A row or header drags for a finger only while this is on, and then by its
// grip, at once: a hold-to-drag competed with scrolling (a thumb that paused
// picked the row up) and with the long-press menu where there is one, and no
// hold length suits both. A mouse drags as it always has, mode or no mode.
//
// The page's, not the account's: it is a moment of one screen.

import { ref } from 'vue';

export const listEditMode = ref(false);

// A finger has pressed the list on this page. Where the browser reports no
// coarse pointer, this is what shows the way into the mode.
export const touchSeen = ref(false);

// A press that came from a finger. Sortable listens for pointer events where
// it trusts them and touch events elsewhere (Safari).
export function isTouchPress(evt: Event): boolean {
  return evt.type.startsWith('touch') || (evt as PointerEvent).pointerType === 'touch';
}
