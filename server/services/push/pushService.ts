// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import * as webpush from 'web-push';
import type { PushSubscription } from '../../db/pushSubscriptions.js';
import { prepareNotification, type PushPayload } from './notificationContent.js';
import { senderFor, warnUnconfiguredOnce } from './index.js';
import { relayAllows } from './relay.js';
import { resolveVapidSubject, type VapidSubject } from './vapidSubject.js';
import { recordPushLog, type PushLogSubject } from '../../db/pushLog.js';
import {
  listEnabledForUser,
  hasEnabledForUser,
  deleteById,
  disableSubscription,
  recordFailure,
  touchSubscription,
  getMeta,
  setMeta,
} from '../../db/pushSubscriptions.js';

const VAPID = resolveVapidSubject();

/** For the admin pane: whether Apple's push service accepts the VAPID subject. */
export function vapidSubjectStatus() {
  return VAPID;
}

// Called at boot rather than at import, so test files do not print it.
export function warnVapidSubject(v: VapidSubject = VAPID): void {
  if (v.ignored !== null) {
    console.warn(
      `[push] ignoring VAPID_SUBJECT "${v.ignored}": it needs to be mailto: an address ` +
        `on a public domain, or an https:// URL. Using "${v.subject}".`,
    );
  }
  if (!v.appleAccepts) {
    console.warn(
      `[push] VAPID subject "${v.subject}" has no public domain, so Safari and ` +
        'home-screen web apps on iPhone will refuse Web Push. Set VAPID_SUBJECT to ' +
        'mailto:you@yourdomain or https://yourdomain.',
    );
  }
}

// Consecutive 4xx rejections before a subscription is disabled (#441). 404/410 delete at once;
// 429/5xx and transport errors are not counted; a success resets the streak.
const MAX_CONSECUTIVE_FAILURES = 5;

let vapidConfigured = false;
let publicKey: string | null = null;
let privateKey: string | null = null;

function ensureVapid(): void {
  if (vapidConfigured) return;
  publicKey = getMeta('vapid_public');
  privateKey = getMeta('vapid_private');
  if (!publicKey || !privateKey) {
    const generated = webpush.generateVAPIDKeys();
    publicKey = generated.publicKey;
    privateKey = generated.privateKey;
    setMeta('vapid_public', publicKey);
    setMeta('vapid_private', privateKey);
    console.log('[push] generated new VAPID keypair');
  }
  webpush.setVapidDetails(VAPID.subject, publicKey, privateKey);
  vapidConfigured = true;
}

export function getPublicKey(): string | null {
  ensureVapid();
  return publicKey;
}

/** The server's VAPID identity, for signing the relay status check (push/relayStatus.ts). */
export function vapidCredentials(): { subject: string; publicKey: string; privateKey: string } {
  ensureVapid();
  return { subject: VAPID.subject, publicKey: publicKey!, privateKey: privateKey! };
}

export function hasSubscriptions(userId: number): boolean {
  return hasEnabledForUser(userId);
}

// Web Push: the host, which names the failing push service. A device token is a credential,
// so only a prefix is logged.
function describeSub(sub: PushSubscription): string {
  if (sub.transport === 'webpush') {
    try {
      return new URL(sub.endpoint).host;
    } catch {
      return 'invalid-endpoint';
    }
  }
  return `${sub.endpoint.slice(0, 8)}…`;
}

/** The push log's view of a payload (#1272): what it's about, never its text. */
function logSubject(message: PushPayload): PushLogSubject {
  return {
    kind: message.kind,
    networkId: message.networkId,
    networkName: message.networkName,
    target: message.target,
    nick: message.nick ?? null,
    messageId: message.messageId ?? null,
  };
}

/**
 * A push service's error body can echo the request URL, which for the relay carries the device
 * token; it is cut out before the text reaches the push log (#1272).
 */
function redactedFailure(sub: PushSubscription, verdict: string, described: string): string {
  const short = describeSub(sub);
  let text = described.split(sub.endpoint).join(short);
  // A relay endpoint's last path segment is the token; a body may echo just that.
  const tail = sub.endpoint.split('/').filter(Boolean).at(-1);
  if (tail && tail.length >= 16) text = text.split(tail).join(short);
  return `${verdict}: ${text}`.slice(0, 300);
}

