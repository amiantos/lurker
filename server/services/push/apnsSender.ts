// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// APNs requires HTTP/2, which Node's fetch does not speak, so this uses
// node:http2 directly (#490).

import http2 from 'node:http2';
import crypto from 'node:crypto';
import type { PushSubscription } from '../../db/pushSubscriptions.js';
import {
  PUSH_TTL_SECONDS,
  type NotificationContent,
  type PushPayload,
} from './notificationContent.js';
import type { FailureClass, PushSender } from './types.js';
import { configuredApns, type ApnsCredentials } from './credentials.js';
import { signJwt, TokenCache } from './jwt.js';

const PROD_HOST = 'https://api.push.apple.com';
const SANDBOX_HOST = 'https://api.sandbox.push.apple.com';
const REQUEST_TIMEOUT_MS = 10_000;
// Covers TCP, TLS and the HTTP/2 SETTINGS exchange.
const CONNECT_TIMEOUT_MS = 10_000;

interface Gateway {
  prodHost: string;
  sandboxHost: string;
  connectOptions?: http2.SecureClientSessionOptions;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
}

const APPLE: Gateway = {
  prodHost: PROD_HOST,
  sandboxHost: SANDBOX_HOST,
  connectTimeoutMs: CONNECT_TIMEOUT_MS,
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
};
let gateway: Gateway = APPLE;

export class ApnsError extends Error {
  constructor(
    readonly status: number | null,
    /** Apple's machine-readable `reason`, e.g. 'Unregistered', 'BadDeviceToken'. */
    readonly reason: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'ApnsError';
  }
}

// Apple allows one provider-token refresh per 20 minutes
// (TooManyProviderTokenUpdates) and expires tokens at 60.
const TOKEN_LIFETIME_SECONDS = 3600;

const providerToken = new TokenCache(async () => {
  const creds = configuredApns();
  if (!creds) throw new Error('APNs is not configured');
  const token = signJwt(
    'ES256',
    { kid: creds.keyId },
    { iss: creds.teamId, iat: Math.floor(Date.now() / 1000) },
    creds.keyPem,
  );
  return { token, lifetimeSeconds: TOKEN_LIFETIME_SECONDS };
});

// One reused HTTP/2 session: APNs multiplexes a fan-out over it, and Apple asks
// providers not to connect per notification.
let session: http2.ClientHttp2Session | null = null;
let sessionHost: string | null = null;

/** Test-only. No argument points back at Apple. */
export function setApnsGatewayForTests(over: Partial<Gateway> = {}): void {
  gateway = { ...APPLE, ...over };
  if (session && !session.destroyed) session.destroy();
  session = null;
  sessionHost = null;
}

function getSession(host: string): http2.ClientHttp2Session {
  // The host is part of the cache key: a production session answering a sandbox
  // request returns BadDeviceToken for every token, which classify() reads as
  // permanent, deleting every device (#490).
  if (session && sessionHost === host && !session.closed && !session.destroyed) return session;
  // A closed session on the same host is draining after a graceful GOAWAY: its
  // accepted streams still get real answers, so it is dropped, not destroyed.
  if (session && sessionHost !== host && !session.destroyed) session.destroy();
  const next = http2.connect(host, gateway.connectOptions);
  // An unhandled session 'error' event takes the process down.
  next.on('error', () => {
    if (session === next) session = null;
  });
  next.on('close', () => {
    if (session === next) session = null;
  });
  // A session stuck in TLS or SETTINGS never completes; destroying it fails its
  // pending pushes immediately.
  const deadline = setTimeout(() => {
    next.destroy(new Error(`APNs connect timed out after ${gateway.connectTimeoutMs} ms`));
  }, gateway.connectTimeoutMs);
  deadline.unref();
  next.once('connect', () => clearTimeout(deadline));
  next.once('close', () => clearTimeout(deadline));
  next.unref();
  session = next;
  sessionHost = host;
  return next;
}

/** The APNs wire format as pure data, testable without a gateway. */
export function buildApnsRequest(
  sub: PushSubscription,
  payload: PushPayload,
  content: NotificationContent,
  creds: ApnsCredentials,
  jwt: string,
): { headers: Record<string, string>; body: string } {
  return {
    headers: {
      ':method': 'POST',
      // Encoded although the route validates the token as hex: Node's http2
      // neither validates nor encodes `:path`, and this untrusted string goes
      // into a request carrying the provider JWT (#490).
      ':path': `/3/device/${encodeURIComponent(sub.endpoint)}`,
      authorization: `bearer ${jwt}`,
      'apns-topic': creds.bundleId,
      'apns-push-type': 'alert',
      // 10 delivers immediately; 5 conserves power and delays.
      'apns-priority': '10',
      // Collapses a buffer's notifications on the device; thread-id only groups
      // them.
      'apns-collapse-id': collapseId(content.tag),
      // Without it APNs holds a push for an offline phone and delivers it
      // whenever it returns.
      'apns-expiration': String(Math.floor(Date.now() / 1000) + PUSH_TTL_SECONDS),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      aps: {
        alert: { title: content.title, body: content.body },
        // A friend-online push omits it (#451); sending 0 would clear the badge.
        ...(typeof payload.badge === 'number' ? { badge: payload.badge } : {}),
        sound: 'default',
        'thread-id': content.tag,
      },
      // Tap-to-open reads these. bufferId lets a cold tap address the buffer by
      // row id (#744); shipped iOS builds read networkId/target and ignore it.
      networkId: payload.networkId,
      target: payload.target,
      messageId: payload.messageId,
      bufferId: payload.bufferId,
      kind: payload.kind,
    }),
  };
}

