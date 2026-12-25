// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Which endpoints are push.lurker.chat (lurker-dev/RELAY_PLAN.md §5a). Imports
// nothing, so both the opt-in (relay.ts) and the database layer can use it.

const DEFAULT_RELAY_URL = 'https://push.lurker.chat';

// The override is for developing the relay against a local server. https only:
// web-push sends every endpoint over https whatever its scheme says.
function parseRelayUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`LURKER_PUSH_RELAY_URL is not a URL: ${raw}`);
  }
  if (url.protocol !== 'https:') {
    throw new Error(`LURKER_PUSH_RELAY_URL must be https: ${raw}`);
  }
  return url;
}

// Matched on host alone: web-push sends every endpoint with https.request, so
// any scheme or port on that host reaches the relay. URL keeps a trailing dot,
// which is the same host to DNS and TLS.
function bareHost(url: URL): string {
  return url.hostname.replace(/\.+$/, '');
}

const relayUrl = parseRelayUrl(process.env.LURKER_PUSH_RELAY_URL || DEFAULT_RELAY_URL);
export const RELAY_ORIGIN = relayUrl.origin;
// The official relay stays covered under an override, so rows filed before it
// was set don't slip out from under the opt-in.
const RELAY_HOSTS = new Set([bareHost(new URL(DEFAULT_RELAY_URL)), bareHost(relayUrl)]);

export function isRelayEndpoint(endpoint: string): boolean {
  try {
    return RELAY_HOSTS.has(bareHost(new URL(endpoint)));
  } catch {
    return false;
  }
}

/**
 * `/relay-to/{apns|fcm}/…` carries the phone's APNs/FCM token
 * (lurker-dev/RELAY_PLAN.md §6.2), so it is the same URL whichever account the
 * phone is signed in as.
 */
export function namesRelayDevice(endpoint: string): boolean {
  if (!isRelayEndpoint(endpoint)) return false;
  try {
    return /^\/relay-to\/(apns|fcm)\//.test(new URL(endpoint).pathname);
  } catch {
    return false;
  }
}
