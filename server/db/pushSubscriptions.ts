// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { namesRelayDevice } from '../services/push/relayOrigin.js';

/**
 * `webpush` is a push-service URL plus an ECDH keypair (RFC 8291); `apns` and
 * `fcm` are opaque per-install device tokens with no keypair (#490). Consumers
 * derive from these arrays so a new transport fails to compile where unhandled.
 */
export const PUSH_TRANSPORTS = ['webpush', 'apns', 'fcm'] as const;
export type PushTransport = (typeof PUSH_TRANSPORTS)[number];

export const NATIVE_TRANSPORTS = ['apns', 'fcm'] as const satisfies readonly PushTransport[];
export type NativeTransport = (typeof NATIVE_TRANSPORTS)[number];

export function isPushTransport(value: unknown): value is PushTransport {
  return PUSH_TRANSPORTS.includes(value as PushTransport);
}

export function isNativeTransport(value: unknown): value is NativeTransport {
  return NATIVE_TRANSPORTS.includes(value as NativeTransport);
}

export interface PushSubscriptionRow {
  id: number;
  user_id: number;
  endpoint: string;
  transport: string;
  p256dh: string | null;
  auth: string | null;
  user_agent: string | null;
  enabled: number;
  created_at: string;
  last_seen_at: string;
  fail_count: number;
}

interface PushSubscriptionBase {
  id: number;
  user_id: number;
  endpoint: string;
  user_agent: string | null;
  enabled: boolean;
  created_at: string;
  last_seen_at: string;
  fail_count: number;
}

export type PushSubscription =
  | (PushSubscriptionBase & { transport: 'webpush'; p256dh: string; auth: string })
  | (PushSubscriptionBase & { transport: 'apns' | 'fcm'; p256dh: null; auth: null });

function rowToSub(row: PushSubscriptionRow | undefined): PushSubscription | null {
  if (!row) return null;
  const base: PushSubscriptionBase = {
    id: row.id,
    user_id: row.user_id,
    endpoint: row.endpoint,
    user_agent: row.user_agent,
    enabled: !!row.enabled,
    created_at: row.created_at,
    last_seen_at: row.last_seen_at,
    fail_count: row.fail_count ?? 0,
  };
  if (!isPushTransport(row.transport)) {
    // Possibly written by a newer server before a downgrade; the row is left for it.
    console.warn(`[push] ignoring subscription ${row.id}: unknown transport ${row.transport}`);
    return null;
  }
  if (row.transport === 'webpush') {
    if (row.p256dh == null || row.auth == null) {
      // Skipped rather than thrown so the fan-out to the user's other devices continues.
      console.warn(`[push] ignoring webpush subscription ${row.id}: missing keys`);
      return null;
    }
    return { ...base, transport: 'webpush', p256dh: row.p256dh, auth: row.auth };
  }
  return { ...base, transport: row.transport, p256dh: null, auth: null };
}

export function listEnabledForUser(userId: number): PushSubscription[] {
  return (
    db
      .prepare('SELECT * FROM push_subscriptions WHERE user_id = ? AND enabled = 1')
      .all(userId) as PushSubscriptionRow[]
  )
    .map(rowToSub)
    .filter((s): s is PushSubscription => s !== null);
}

export function hasEnabledForUser(userId: number): boolean {
  return !!db
    .prepare('SELECT 1 FROM push_subscriptions WHERE user_id = ? AND enabled = 1 LIMIT 1')
    .get(userId);
}

export function listAllForUser(userId: number): PushSubscription[] {
  return (
    db
      .prepare('SELECT * FROM push_subscriptions WHERE user_id = ? ORDER BY id')
      .all(userId) as PushSubscriptionRow[]
  )
    .map(rowToSub)
    .filter((s): s is PushSubscription => s !== null);
}

export function getByEndpoint(endpoint: string): PushSubscription | null {
  return rowToSub(
    db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').get(endpoint) as
      | PushSubscriptionRow
      | undefined,
  );
}

export type SubscriptionInput =
  | {
      transport: 'webpush';
      endpoint: string;
      p256dh: string;
      auth: string;
      userAgent?: string | null;
    }
  | { transport: 'apns' | 'fcm'; endpoint: string; userAgent?: string | null };

