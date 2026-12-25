// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { onBeforeUnmount, watch } from 'vue';
import { useRoute, useRouter, type Router } from 'vue-router';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore, bufferKey } from '../stores/buffers.js';
import { useToastsStore } from '../stores/toasts.js';
import { SYSTEM_KEY } from '../lib/virtualBuffers.js';
import { connected } from './useSocket.js';
import { whenReady } from './deferredReady.js';
import { shouldPushBuffer } from '../utils/bufferNav.js';

// Two-way binding between the active buffer and the URL (#744). The PWA back
// gesture (iOS edge swipe, Android back) calls history.back(), so it needs no
// code of its own (#200). Independent of navHistory (#309): neither reads the other.

// Buffer id of a push that has not landed. router.push resolves asynchronously,
// so the route still names the old buffer for a tick and cannot guard a second push.
let inFlightId: number | null = null;

/** Only the buffer route counts: `/buffer/7/members` must not read as already
 *  at buffer 7, or a jump to that buffer stays behind the member list. */
function currentRouteBufferId(router: Router): number | null {
  const current = router.currentRoute.value;
  if (current.name !== 'buffer') return null;
  const raw = current.params.id;
  if (typeof raw !== 'string') return null;
  const n = Number(raw);
  return Number.isInteger(n) ? n : null;
}

export function pushBuffer(router: Router, id: number): void {
  // Shares the watcher's predicate: a separate route check here would read the
  // stale route while another push is in flight and drop the latest activation.
  // Only the route reader differs: this one
  // name-gates to 'buffer', so a push from the member list leaves it.
  if (!shouldPushBuffer(id, currentRouteBufferId(router), inFlightId)) return;
  inFlightId = id;
  void router.push(`/buffer/${id}`).finally(() => {
    if (inFlightId === id) inFlightId = null;
  });
}

export function useBufferRoute(): void {
  const router = useRouter();
  const route = useRoute();
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  const toasts = useToastsStore();

  // Cancels the deferred resolver below; at most one is in flight. Nulled before
  // invoking so a cancel that navigates cannot re-enter and cancel its successor.
  let cancelPending: (() => void) | null = null;
  function clearPending(): void {
    const cancel = cancelPending;
    cancelPending = null;
    cancel?.();
  }

  // Null at `/` and for a non-numeric id. Not name-gated, unlike
  // currentRouteBufferId: for the outbound watcher `/buffer/7/members` is
  // already at 7, so an activation echoing onto it does not push the chat over it.
  function routeId(): number | null {
    const raw = route.params.id;
    if (typeof raw !== 'string' || raw === '') return null;
    const n = Number(raw);
    return Number.isInteger(n) ? n : null;
  }

  // Watches the (key, id) pair: an optimistically created buffer has no id
  // until the server answers, and the watcher re-fires when it lands. Push,
  // not replace, so the previous buffer keeps its history entry.
  watch(
    // 'none' and 'pending' stay distinct so the transition between them fires
    // the watcher.
    (): 'none' | 'pending' | 'system' | number => {
      const key = networks.activeKey;
      if (!key) return 'none';
      const buf = buffers.byKey(key);
      if (!buf) return 'pending';
      // App-scoped (networkId null): addressed by name, since it may have no
      // row id yet.
      if (buf.networkId == null) return 'system';
      return buf.id ?? 'pending';
    },
    (id) => {
      if (id === 'none') {
        // activeKey nulls only when the buffer closed or its network was
        // removed. Replace, so the dead buffer is not reachable by Forward.
        clearPending();
        if (route.path !== '/') void router.replace('/');
        return;
      }
      if (id === 'pending') {
        // The activation still cancels a pending resolution; otherwise a dead
        // /buffer/<id> times out into a toast and a replace('/') under the user.
        clearPending();
        return;
      }
      if (id === 'system') {
        clearPending();
        // Push, not replace, so Back returns to the buffer the user came from.
        // This watcher flushes before MobileChat's own push, so a replace here wins.
        if (route.name !== 'system') void router.push('/system');
        return;
      }
      if (!shouldPushBuffer(id, routeId(), inFlightId)) return;
      clearPending();
      pushBuffer(router, id);
    },
  );

  // Resolves through the store's reactive `byId`, not the bufferKeyForId Map,
  // which Vue cannot track: on a cold launch the ids land after the socket
  // connects and the deferred watcher has to re-fire.
  function open(id: number): boolean {
    const buf = buffers.byId(id);
    if (!buf) return false;
    const key = bufferKey(buf.networkId, buf.target);
    if (key !== networks.activeKey) buffers.activate(buf.networkId, buf.target);
    return true;
  }

  watch(
    // Name and id: `/`, `/system` and `/buffer/:id` are distinct destinations,
    // and two of them carry no id.
    () => `${String(route.name)}|${String(route.params.id ?? '')}`,
    () => {
      if (route.name === 'system') {
        clearPending();
        if (networks.activeKey !== SYSTEM_KEY) buffers.activate(null, SYSTEM_KEY);
        return;
      }
      const id = routeId();
      clearPending();
      // A non-numeric `/buffer/x` names no buffer; drop it back to `/`.
      if (id == null) {
        if (route.params.id != null) {
          void router.replace('/');
          return;
        }
        // At `/` an active buffer with an id stays active. An id-less one (an
        // optimistic DM) has no URL and the mobile shell shows it on every
        // route, so landing here means the user backed out of it: deactivate.
        const activeKey = networks.activeKey;
        const active = activeKey ? buffers.byKey(activeKey) : null;
        if (active && active.networkId != null && active.id == null) buffers.leaveActive();
        return;
      }

      if (open(id)) return;
      // Unknown id: a cold start before buffers arrive over the WS, or a buffer
      // this account no longer has. Wait for the first, time out into the second.
      cancelPending = whenReady(
        () => connected.value && buffers.byId(id) != null,
        () => open(id),
        () => {
          // The user may have navigated elsewhere by now.
          if (routeId() !== id) return;
          toasts.push({
            kind: 'info',
            title: 'Couldn’t open that conversation',
            body: '',
            ttlMs: 5000,
          });
          // Nothing is activated here: that fires the outbound watcher, whose
          // push cancels this replace and leaves the dead URL one Back press away.
          void router.replace('/');
        },
      );
    },
    // immediate: the launch URL is the cold-start deep link. Default 'pre' flush:
    // 'sync' would run activate()'s side effects inside the route mutation, and the
    // flash on Safari's back gesture is a cached snapshot no flush timing fixes.
    { immediate: true },
  );

  // Navigating to `/` does not deactivate: `/` is the list screen, and clearing
  // activeKey would run activate()'s mark-read, divider snapshot and detached
  // cleanup. The phone shell leaves the buffer itself (MobileChat, #1527).

  onBeforeUnmount(clearPending);
}
