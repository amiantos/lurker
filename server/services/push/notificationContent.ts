// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Composes the title, body and collapse tag of a push notification (#490).
// The strings match vue_client/public/sw.js byte for byte; sw.js prefers these when present.

import { stripFormatting } from '../textMatch.js';

export type PushPayloadKind =
  | 'dm'
  | 'highlight'
  | 'always_notify'
  | 'friend_online'
  | 'kicked'
  // POST /api/push/test (#1272). Clients render an unknown kind as title + body.
  | 'test';

export interface PushPayload {
  kind: PushPayloadKind;
  networkId: number;
  networkName: string;
  target: string;
  /** buffers(id) to open on tap (#744). Absent for synthetic events that are never persisted. */
  bufferId?: number;
  nick?: string | null;
  text?: string | null;
  time?: string;
  messageId?: number | null;
  /** friend_online only; always equals `target`. Kept for the sw.js/iOS payload shape. */
  displayName?: string | null;
  /** Unread-highlight total for the app icon; absent when it can't have changed. */
  badge?: number;
}

export interface NotificationContent {
  title: string;
  body: string;
  /**
   * Collapse key: a later notification with the same tag replaces the earlier one.
   * `tag` on Web Push, `aps.thread-id` on APNs, a data-map key on FCM.
   */
  tag: string;
}

/**
 * The Web Push message body; the FCM data map is the same keys stringified.
 * Omits the raw `text`: `body` carries it with formatting stripped, and the wire is capped at 4 KB.
 * Composed fields spread last, so they win a name clash.
 */
export type PushBody = Omit<PushPayload, 'text'> & NotificationContent;

export function pushBody(payload: PushPayload, content: NotificationContent): PushBody {
  const { text: _text, ...semantic } = payload;
  return { ...semantic, ...content };
}

/** Seconds before an undelivered push expires; web-push and FCM default to four weeks. */
export const PUSH_TTL_SECONDS = 48 * 60 * 60;

// Matches sw.js's legacyTitle byte for byte (the parity suite checks it). The "(as nick)" branch
// is dead, since displayName equals target, but a cached worker still carries it.
function friendOnlineTitle(payload: PushPayload): string {
  const name = payload.displayName || 'A friend';
  const parts: string[] = [];
  if (payload.target && String(payload.target).toLowerCase() !== name.toLowerCase()) {
    parts.push(`as ${payload.target}`);
  }
  if (payload.networkName) parts.push(payload.networkName);
  return `${name} came online${parts.length ? ` (${parts.join(' · ')})` : ''}`;
}

// `nick` is the kicker; a server-issued kick carries none (#968).
function kickedTitle(payload: PushPayload): string {
  const where = payload.target || 'a channel';
  const who = payload.nick ? `${payload.nick} kicked you` : 'You were kicked';
  return `${who} from ${where}${payload.networkName ? ` (${payload.networkName})` : ''}`;
}

function title(payload: PushPayload): string {
  // A DM is identified by its sender, so the target would repeat the nick.
  if (payload.kind === 'dm') {
    return `${payload.nick || 'someone'}${payload.networkName ? ' (' + payload.networkName + ')' : ''}`;
  }
  if (payload.kind === 'friend_online') return friendOnlineTitle(payload);
  if (payload.kind === 'kicked') return kickedTitle(payload);
  if (payload.kind === 'test') return 'Test notification';
  return `${payload.nick || 'someone'} in ${payload.target || ''}`;
}

/**
 * Cap on the body, in JSON-encoded UTF-8 bytes: control characters escape to six bytes each,
 * so raw bytes undercount. Every transport caps the whole message at 4 KB; over it, Web Push
 * answers 413 and FCM INVALID_ARGUMENT.
 */
export const MAX_PUSH_TEXT_BYTES = 1024;

/**
 * Measured like MAX_PUSH_TEXT_BYTES. The name is user-entered with no length limit and rides
 * twice (`networkName` and inside `title`).
 */
export const MAX_PUSH_NETWORK_NAME_BYTES = 128;

const ELLIPSIS = '…';
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** What `s` costs inside a JSON string, in UTF-8 bytes (no quotes). */
function jsonBytes(s: string): number {
  return Buffer.byteLength(JSON.stringify(s)) - 2;
}