// A cross-user endpoint collision is resolved by transport (#490):
// - webpush: two users of one browser get the same endpoint, so a rebind would
//   steal the other user's notifications. Refused.
// - apns/fcm: the token names an app install with one signed-in user, so the
//   phone changed hands. Rebinds; refusing would leave the new user unpushable
//   after a sign-out that failed to deregister.
// - push.lurker.chat endpoint: the URL carries the device token, so it names an
//   install too. Rebinds.
// A rebind needs both the stored row and the caller to be native, or both to be a
// relay endpoint. Testing only the transport the caller declares would let a
// claim of `apns` with someone else's push URL take their subscription.
//
// `oauthTokenId` is the registering OAuth token (#891), null for a session. The
// column cascades from oauth_tokens, so revoking an app deletes its registrations;
// otherwise a revoked app would keep receiving message content.
export function upsertSubscription(
  userId: number,
  input: SubscriptionInput,
  oauthTokenId: number | null = null,
): { ok: true; sub: PushSubscription | null } | { ok: false; error: string } {
  const { transport, endpoint, userAgent } = input;
  const p256dh = transport === 'webpush' ? input.p256dh : null;
  const auth = transport === 'webpush' ? input.auth : null;

  const existing = getByEndpoint(endpoint);
  if (existing && existing.user_id !== userId) {
    const bothNative = existing.transport !== 'webpush' && transport !== 'webpush';
    // The stored row's endpoint is this endpoint, so this tests the row.
    const bothRelay =
      existing.transport === 'webpush' && transport === 'webpush' && namesRelayDevice(endpoint);
    if (!bothNative && !bothRelay) return { ok: false, error: 'endpoint_owned_by_other_user' };
  }
  if (existing) {
    db.prepare(
      `
      UPDATE push_subscriptions
      SET user_id = ?, transport = ?, p256dh = ?, auth = ?,
          user_agent = COALESCE(?, user_agent),
          oauth_token_id = ?,
          enabled = 1, fail_count = 0,
          last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE endpoint = ?
    `,
    ).run(userId, transport, p256dh, auth, userAgent || null, oauthTokenId, endpoint);
    return { ok: true, sub: getByEndpoint(endpoint) };
  }
  db.prepare(
    `
    INSERT INTO push_subscriptions
      (user_id, endpoint, transport, p256dh, auth, user_agent, oauth_token_id,
       created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?,
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  `,
  ).run(userId, endpoint, transport, p256dh, auth, userAgent || null, oauthTokenId);
  return { ok: true, sub: getByEndpoint(endpoint) };
}

// Called on page load: a delivery only fires when no client is visible, so the
// last_seen_at it writes cannot stand for activity.
export function heartbeatByEndpoint(userId: number, endpoint: string): boolean {
  const result = db
    .prepare(
      `
    UPDATE push_subscriptions
    SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE user_id = ? AND endpoint = ?
  `,
    )
    .run(userId, endpoint);
  return result.changes > 0;
}

export function isEnabledByEndpoint(userId: number, endpoint: string): boolean {
  return !!db
    .prepare('SELECT 1 FROM push_subscriptions WHERE user_id = ? AND endpoint = ? AND enabled = 1')
    .get(userId, endpoint);
}

export function deleteByEndpoint(userId: number, endpoint: string): void {
  db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(
    userId,
    endpoint,
  );
}

/**
 * Matched in JS rather than with LIKE so it is the same URL-origin check the
 * registration route applies; a SQL prefix match would miss case or a default port.
 */
function webpushRowsWhere(
  match: (endpoint: string) => boolean,
  enabledOnly = false,
): { id: number }[] {
  const rows = db
    .prepare(
      `SELECT id, endpoint FROM push_subscriptions WHERE transport = 'webpush'` +
        (enabledOnly ? ' AND enabled = 1' : ''),
    )
    .all() as { id: number; endpoint: string }[];
  return rows.filter((r) => match(r.endpoint));
}

/** Counts enabled rows only. */
export function countWebPushWhere(match: (endpoint: string) => boolean): number {
  return webpushRowsWhere(match, true).length;
}

export function deleteWebPushWhere(match: (endpoint: string) => boolean): number {
  const del = db.prepare('DELETE FROM push_subscriptions WHERE id = ?');
  return db.transaction(() => {
    let n = 0;
    for (const { id } of webpushRowsWhere(match)) n += del.run(id).changes;
    return n;
  })();
}

export function deleteById(id: number, userId: number): void {
  db.prepare('DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?').run(id, userId);
}

/**
 * For account recovery (#855): a subscription has no link to the session that
 * created it, so a hostile device would keep receiving message content.
 */
export function deleteAllForUser(userId: number): number {
  return db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(userId).changes;
}

export function touchSubscription(id: number): void {
  // The Z suffix makes the value parse as UTC; datetime('now') has no TZ marker
  // and Date.parse() reads it as local time. Success clears the failure streak (#441).
  db.prepare(
    "UPDATE push_subscriptions SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), fail_count = 0 WHERE id = ?",
  ).run(id);
}

// Returns the new consecutive-failure count (#441); a success or re-subscribe
// resets it.
export function recordFailure(id: number): number {
  db.prepare('UPDATE push_subscriptions SET fail_count = fail_count + 1 WHERE id = ?').run(id);
  const row = db.prepare('SELECT fail_count FROM push_subscriptions WHERE id = ?').get(id) as
    | { fail_count: number }
    | undefined;
  return row?.fail_count ?? 0;
}

// The row is kept so a later re-subscribe re-enables it (#441).
export function disableSubscription(id: number): void {
  db.prepare('UPDATE push_subscriptions SET enabled = 0 WHERE id = ?').run(id);
}

// app_meta single-key store for VAPID config
export function getMeta(key: string): string | null {
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setMeta(key: string, value: string): void {
  db.prepare(
    `
    INSERT INTO app_meta (key, value) VALUES (?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value
  `,
  ).run(key, value);
}
