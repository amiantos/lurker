// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// FCM v1 over fetch: an RS256 service-account assertion is traded with Google
// for an OAuth2 access token (#490).

import type { PushSubscription } from '../../db/pushSubscriptions.js';
import {
  PUSH_TTL_SECONDS,
  pushBody,
  type NotificationContent,
  type PushPayload,
} from './notificationContent.js';
import type { FailureClass, PushSender } from './types.js';
import { configuredFcm } from './credentials.js';
import { signJwt, TokenCache } from './jwt.js';

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const ASSERTION_LIFETIME_SECONDS = 3600;
const REQUEST_TIMEOUT_MS = 10_000;

export class FcmError extends Error {
  constructor(
    readonly status: number | null,
    /** Google's machine-readable error status, e.g. 'UNREGISTERED'. */
    readonly reason: string | null,
    message: string,
    /** Google named the registration token as the bad argument, not the message. */
    readonly tokenRejected = false,
  ) {
    super(message);
    this.name = 'FcmError';
  }
}

interface FcmErrorBody {
  error?: {
    status?: string;
    message?: string;
    details?: { '@type'?: string; errorCode?: string; fieldViolations?: { field?: string }[] }[];
  };
}

// FCM's own code (UNREGISTERED, SENDER_ID_MISMATCH, …) is in a `details` FcmError
// entry. `error.status` is only the gRPC status: a dead token reads NOT_FOUND and
// a foreign-project token PERMISSION_DENIED, which looks like a credential failure.
function fcmErrorCode(body: FcmErrorBody): string | null {
  const entry = (body.error?.details ?? []).find((d) => d['@type']?.endsWith('.FcmError'));
  return entry?.errorCode ?? null;
}

// INVALID_ARGUMENT covers a bad token and a bad message (over 4 KB, a reserved
// data key). Only a bad token may read as permanent: otherwise one payload bug
// deletes every Android device that received it.
function namesTheToken(body: FcmErrorBody): boolean {
  const error = body.error;
  if (!error) return false;
  const violations = (error.details ?? []).flatMap((d) => d.fieldViolations ?? []);
  if (violations.some((v) => v.field === 'message.token')) return true;
  return /registration token/i.test(error.message ?? '');
}

const accessToken = new TokenCache(async () => {
  const creds = configuredFcm();
  if (!creds) throw new Error('FCM is not configured');
  const now = Math.floor(Date.now() / 1000);
  const assertion = signJwt(
    'RS256',
    {},
    {
      iss: creds.clientEmail,
      scope: FCM_SCOPE,
      aud: OAUTH_TOKEN_URL,
      iat: now,
      exp: now + ASSERTION_LIFETIME_SECONDS,
    },
    creds.privateKeyPem,
  );
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new FcmError(
      res.status,
      'OAUTH_FAILED',
      `FCM token exchange failed: ${text.slice(0, 300)}`,
    );
  }
  const json = JSON.parse(text) as { access_token?: string; expires_in?: number };
  if (!json.access_token) {
    throw new FcmError(res.status, 'OAUTH_FAILED', 'FCM token exchange returned no access_token');
  }
  return { token: json.access_token, lifetimeSeconds: json.expires_in ?? 3600 };
});

// Google rejecting the service account rather than the device.
function isCredentialRejection(status: number | null, reason: string | null): boolean {
  if (reason === 'SENDER_ID_MISMATCH') return false; // a 403 about the device, not the credentials

  return (
    status === 401 ||
    status === 403 ||
    reason === 'OAUTH_FAILED' ||
    reason === 'THIRD_PARTY_AUTH_ERROR'
  );
}

/**
 * Data-only: with a `notification` block Android draws a backgrounded app's
 * notification itself and never calls its FirebaseMessagingService, so the app
 * could not channel, group, replace by tag, or decrypt a relayed push (#1045).
 *
 * No `collapse_key`: FCM keeps at most four collapse keys per offline device
 * and drops the rest, so keying per buffer would lose whole buffers' notifications.
 */
export function buildFcmMessage(
  sub: PushSubscription,
  payload: PushPayload,
  content: NotificationContent,
): Record<string, unknown> {
  // FCM rejects a non-string data value with 400 INVALID_ARGUMENT. An absent key
  // reads the same as the Web Push body's null.
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries(pushBody(payload, content))) {
    if (value != null) data[key] = String(value);
  }
  return {
    message: {
      token: sub.endpoint,
      // HIGH wakes a dozing phone. Android deprioritizes an app whose
      // high-priority messages do not end in a visible notification, so its
      // handler must always post one.
      android: { priority: 'HIGH', ttl: `${PUSH_TTL_SECONDS}s` },
      data,
    },
  };
}

export const fcmSender: PushSender = {
  transport: 'fcm',

  isConfigured(): boolean {
    return configuredFcm() !== null;
  },

  configHint(): string {
    return 'set LURKER_FCM_SERVICE_ACCOUNT to a Google service-account JSON';
  },

  async send(
    sub: PushSubscription,
    payload: PushPayload,
    content: NotificationContent,
  ): Promise<number> {
    const creds = configuredFcm();
    if (!creds) throw new Error('FCM is not configured');
    const token = await accessToken.get();

    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${creds.projectId}/messages:send`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(buildFcmMessage(sub, payload, content)),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (res.ok) return res.status;
    const text = await res.text();
    let reason: string | null = null;
    let tokenRejected = false;
    try {
      const body = JSON.parse(text) as FcmErrorBody;
      reason = fcmErrorCode(body) ?? body.error?.status ?? null;
      tokenRejected = namesTheToken(body);
    } catch {
      /* non-JSON body: no reason to read */
    }
    throw new FcmError(
      res.status,
      reason,
      `FCM rejected: ${res.status} ${reason ?? text.slice(0, 300)}`,
      tokenRejected,
    );
  },

  classify(err: unknown): FailureClass {
    const e = err as Partial<FcmError>;
    const reason = e?.reason ?? null;
    const status = e?.status ?? null;

    // The app was uninstalled or the token was replaced.
    if (reason === 'UNREGISTERED') return 'permanent';
    // A token minted for a different Firebase project.
    if (reason === 'SENDER_ID_MISMATCH') return 'permanent';
    // An INVALID_ARGUMENT that does not name the token is a malformed message, not a bad device.
    if (reason === 'INVALID_ARGUMENT') return e?.tokenRejected ? 'permanent' : 'strike';
    // A 404 that is not UNREGISTERED is the project id in the URL, not the
    // device; permanent would delete every Android device on one typo.
    if (status === 404) return 'transient';

    // A credential rejection fails identically for every device, so a strike
    // would disable the whole fleet for an operator's misconfiguration.
    if (isCredentialRejection(status, reason)) return 'transient';

    // Throttling (QUOTA_EXCEEDED/429) or an FCM outage.
    if (status == null || status === 429 || status >= 500) return 'transient';
    return 'strike';
  },

  onFailure(err: unknown): void {
    // The next push re-runs the OAuth2 exchange instead of replaying a rejected token.
    const e = err as Partial<FcmError>;
    if (isCredentialRejection(e?.status ?? null, e?.reason ?? null)) accessToken.reset();
  },

  describe(err: unknown): string {
    const e = err as Partial<FcmError>;
    return `status=${e?.status ?? '?'} reason=${e?.reason ?? '?'} message=${e?.message || String(err)}`;
  },
};
