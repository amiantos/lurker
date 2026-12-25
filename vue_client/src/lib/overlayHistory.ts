// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Back closes the open overlay (#870): a back navigation that arrives while
// one is showing is refused, and the overlay is asked to close instead.
//
// A guard only hears a back that stays inside the app, so an overlay opened on
// the first page of a visit pushes a copy of that page for back to land on.
// The copy stays for the visit. Its `back` is the page it copies, which is how
// canGoBack (utils/routerBack.ts) recognises it.

import type { Router, RouterHistory } from 'vue-router';

/** Outermost first. */
const open: Array<() => void> = [];
let history: RouterHistory | null = null;
let installedOn: Router | null = null;
let goingBack = false;

/** Has to be installed ahead of the router's other guards. */
export function installOverlayHistory(router: Router): void {
  if (installedOn === router) return;
  installedOn = router;
  history = router.options.history;
  // Runs as the popstate arrives, before its navigation reaches the guard below.
  history.listen((_to, _from, info) => {
    goingBack = info.direction === 'back';
  });
  router.beforeEach(() => {
    const back = goingBack;
    goingBack = false;
    const close = open.at(-1);
    if (!back || !close) return true;
    // A request: a modal busy saving may stay up, and back then does nothing.
    close();
    return false;
  });
}

/**
 * Returns what to call when the overlay goes away. `floor: false` skips the
 * first-page history entry, for something as slight as a menu.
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

export function resetOverlayHistoryForTest(): void {
  open.length = 0;
  goingBack = false;
  history = null;
  installedOn = null;
}
