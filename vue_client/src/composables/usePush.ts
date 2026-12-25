// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { api } from '../api.js';

type SWMessageListener = (data: unknown) => void;

let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
const messageListeners = new Set<SWMessageListener>();

// The server's last answer on whether it delivers to this endpoint. Kept with
// the endpoint because another tab can replace or drop the subscription.
let serverAnswer: { endpoint: string; delivers: boolean } | null = null;
// Bumped by everything that outdates a request in flight, so a slow answer
// can't overwrite a newer one.
let answerGen = 0;
let hideWired = false;

/**
 * Whether a push from this server reaches this browser; null when unknown.
 * The browser is asked each time; the server's half is the last heartbeat's.
 */
export async function pushReachesThisBrowser(): Promise<boolean | null> {
  // Without the permission the browser shows nothing, subscription or not.
  if (!isSupported() || Notification.permission !== 'granted') return false;
  const endpoint = await lookupEndpoint();
  if (endpoint === undefined) return null;
  if (endpoint === null) return false;
  if (serverAnswer?.endpoint === endpoint) return serverAnswer.delivers;
  // A subscription the server hasn't been asked about: ask, for next time.
  heartbeat().catch(() => {});
  return null;
}

export function resetPushState(): void {
  answerGen++;
  serverAnswer = null;
}

// The server can drop or disable a subscription at any time. Ask again each
// time the tab is hidden, which is when the answer starts to matter.
function wireHiddenRecheck(): void {
  if (hideWired || typeof document === 'undefined') return;
  hideWired = true;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) heartbeat().catch(() => {});
  });
}

export function isSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export async function registerSW(): Promise<ServiceWorkerRegistration | null> {
  if (!isSupported()) return null;
  wireHiddenRecheck();
  if (registrationPromise) {
    // Registered under an earlier session: ask again for this one.
    if (!serverAnswer) heartbeat().catch(() => {});
    return registrationPromise;
  }
  registrationPromise = navigator.serviceWorker
    .register('/sw.js')
    .then(async () => {
      const reg = await navigator.serviceWorker.ready;
      navigator.serviceWorker.addEventListener('message', onSWMessage);
      // Keeps last_seen_at tracking activity: push delivery only fires when no
      // client is visible.
      heartbeat().catch(() => {
        /* ignore */
      });
      return reg;
    })
    .catch((err) => {
      console.warn('[push] service worker registration failed:', err);
      registrationPromise = null;
      return null;
    });
  return registrationPromise;
}

async function heartbeat(): Promise<void> {
  const endpoint = await getCurrentEndpoint();
  if (!endpoint) return;
  const gen = answerGen;
  // A failed request leaves the answer as it was: no reply is not a "no".
  const { present, enabled } = await api<{ present?: boolean; enabled?: boolean }>(
    '/api/push/heartbeat',
    { method: 'POST', body: { endpoint } },
  );
  if (gen !== answerGen || typeof present !== 'boolean') return;
  // A row the server disabled after failed deliveries is held but not sent to.
  serverAnswer = { endpoint, delivers: present && enabled !== false };
}

function onSWMessage(event: MessageEvent): void {
  const data = event.data;
  if (!data) return;
  for (const listener of messageListeners) {
    try {
      listener(data);
    } catch (_) {
      /* ignore */
    }
  }
}

export function onSWPushMessage(listener: SWMessageListener): () => void {
  messageListeners.add(listener);
  return () => messageListeners.delete(listener);
}

export async function ensurePermission(): Promise<string> {
  if (!('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  if (Notification.permission === 'denied') return 'denied';
  return Notification.requestPermission();
}

// An AbortError is the browser failing to reach its own push service, before
// this server is involved; the browser's own text points people at their server
// config. Brave ships with Google's push service turned off.
export function subscribeErrorMessage(err: unknown, isBrave = false): string {
  const detail = err instanceof Error ? err.message : '';
  if (!(err instanceof Error) || err.name !== 'AbortError') return detail || 'failed to enable';
  const hint = isBrave
    ? 'Brave couldn\'t reach its push service. Turn on "Use Google services for push messaging" in brave://settings/privacy and restart Brave.'
    : "This browser couldn't reach its push service. A DNS filter, ad blocker or firewall may be blocking it.";
  return detail ? `${hint} (${detail})` : hint;
}

export async function enable(): Promise<PushSubscription> {
  if (!isSupported()) throw new Error('push not supported in this browser');
  const reg = await registerSW();
  if (!reg) throw new Error('service worker failed to register');
  const permission = await ensurePermission();
  if (permission !== 'granted') throw new Error(`notification permission ${permission}`);
  const { publicKey } = await api<{ publicKey: string }>('/api/push/config');
  let sub: PushSubscription;
  try {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey) as unknown as BufferSource,
    });
  } catch (err) {
    throw new Error(subscribeErrorMessage(err, 'brave' in navigator), { cause: err });
  }
  const json = sub.toJSON();
  await api('/api/push/subscriptions', {
    method: 'POST',
    body: {
      endpoint: json.endpoint,
      keys: json.keys,
      userAgent: navigator.userAgent,
    },
  });
  answerGen++;
  serverAnswer = { endpoint: sub.endpoint, delivers: true };
  return sub;
}

export async function disable(): Promise<void> {
  if (!isSupported()) return;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return;
  try {
    await api('/api/push/subscriptions', {
      method: 'DELETE',
      body: { endpoint: sub.endpoint },
    });
  } catch (_) {
    /* ignore */
  }
  await sub.unsubscribe();
  answerGen++;
  serverAnswer = null;
}

export async function getCurrentEndpoint(): Promise<string | null> {
  return (await lookupEndpoint()) ?? null;
}

// null is the browser saying it has no subscription; undefined is the lookup
// failing, which says nothing either way.
async function lookupEndpoint(): Promise<string | null | undefined> {
  if (!isSupported()) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return null;
    const sub = await reg.pushManager.getSubscription();
    return sub?.endpoint || null;
  } catch {
    return undefined;
  }
}
