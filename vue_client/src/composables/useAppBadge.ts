// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { effectScope, watch } from 'vue';
import { useBuffersStore } from '../stores/buffers.js';

// Detached scope: started once, and the watcher survives chat-shell remounts
// (logout then login).
let scope: ReturnType<typeof effectScope> | null = null;

function badgeSupported(): boolean {
  return typeof navigator !== 'undefined' && 'setAppBadge' in navigator;
}

// 0 clears via clearAppBadge. The two ship together as one NavigatorBadge
// mixin, so badgeSupported() gates both. Both reject rather than throw.
// Mirrors syncAppBadge in public/sw.js.
function applyBadge(count: number): void {
  if (!badgeSupported()) return;
  const op = count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge();
  void op.catch(() => {});
}

// Mirrors the unread-highlight total onto the PWA app icon (#451).
export function startAppBadge(): void {
  if (scope || !badgeSupported()) return;
  scope = effectScope(true);
  scope.run(() => {
    const buffers = useBuffersStore();
    // The service worker also writes the badge from push payloads while the
    // app is hidden, and this watcher fires only on change, so the foreground
    // listeners below re-assert the store total (#463).
    watch(() => buffers.totalHighlights, applyBadge, { immediate: true });
    // Window focus covers a desktop PWA that stayed visible but lost focus
    // (an OS sleep, say), which fires no visibilitychange.
    if (typeof document !== 'undefined') {
      const reconcile = () => {
        if (!document.hidden) applyBadge(buffers.totalHighlights);
      };
      document.addEventListener('visibilitychange', reconcile);
      if (typeof window !== 'undefined') window.addEventListener('focus', reconcile);
    }
  });
}

export function clearAppBadgeNow(): void {
  applyBadge(0);
}
