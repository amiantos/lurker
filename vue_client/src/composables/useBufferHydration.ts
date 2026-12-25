// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Keeps the active buffer hydrated: whenever it needs hydration and the socket
// is connected, fetch `history latest`. Snapshots ship buffers as empty shells,
// and a fetch fired only on activation never recovers from a closed socket, a
// lost reply or a resume re-shell.

import { computed, effectScope, watch } from 'vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore, bufferNeedsHydration } from '../stores/buffers.js';
import { connected } from './useSocket.js';

// Backstop floor between attempts on one buffer. A completed fetch leaves the
// buffer hydrated, so this only bounds a regression to one round-trip per window.
const RETRY_THROTTLE_MS = 5000;

let started = false;
let lastAttemptKey: string | null = null;
let lastAttemptAt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function clearThrottle(): void {
  lastAttemptKey = null;
  lastAttemptAt = 0;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

export function startBufferHydration(): void {
  if (started) return;
  started = true;
  const networks = useNetworksStore();
  const buffers = useBuffersStore();

  // Detached scope: in a component's scope the watchers would be disposed on the
  // Desktop<->Mobile shell swap while `started` stayed true.
  effectScope(true).run(() => {
    const needs = computed(() => {
      if (!connected.value) return false;
      const key = networks.activeKey;
      if (!key) return false;
      // Virtual buffers without a store entry resolve to null.
      const buf = buffers.byKey(key);
      return !!buf && bufferNeedsHydration(buf);
    });

    const attempt = (): void => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      // State may have moved while a retry timer was pending.
      if (!needs.value) return;
      const key = networks.activeKey;
      if (!key) return;
      const now = Date.now();
      if (key === lastAttemptKey && now - lastAttemptAt < RETRY_THROTTLE_MS) {
        // Re-arm rather than drop: there may be no further reactive transition to
        // trigger another attempt.
        retryTimer = setTimeout(attempt, RETRY_THROTTLE_MS - (now - lastAttemptAt));
        return;
      }
      lastAttemptKey = key;
      lastAttemptAt = now;
      const buf = buffers.byKey(key);
      if (buf) buffers.ensureHydrated(buf.networkId, buf.target);
    };

    // A connection edge resets the throttle, so a flap within the window does not
    // defer rehydration. Also covers logout then login: module globals outlive the session.
    watch(connected, clearThrottle);

    // immediate: a cold launch can start with a persisted activeKey pointing at a shell.
    watch(
      needs,
      (n) => {
        if (n) attempt();
      },
      { immediate: true },
    );
  });
}