function failureStatus(err: unknown): number | null {
  // web-push says statusCode; the APNs and FCM errors say status.
  const e = err as { statusCode?: unknown; status?: unknown } | null;
  const status = e?.statusCode ?? e?.status;
  return typeof status === 'number' ? status : null;
}

export async function deliver(
  userId: number,
  message: PushPayload,
): Promise<{ sent: number; dropped: number }> {
  ensureVapid();
  const subs = listEnabledForUser(userId);
  if (!subs.length) return { sent: 0, dropped: 0 };
  // Logging must never fail a push (#1272).
  const subject = logSubject(message);
  const log = (entry: Parameters<typeof recordPushLog>[1]) => {
    try {
      recordPushLog(userId, entry);
    } catch (err) {
      console.warn('[push] log write failed:', (err as Error)?.message || err);
    }
  };

  const { payload, content, fits } = prepareNotification(message);
  if (!fits) {
    // A refused send counts against the device, so an oversize push is dropped.
    console.warn(
      `[push] dropped a ${payload.kind} push for user ${userId}: over 4 KB even with ` +
        'its text cut (an extreme channel or nick name)',
    );
    log({ ...subject, outcome: 'suppressed', reason: 'oversize' });
    return { sent: 0, dropped: 0 };
  }

  // A transport with no credentials is skipped: attempting it would count failures against the
  // device and disable it. A relay endpoint is dropped while the admin has the relay off; the
  // opt-in is enforced here.
  const deliverable = subs.filter((sub) => {
    if (sub.transport === 'webpush' && !relayAllows(sub.endpoint)) {
      deleteById(sub.id, sub.user_id);
      log({
        ...subject,
        outcome: 'suppressed',
        reason: 'relay_off',
        transport: sub.transport,
        device: describeSub(sub),
      });
      return false;
    }
    const sender = senderFor(sub.transport);
    if (sender.isConfigured()) return true;
    warnUnconfiguredOnce(sender);
    log({
      ...subject,
      outcome: 'suppressed',
      reason: 'unconfigured',
      transport: sub.transport,
      device: describeSub(sub),
    });
    return false;
  });
  if (!deliverable.length) return { sent: 0, dropped: 0 };

  const results = await Promise.allSettled(
    deliverable.map((sub) => senderFor(sub.transport).send(sub, payload, content)),
  );
  let sent = 0;
  let dropped = 0;
  results.forEach((r, i) => {
    const sub = deliverable[i];
    if (r.status === 'fulfilled') {
      sent += 1;
      try {
        touchSubscription(sub.id);
      } catch (_) {
        /* ignore */
      }
      log({
        ...subject,
        outcome: 'sent',
        transport: sub.transport,
        device: describeSub(sub),
        status: r.value ?? null,
      });
      return;
    }
    dropped += 1;
    const sender = senderFor(sub.transport);
    const verdict = sender.classify(r.reason);
    log({
      ...subject,
      outcome: 'failed',
      reason: redactedFailure(sub, verdict, sender.describe(r.reason)),
      transport: sub.transport,
      device: describeSub(sub),
      status: failureStatus(r.reason),
    });
    // Side effects of a failure belong here: classify() is a pure verdict, also called for logging.
    sender.onFailure?.(r.reason, verdict);
    if (verdict === 'permanent') {
      deleteById(sub.id, sub.user_id);
      return;
    }
    if (verdict === 'transient') {
      // Network or provider trouble, or broken server credentials, which fail identically for
      // every device: not counted against this one. No console line, since a rate limit or 5xx
      // during a burst would write one per device per push.
      return;
    }
    // A rejection of this subscription. A re-subscribe re-enables a disabled one (#441).
    const failures = recordFailure(sub.id);
    if (failures >= MAX_CONSECUTIVE_FAILURES) {
      disableSubscription(sub.id);
      console.warn(
        `[push] disabled ${sub.transport} sub ${sub.id} (${describeSub(sub)}) after ` +
          `${failures} consecutive failures: ${sender.describe(r.reason)}`,
      );
      return;
    }
    console.warn(
      `[push] delivery failed for ${sub.transport} sub ${sub.id} (${describeSub(sub)}) ` +
        `[${failures}/${MAX_CONSECUTIVE_FAILURES}]: ${sender.describe(r.reason)}`,
    );
  });
  return { sent, dropped };
}
