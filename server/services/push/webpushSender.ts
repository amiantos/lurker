// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import * as webpush from 'web-push';
import type { PushSubscription } from '../../db/pushSubscriptions.js';
import {
  PUSH_TTL_SECONDS,
  pushBody,
  type NotificationContent,
  type PushPayload,
} from './notificationContent.js';
import type { FailureClass, PushSender } from './types.js';

interface WebPushErrorish {
  statusCode?: number;
  message?: string;
  body?: string;
}

// deliver() hands one `content` object to every subscription of a push, so
// keying on its identity serializes the body once per push, not once per device.
// A WeakMap, so the entry dies with the push.
const bodyCache = new WeakMap<NotificationContent, string>();

export function webpushBody(payload: PushPayload, content: NotificationContent): string {
  const cached = bodyCache.get(content);
  if (cached !== undefined) return cached;
  const body = JSON.stringify(pushBody(payload, content));
  bodyCache.set(content, body);
  return body;
}

/**
 * `high` urgency for a message: at `normal` a push service may hold it for a
 * dozing phone (Android's Doze, on FCM's Web Push endpoint), and a relay reads
 * urgency as APNs/FCM priority (#1045). A came-online stays `normal`, so a
 * flapping favorite does not wake a dozing phone.
 *
 * No `Topic`: Chrome's Web Push runs on FCM, which takes the topic as a collapse
 * key and keeps at most four per offline device, dropping the rest arbitrarily.
 */
function webpushOptions(payload: PushPayload): webpush.RequestOptions {
  return { TTL: PUSH_TTL_SECONDS, urgency: payload.kind === 'friend_online' ? 'normal' : 'high' };
}

export const webpushSender: PushSender = {
  transport: 'webpush',

  // VAPID keys are generated on demand, so Web Push is always configured.
  isConfigured: () => true,
  configHint: () => '',

  async send(
    sub: PushSubscription,
    payload: PushPayload,
    content: NotificationContent,
  ): Promise<number> {
    if (sub.transport !== 'webpush') {
      // Unreachable: pushService dispatches by sub.transport. Narrows the union.
      throw new Error(`webpushSender received a ${sub.transport} subscription`);
    }
    const res = await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      webpushBody(payload, content),
      webpushOptions(payload),
    );
    return res.statusCode;
  },

  classify(err: unknown): FailureClass {
    const status = (err as WebPushErrorish)?.statusCode;
    if (status === 404 || status === 410) return 'permanent';
    // No statusCode is a transport-level error (DNS, connect, timeout).
    if (status == null || status === 429 || status >= 500) return 'transient';
    return 'strike';
  },

  describe(err: unknown): string {
    const e = err as WebPushErrorish;
    const body = typeof e?.body === 'string' ? e.body.slice(0, 500) : '';
    return `status=${e?.statusCode ?? '?'} message=${e?.message || String(err)} body=${body}`;
  },
};