/** Cuts between graphemes and marks the cut with an ellipsis. */
export function clampPushText(text: string, maxBytes = MAX_PUSH_TEXT_BYTES): string {
  if (jsonBytes(text) <= maxBytes) return text;
  const budget = maxBytes - jsonBytes(ELLIPSIS);
  let out = '';
  let bytes = 0;
  for (const { segment } of graphemes.segment(text)) {
    const size = jsonBytes(segment);
    if (bytes + size > budget) break;
    out += segment;
    bytes += size;
  }
  return `${out}${ELLIPSIS}`;
}

/**
 * MAX_PUSH_BODY_BYTES is set by the tightest transport: a relayed push is an APNs payload (4 KB)
 * holding the encrypted body base64url-encoded beside this placeholder alert. aes128gcm adds an
 * 86-byte header, a padding delimiter and a 16-byte tag (RFC 8188/8291).
 */
export const RELAY_APNS_WRAPPER = JSON.stringify({
  aps: { alert: { title: 'Lurker', body: 'New message' }, 'mutable-content': 1, sound: 'default' },
  p: '',
});
const APNS_PAYLOAD_BYTES = 4096;
const AES128GCM_OVERHEAD_BYTES = 86 + 1 + 16;
export const MAX_PUSH_BODY_BYTES =
  Math.floor(((APNS_PAYLOAD_BYTES - Buffer.byteLength(RELAY_APNS_WRAPPER)) * 3) / 4) -
  AES128GCM_OVERHEAD_BYTES;

/**
 * Shortens a push until its body fits MAX_PUSH_BODY_BYTES: text first, then title, then nick and
 * displayName. Routing fields (networkId, target, bufferId, tag) are never cut, since a shortened
 * target would open the wrong buffer, so `fits` can still be false.
 */
export function fitPushBody(
  payload: PushPayload,
  content: NotificationContent,
): { payload: PushPayload; content: NotificationContent; fits: boolean } {
  let p = payload;
  let c = content;
  const over = () => Buffer.byteLength(JSON.stringify(pushBody(p, c))) - MAX_PUSH_BODY_BYTES;
  const fields: [get: () => string, set: (v: string) => void][] = [
    [() => c.body, (v) => (c = { ...c, body: v })],
    [() => c.title, (v) => (c = { ...c, title: v })],
    [() => p.nick ?? '', (v) => (p = { ...p, nick: v })],
    [() => p.displayName ?? '', (v) => (p = { ...p, displayName: v })],
  ];
  for (const [get, set] of fields) {
    while (over() > 0 && get()) {
      const limit = jsonBytes(get()) - over();
      // Too little room for the ellipsis: empty the field.
      const next = limit < jsonBytes(ELLIPSIS) ? '' : clampPushText(get(), limit);
      if (next === get()) break;
      set(next);
    }
  }
  return { payload: p, content: c, fits: over() <= 0 };
}

/** Exported so the relay test vectors are built by the code the server sends with. */
export function prepareNotification(message: PushPayload): {
  payload: PushPayload;
  content: NotificationContent;
  fits: boolean;
} {
  const payload: PushPayload = {
    ...message,
    networkName: clampPushText(message.networkName, MAX_PUSH_NETWORK_NAME_BYTES),
  };
  return fitPushBody(payload, composeNotification(payload));
}

function bufferTag(payload: PushPayload): string {
  return `${payload.networkId || 0}::${(payload.target || '').toLowerCase()}`;
}

export function composeNotification(payload: PushPayload): NotificationContent {
  return {
    title: title(payload),
    // A native alert renders formatting codes as literal control characters (#606).
    // Clamped after stripping, so codes the body never carries do not count.
    body: clampPushText(stripFormatting(payload.text || '')),
    // Presence and kick get their own collapse keys, so they never replace, or are replaced by,
    // a message notification for the same buffer. The target is case-folded: IRC sends `Bob`
    // and `bob` for one buffer.
    tag:
      payload.kind === 'friend_online'
        ? `${bufferTag(payload)}::presence`
        : payload.kind === 'kicked'
          ? `${bufferTag(payload)}::kick`
          : payload.kind === 'test'
            ? 'test'
            : bufferTag(payload),
  };
}
