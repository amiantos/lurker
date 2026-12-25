// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Ref } from 'vue';
import { ref } from 'vue';

// The desktop grid has 400px of fixed chrome (220 + 1fr + 180), unusable below ~720px.
const MOBILE_QUERY = '(max-width: 768px)';
// Fails on touch devices, including a landscape iPad wider than the mobile
// breakpoint; routes the message context menu (#392). Must match the
// `@media (hover: hover)` the build wraps every hover rule in (#115).
const HOVER_QUERY = '(hover: hover)';

let mql: MediaQueryList | null = null;
let hoverMql: MediaQueryList | null = null;
const isMobile = ref(false);
const canHover = ref(false);
let initialized = false;

export interface ViewportState {
  isMobile: Ref<boolean>;
  canHover: Ref<boolean>;
}

function ensureInit(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  mql = window.matchMedia(MOBILE_QUERY);
  isMobile.value = mql.matches;
  hoverMql = window.matchMedia(HOVER_QUERY);
  canHover.value = hoverMql.matches;
  // Older Safari has only addListener.
  if (mql.addEventListener) mql.addEventListener('change', onChange);
  else (mql as any).addListener(onChange);
  if (hoverMql.addEventListener) hoverMql.addEventListener('change', onHoverChange);
  else (hoverMql as any).addListener(onHoverChange);
}

function onChange(e: MediaQueryListEvent): void {
  isMobile.value = e.matches;
}

function onHoverChange(e: MediaQueryListEvent): void {
  canHover.value = e.matches;
}

export function useViewport(): ViewportState {
  ensureInit();
  return { isMobile, canHover };
}
