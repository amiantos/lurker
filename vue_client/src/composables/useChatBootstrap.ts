// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { onBeforeUnmount, onMounted, watch } from 'vue';
import { useNetworksStore } from '../stores/networks.js';
import { useSettingsStore } from '../stores/settings.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useToastsStore } from '../stores/toasts.js';
import { useOnboarding } from './useOnboarding.js';
import { startPresenceReporter, reportNow } from './usePresence.js';
import { attentionSettingChanged, onAttentionChange } from './useAttention.js';
import { flushMarkRead } from '../lib/markReadQueue.js';
import { registerSW, onSWPushMessage } from './usePush.js';
import { onJumpIntent } from './useJumpIntent.js';
import { connected, onSocketOpen } from './useSocket.js';
import { startAppBadge } from './useAppBadge.js';
import { startBufferHydration } from './useBufferHydration.js';
import { whenReady } from './deferredReady.js';
import type { Router } from 'vue-router';
import { useRouter } from 'vue-router';
import type { JumpTarget } from './useJumpToMessage.js';

// Module singleton: wired once across the Desktop<->Mobile shell swap.
let attentionWired = false;

// `kind` is the discriminator shared with the service-worker message channel.
export interface JumpPayload extends JumpTarget {
  kind: string;
}

export interface ChatBootstrapOptions {
  onJump?: (data: JumpPayload) => void;
}

/** Drops the consumed deep-link params through the router: a raw replaceState
 *  leaves vue-router's recorded location stale, and Settings' back target then
 *  re-fires the jump. router.replace treats an absent `hash` as "no hash". */
function stripQuery(router: Router, params: URLSearchParams): void {
  void router.replace({
    query: Object.fromEntries(params.entries()),
    hash: window.location.hash,
  });
}

/** The buffer id a `/buffer/<id>` path names, or null for any other route,
 *  a non-integer segment included. */
function bufferIdFromPath(pathname: string): number | null {
  const m = /^\/buffer\/([^/]+)\/?$/.exec(pathname);
  if (!m) return null;
  // No decodeURIComponent: a mangled link like `/buffer/%` would throw URIError
  // in this synchronous setup path and leave the chat shell unrendered.
  const n = Number(m[1]);
  return Number.isInteger(n) ? n : null;
}

// `/buffer/<id>?msg=<id>`: useBufferRoute activates the buffer and reports an
// unknown id, so this only recovers the message and gives up without a toast.
function consumeRouteJump(
  bufferId: number,
  params: URLSearchParams,
  buffers: ReturnType<typeof useBuffersStore>,
  router: Router,
  onJump: (data: JumpPayload) => void,
): () => void {
  const noop = (): void => {};
  const msg = params.get('msg');
  if (msg == null || msg === '') return noop;
  // Stripped, malformed or not, so a refresh doesn't re-jump.
  params.delete('msg');
  stripQuery(router, params);
  const messageId = Number(msg);
  if (!Number.isFinite(messageId)) return noop;

  // byId, not the bufferKeyForId index: the wait below needs a reactive read.
  const resolve = (): JumpPayload | null => {
    const buf = buffers.byId(bufferId);
    // networkId null is an app-scoped buffer (the system console), which has no
    // per-message jump.
    if (!buf || buf.networkId == null) return null;
    return { kind: 'jump', networkId: buf.networkId, target: buf.target, messageId };
  };
  return whenReady(
    () => connected.value && resolve() != null,
    () => {
      // The user may have navigated elsewhere in-shell during the wait; firing
      // then would yank them back to the link's buffer.
      const current = router.currentRoute.value;
      if (current.name !== 'buffer' || current.params.id !== String(bufferId)) return;
      const payload = resolve();
      if (payload) onJump(payload);
    },
  );
}

