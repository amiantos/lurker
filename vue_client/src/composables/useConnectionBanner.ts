// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { computed, effectScope, readonly, ref, watch, type EffectScope, type Ref } from 'vue';
import { connected, everConnected, openFailures } from './useSocket.js';
import { useAuthStore } from '../stores/auth.js';

// What ConnectionBanner says, and when. One state for the whole page, not one
// per banner: the banner is mounted per screen, and a screen opened five
// minutes into an outage must show it at once, not sit out a grace of its own.
export type ConnectionTrouble = 'offline' | 'connecting' | 'reconnecting' | 'blocked';

// The apps' value. Long enough to swallow a normal connect and a brief blip,
// short enough that a real outage is named almost at once.
export const CONNECTION_GRACE_MS = 600;

// How many first attempts fail before "Connecting…" gives way to the reason
// (#1681). With the reconnect backoff that is about three seconds of refusals,
// or half a minute of attempts that time out.
export const BLOCKED_AFTER_FAILURES = 3;

// navigator.onLine is only trustworthy when it says no: true means a network
// interface is up, not that anything answers.
const online = ref(true);
const visible = ref(true);
const shown = ref(false);
// What it last said, kept through the exit so the words don't go before the
// box does.
const lastTrouble = ref<ConnectionTrouble>('connecting');
// The box is up and says the connection can't open. A screen that leaves the
// box out because a status light stands in for it mounts it for this one: a
// light can't say why, and this is the state with something to act on.
const blocked = computed(() => shown.value && lastTrouble.value === 'blocked');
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
      // Signed out (or the session was revoked): nothing is reconnecting.
      if (!auth.user) return null;
      // Time off screen doesn't count. A socket the OS killed in the
      // background is replaced the moment the page is back (useSocket), and
      // that reconnect gets a grace of its own rather than a box that ran
      // out its grace while nobody was looking.
      if (!visible.value) return null;
      if (!online.value) return 'offline';
      if (everConnected.value) return 'reconnecting';
      // Never opened, and not for want of trying: the page and REST got
      // through and the WebSocket does not, which is a proxy's doing.
      return openFailures.value >= BLOCKED_AFTER_FAILURES ? 'blocked' : 'connecting';
    });
    // Keyed on "should it be up at all": a change of words while the grace
    // runs must not start the grace over, and once up the box rewords in
    // place.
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
  blocked: Readonly<Ref<boolean>>;
} {
  start();
  return { shown: readonly(shown), trouble: readonly(lastTrouble), blocked };
}

// Test hook: forget everything, as a fresh page would.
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
