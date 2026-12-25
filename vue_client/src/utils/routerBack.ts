// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Router } from 'vue-router';

/**
 * True when there is an in-app entry to go back to. vue-router's `history.state.back` is null
 * on a document's first entry. An entry whose `back` is its own location is the copy an overlay
 * left behind (lib/overlayHistory.ts) and does not count.
 */
export function canGoBack(): boolean {
  try {
    const state = window.history.state as { back?: string | null; current?: string } | null;
    return !!state?.back && state.back !== state.current;
  } catch {
    return false;
  }
}

export function backOrPush(router: Router, fallback: string): void {
  if (canGoBack()) router.back();
  else void router.push(fallback);
}
