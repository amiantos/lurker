// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The transport seam (#490): what pushService needs from Web Push, APNs and FCM
// to fan out.

import type { PushSubscription, PushTransport } from '../../db/pushSubscriptions.js';
import type { NotificationContent, PushPayload } from './notificationContent.js';

/**
 * - `permanent`: the device is gone (Web Push 404/410, APNs 410 Unregistered,
 *   FCM 404 UNREGISTERED). The row is deleted.
 * - `transient`: 429, 5xx, or no status. Never counts toward the disable
 *   threshold, or a short outage during a burst would disable healthy devices.
 * - `strike`: a concrete 4xx for this subscription. Enough consecutive strikes
 *   disable it (#441); any success resets the streak.
 *
 * A credential failure (APNs 403, FCM 401/403) is `transient`, never `strike`:
 * it fails for every device alike, so striking would disable them all.
 */
export type FailureClass = 'permanent' | 'transient' | 'strike';

export interface PushSender {
  readonly transport: PushTransport;

  /** Unconfigured transports are skipped: a self-hosted server has no APNs key. */
  isConfigured(): boolean;

  /** Why the transport is unconfigured, for a one-time log. */
  configHint(): string;

  /**
   * Throws on failure. Resolves with the push service's HTTP status when there
   * was one (#1272): the relay's 201 is the receipt that APNs/FCM accepted it.
   */
  send(
    sub: PushSubscription,
    payload: PushPayload,
    content: NotificationContent,
  ): Promise<number | void>;

  /** Pure: callers classify the same error more than once. */
  classify(err: unknown): FailureClass;

  /**
   * Called once per failed delivery, after classify(), to invalidate a cached
   * credential or drop a poisoned connection.
   */
  onFailure?(err: unknown, verdict: FailureClass): void;

  describe(err: unknown): string;
}