// A PWA launched from closed gets its jump target through the URL; a
// postMessage would race the not-yet-registered listener.
// `/buffer/<id>?msg=<id>` is the current form (#744). Legacy `/?net&buf&msg`
// stays until installed service workers have rolled over.
// Returns a disposer for the readiness wait.
export function consumeColdStartJump(
  buffers: ReturnType<typeof useBuffersStore>,
  router: Router,
  onJump: (data: JumpPayload) => void,
): () => void {
  const noop = (): void => {};
  const params = new URLSearchParams(window.location.search);
  const routeBufferId = bufferIdFromPath(window.location.pathname);
  const net = params.get('net');
  const buf = params.get('buf');
  if (routeBufferId != null)
    return consumeRouteJump(routeBufferId, params, buffers, router, onJump);
  if (!net || !buf) return noop;
  const networkId = Number(net);
  if (!Number.isFinite(networkId)) return noop;

  const msg = params.get('msg');
  params.delete('net');
  params.delete('buf');
  params.delete('msg');
  stripQuery(router, params);

  // A malformed ?msg becomes null, not NaN: NaN passes the downstream
  // `messageId == null` check.
  const parsed = msg != null && msg !== '' ? Number(msg) : null;
  const messageId = parsed != null && Number.isFinite(parsed) ? parsed : null;

  const payload: JumpPayload = { kind: 'jump', networkId, target: buf, messageId };
  return whenReady(
    () => connected.value && buffers.isOpen(networkId, buf),
    () => onJump(payload),
    () => {
      // The buffer never re-opened, e.g. it was closed before the app was killed.
      // The URL is already stripped, so the toast is the only trace of the intent.
      useToastsStore().push({
        kind: 'info',
        title: messageId != null ? 'Couldn’t open that message' : 'Couldn’t open that conversation',
        body: '',
        ttlMs: 5000,
      });
    },
  );
}

// Post-login bootstrap shared by the Desktop and Mobile shells. onJump fires for
// push notification clicks (warm and cold) and in-app toast clicks (#444).
export function useChatBootstrap({ onJump }: ChatBootstrapOptions = {}): void {
  const networks = useNetworksStore();
  const settings = useSettingsStore();
  const buffers = useBuffersStore();
  const router = useRouter();
  const onboarding = useOnboarding();
  const disposers: Array<() => void> = [];

  // Wired synchronously in setup: registering after the onMounted await would
  // race a fast shell unmount and leak the listeners.
  if (onJump) {
    disposers.push(
      onSWPushMessage((data) => {
        const d = data as any;
        if (d?.kind === 'jump') onJump(d as JumpPayload);
      }),
    );
    disposers.push(onJumpIntent(onJump));
    disposers.push(consumeColdStartJump(buffers, router, onJump));
  }

  onMounted(async () => {
    // The first-run flow needs both fetches answered. Settings is not awaited in
    // sequence so it cannot hold up the networks fetch.
    const settingsReady = settings.loaded ? Promise.resolve() : settings.fetchAll().catch(() => {});
    // Swallowed: a reject would abort the rest of onMounted. evaluate() reads the
    // stores' `loaded` flags and fails closed.
    await networks.fetchAll().catch(() => {});
    void settingsReady.then(() => onboarding.evaluate());
    startPresenceReporter();
    reportNow();
    if (!attentionWired) {
      attentionWired = true;
      onAttentionChange((attended) => {
        if (attended) buffers.resumeReading();
        else {
          // A hidden or idle tab may never run its timer: say what was read now.
          flushMarkRead();
          buffers.pauseReading();
        }
      });
      // Closing the tab: the pointer held back is still owed (#1721).
      window.addEventListener('pagehide', flushMarkRead);
      // One that could not go while the socket was down goes on the next. Also
      // now: the socket may have reopened while the fetch above was awaited.
      onSocketOpen(flushMarkRead);
      flushMarkRead();
      watch(() => settings.effective('client.idle.delay_seconds'), attentionSettingChanged);
    }
    startBufferHydration();
    startAppBadge();
    // Registered unconditionally so an already-subscribed device keeps receiving
    // push; subscribing is gated by a Settings button.
    registerSW().catch(() => {
      /* ignore */
    });
  });

  // The Desktop<->Mobile shell swap remounts this composable.
  onBeforeUnmount(() => {
    for (const dispose of disposers) dispose();
    disposers.length = 0;
  });
}
