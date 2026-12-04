// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Back closes what is open (#870). On a phone the system back button and the
// edge swipe are how a sheet is dismissed everywhere else, and here they went
// straight to the page beneath: back with a picture open in the viewer landed
// on the buffer list.
//
// An overlay that opens pushes a history entry of its own, at the same URL,
// carrying its token. Back pops that entry and the overlay closes. Closed any
// other way (the X, Escape, a tap outside), the entry is popped for it, so
// history holds nothing the user would have to press back through.
//
// ⚠ The pop is where this goes wrong. `history.go` is asynchronous, and the
// commonest reason an overlay closes is that the user picked something in it
// that navigates: a search result, a channel to join. A pop still in flight
// when that navigation writes its entry lands after it and walks the user back
// off the page they chose. So nothing is popped while the router is busy, and
// a navigation waits for a pop already on its way. The entry a navigation
// leaves behind that way is popped when the user comes back to it: going back
// from the new page takes one press, not two.

import type { Router, RouterHistory } from 'vue-router';

const STATE_KEY = 'lurkerOverlays';

interface OpenOverlay {
  token: string;
  close: () => void;
}

/** Overlays showing now, outermost first. */
const open: OpenOverlay[] = [];
/** Where each token's entry was pushed, kept after it closes: an entry is only
 *  ours to pop while it is still at that location. */
const pushedAt = new Map<string, string>();
let seq = 0;
let navigating = false;
/** Resolves when a pop of ours has landed. */
let popping: Promise<void> | null = null;
let history: RouterHistory | null = null;
let installedOn: Router | null = null;

function tokensOf(state: unknown): string[] {
  const list = (state as Record<string, unknown> | null)?.[STATE_KEY];
  return Array.isArray(list) ? list.filter((t): t is string => typeof t === 'string') : [];
}

function isOpen(token: string): boolean {
  return open.some((o) => o.token === token);
}

function onPopState(event: PopStateEvent): void {
  const here = new Set(tokensOf(event.state));
  // Innermost first, and from a copy: a close unmounts and edits `open`.
  for (const overlay of open.toReversed()) {
    if (!here.has(overlay.token)) overlay.close();
  }
}

/** Pop the entries of overlays that have closed, when it is safe to. */
function settle(): void {
  if (!history || navigating || popping) return;
  const list = tokensOf(window.history.state);
  let closed = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const token = list[i];
    // Only the run at the top: an entry under an overlay still showing (one
    // sheet that opened another and went away) waits for that one to close.
    if (isOpen(token) || pushedAt.get(token) !== history.location) break;
    closed++;
  }
  if (!closed) return;
  popping = new Promise<void>((resolve) => {
    window.addEventListener(
      'popstate',
      () => {
        popping = null;
        resolve();
        // Whatever closed while that one was on its way.
        settle();
      },
      { once: true },
    );
  });
  // `false`: the router is not told. The URL does not change, and a navigation
  // to where we already are would run every guard for nothing.
  history.go(-closed, false);
}

/** Wire the router in. Once, from router.ts. */
export function installOverlayHistory(router: Router): void {
  if (installedOn === router) return;
  installedOn = router;
  history = router.options.history;
  if (typeof window !== 'undefined') window.addEventListener('popstate', onPopState);
  router.beforeEach(async () => {
    // A pop of ours first, or this navigation's entry is written under it.
    if (popping) await popping;
    navigating = true;
  });
  // Every arrival, a back onto an entry some closed overlay left included.
  const done = (): void => {
    navigating = false;
    settle();
  };
  router.afterEach(done);
  router.onError(done);
}

/**
 * An overlay opened: give it a history entry. Returns what to call when it
 * goes away, however that happened.
 */
export function overlayOpened(close: () => void): () => void {
  if (!history) return () => {};
  const token = `${Date.now().toString(36)}-${seq++}`;
  const overlay: OpenOverlay = { token, close };
  open.push(overlay);
  pushedAt.set(token, history.location);
  history.push(history.location, {
    [STATE_KEY]: [...tokensOf(window.history.state), token],
  });
  return () => {
    const at = open.indexOf(overlay);
    if (at < 0) return;
    open.splice(at, 1);
    // Next task, not now: a navigation the same tap started has reached its
    // guard by then, and the guard is what tells settle to wait.
    setTimeout(settle, 0);
  };
}

/** Test seam: forget everything. */
export function resetOverlayHistoryForTest(): void {
  open.length = 0;
  pushedAt.clear();
  navigating = false;
  popping = null;
}