// APNs rejects a collapse id over 64 bytes (BadCollapseId). Hashed, not
// truncated: truncation could collide two buffers whose names share a prefix.
function collapseId(tag: string): string {
  const bytes = Buffer.from(tag, 'utf8');
  if (bytes.length <= 64) return tag;
  return crypto.createHash('sha256').update(bytes).digest('base64url').slice(0, 43);
}

// Apple rejecting the provider token, not the device.
function isProviderTokenRejection(status: number | null, reason: string | null): boolean {
  return (
    reason === 'InvalidProviderToken' ||
    reason === 'ExpiredProviderToken' ||
    reason === 'MissingProviderToken' ||
    status === 403
  );
}

// Rejections of the server's configuration, not the device: a wrong
// LURKER_APNS_BUNDLE_ID reads TopicDisallowed or BadTopic for every device.
const CONFIG_REJECTIONS = new Set([
  'BadTopic',
  'MissingTopic',
  'TopicDisallowed',
  'BadCertificate',
  'BadCertificateEnvironment',
  'UnrelatedKeyIdInToken',
  'BadEnvironmentKeyInToken',
]);

export const apnsSender: PushSender = {
  transport: 'apns',

  isConfigured(): boolean {
    return configuredApns() !== null;
  },

  configHint(): string {
    return 'set LURKER_APNS_KEY, LURKER_APNS_KEY_ID, LURKER_APNS_TEAM_ID and LURKER_APNS_BUNDLE_ID';
  },

  async send(
    sub: PushSubscription,
    payload: PushPayload,
    content: NotificationContent,
  ): Promise<number> {
    const creds = configuredApns();
    if (!creds) throw new Error('APNs is not configured');
    const jwt = await providerToken.get();
    const { headers, body } = buildApnsRequest(sub, payload, content, creds, jwt);

    const client = getSession(creds.sandbox ? gateway.sandboxHost : gateway.prodHost);
    await new Promise<void>((resolve, reject) => {
      const req = client.request(headers);
      req.setTimeout(gateway.requestTimeoutMs, () => {
        // No status: classify() reads that as transient.
        reject(new ApnsError(null, null, 'APNs request timed out'));
        // Destroy, not close: a stream pending on a session that never
        // connected would otherwise sit there.
        req.destroy();
        // A session still connecting at this point never will.
        if (client.connecting) client.destroy();
      });

      let status: number | null = null;
      let responseBody = '';
      req.on('response', (headers) => {
        status = Number(headers[':status']) || null;
      });
      req.on('data', (chunk: Buffer) => {
        responseBody += chunk.toString();
      });
      req.on('error', (err) => reject(new ApnsError(null, null, err.message)));
      req.on('end', () => {
        if (status === 200) {
          resolve();
          return;
        }
        // The reason, not the status, distinguishes a dead device from a bad key.
        let reason: string | null = null;
        try {
          reason = (JSON.parse(responseBody) as { reason?: string }).reason ?? null;
        } catch {
          /* non-JSON body: no reason */
        }
        reject(new ApnsError(status, reason, `APNs rejected: ${status} ${reason ?? responseBody}`));
      });
      req.end(body);
    });
    return 200;
  },

  classify(err: unknown): FailureClass {
    const e = err as Partial<ApnsError>;
    const reason = e?.reason ?? null;
    const status = e?.status ?? null;

    // BadDeviceToken also covers a sandbox token sent to production.
    if (reason === 'Unregistered' || reason === 'BadDeviceToken') return 'permanent';
    if (reason === 'DeviceTokenNotForTopic') return 'permanent';
    if (status === 410) return 'permanent';

    // Credential and config failures hit every device identically; a strike
    // would disable the user's whole fleet.
    if (isProviderTokenRejection(status, reason)) return 'transient';
    if (reason && CONFIG_REJECTIONS.has(reason)) return 'transient';

    // IdleTimeout is Apple closing the idle connection.
    if (reason === 'IdleTimeout') return 'transient';
    if (status == null || status === 429 || status >= 500) return 'transient';
    return 'strike';
  },

  onFailure(err: unknown): void {
    const e = err as Partial<ApnsError>;
    // No reset on a bare 429: TooManyProviderTokenUpdates means minting too
    // often, and re-minting sustains it.
    if (isProviderTokenRejection(e?.status ?? null, e?.reason ?? null)) providerToken.reset();
  },

  describe(err: unknown): string {
    const e = err as Partial<ApnsError>;
    return `status=${e?.status ?? '?'} reason=${e?.reason ?? '?'} message=${e?.message || String(err)}`;
  },
};
