// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { computed, effectScope, readonly, ref, watch, type EffectScope, type Ref } from 'vue';
import { connected, everConnected, openFailures } from './useSocket.js';
import { useAuthStore } from '../stores/auth.js';

// One state for the whole page: the banner is mounted per screen, and a screen
// opened mid-outage must show it at once.
export type ConnectionTrouble = 'offline' | 'connecting' | 'reconnecting' | 'blocked';

// Same value as the mobile apps.
export const CONNECTION_GRACE_MS = 600;

// First attempts that fail before "Connecting…" gives way to the reason (#1681).
export const BLOCKED_AFTER_FAILURES = 3;

// navigator.onLine is only trustworthy when false: true means an interface is
// up, not that anything answers.
const online = ref(true);
const visible = ref(true);
const shown = ref(false);
// Kept through the exit so the words outlast the box.
const lastTrouble = ref<ConnectionTrouble>('connecting');
let grace: ReturnType<typeof setTimeout> | null = null;
let scope: EffectScope | null = null;

function sync(): void {
  online.value = navigator.onLine !== false;
  visible.value = !document.hidden;
}

function clearGrace(): void {
  if (grace) {
    clearTimeout(grace);
    grace = null;
  }
}

function start(): void {
  if (scope || typeof window === 'undefined') return;
  sync();
  window.addEventListener('online', sync);
  window.addEventListener('offline', sync);
  document.addEventListener('visibilitychange', sync);
  scope = effectScope(true);
  scope.run(() => {
    const auth = useAuthStore();
    const trouble = computed<ConnectionTrouble | null>(() => {
      // A working socket outranks the browser's opinion of the network.
      if (connected.value) return null;
      // Signed out or session revoked: nothing is reconnecting.
      if (!auth.user) return null;
      // Time hidden doesn't count: useSocket replaces a background-killed socket
      // on return, and that reconnect gets a grace of its own.
      if (!visible.value) return null;
      if (!online.value) return 'offline';
      if (everConnected.value) return 'reconnecting';
      // The page and REST got through and the WebSocket does not: a proxy.
      return openFailures.value >= BLOCKED_AFTER_FAILURES ? 'blocked' : 'connecting';
    });
    // A change of words while the grace runs must not restart it.
    watch(
      trouble,
      (now) => {
        if (now === null) {
          clearGrace();
          shown.value = false;
          return;
        }
        lastTrouble.value = now;
        if (shown.value || grace) return;
        grace = setTimeout(() => {
          grace = null;
          shown.value = true;
        }, CONNECTION_GRACE_MS);
      },
      { immediate: true },
    );
  });
}

export function useConnectionBanner(): {
  shown: Readonly<Ref<boolean>>;
  trouble: Readonly<Ref<ConnectionTrouble>>;
} {
  start();
  return { shown: readonly(shown), trouble: readonly(lastTrouble) };
}

// Test hook.
export function resetConnectionBanner(): void {
  scope?.stop();
  scope = null;
  clearGrace();
  shown.value = false;
  lastTrouble.value = 'connecting';
  if (typeof window === 'undefined') return;
  window.removeEventListener('online', sync);
  window.removeEventListener('offline', sync);
  document.removeEventListener('visibilitychange', sync);
}
