// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Back closes what is open (#870). The back button and the edge swipe are how
// a sheet is dismissed everywhere else, and here they went straight to the
// page beneath: back with a picture open in the viewer landed on the buffer
// list.
//
// A back navigation that arrives while an overlay is showing is refused, and
// the overlay is asked to close instead. vue-router then puts history back
// where it was, as it does for any guard that says no. Nothing is written to
// history for an overlay, so there is nothing to tidy when one closes some
// other way, and nothing for a navigation out of one to collide with.
//
// ⚠ The one entry this does write. A guard only hears about a back that stays
// inside the app, and on the first page of a visit there is none: back leaves,
// overlay and all (on Android, it closes the PWA). So an overlay that opens
// there first pushes a copy of the page for back to land on. That copy stays
// for the visit, which costs one back press that does nothing when the user
// later leaves from that page. Its `back` is the page it copies, which is how
// canGoBack (utils/routerBack.ts) tells it from somewhere to go back to.

import type { Router, RouterHistory } from 'vue-router';

/** What closes each overlay showing now, outermost first. */
const open: Array<() => void> = [];
let history: RouterHistory | null = null;
let installedOn: Router | null = null;
/** The navigation under way is the browser going back. */
let goingBack = false;

/** Wire the router in. Once, from router.ts, ahead of its other guards. */
export function installOverlayHistory(router: Router): void {
  if (installedOn === router) return;
  installedOn = router;
  history = router.options.history;
  // Runs as the popstate arrives, before the navigation it starts reaches the
  // guard below.
  history.listen((_to, _from, info) => {
    goingBack = info.direction === 'back';
  });
  router.beforeEach(() => {
    const back = goingBack;
    goingBack = false;
    const close = open.at(-1);
    if (!back || !close) return true;
    // Asked, not made to: a modal that is busy saving may stay up, and then
    // back has done nothing, which is right.
    close();
    return false;
  });
}

/**
 * An overlay opened. Returns what to call when it goes away, however that
 * happened.
 *
 * `floor: false` for something as slight as a menu: it closes on back where
 * back can be heard, and is not worth a history entry where it cannot.
 */
export function overlayOpened(close: () => void, { floor = true } = {}): () => void {
  if (!history) return () => {};
  open.push(close);
  const state = window.history.state as { back?: string | null } | null;
  if (floor && !state?.back) history.push(history.location);
  return () => {
    const at = open.lastIndexOf(close);
    if (at >= 0) open.splice(at, 1);
  };
}

/** Test seam: forget everything, the router included. */
export function resetOverlayHistoryForTest(): void {
  open.length = 0;
  goingBack = false;
  history = null;
  installedOn = null;
}
