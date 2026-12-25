// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { getPublicKey, deliver } from '../services/push/pushService.js';
import { senderFor } from '../services/push/index.js';
import { listPushLogForUser } from '../db/pushLog.js';
import { liveClientsForUser } from '../services/ws/wsHub.js';
import { advertisedRelay, relayAllows } from '../services/push/relay.js';
import {
  upsertSubscription,
  deleteByEndpoint,
  listAllForUser,
  heartbeatByEndpoint,
  isEnabledByEndpoint,
  isNativeTransport,
  NATIVE_TRANSPORTS,
  PUSH_TRANSPORTS,
  type NativeTransport,
} from '../db/pushSubscriptions.js';

const router = Router();
router.use(requireAuth);

// A device token is untrusted and reaches the APNs request path
// (`/3/device/${token}`). Node's http2 neither validates nor encodes `:path`, so
// an unchecked token is a path injection (#490). The APNs length is loose: 64
// hex today, but Apple may grow it.
const TOKEN_SHAPES: Record<NativeTransport, RegExp> = {
  apns: /^[0-9a-fA-F]{64,200}$/,
  // `<instance-id>:<APA91b…>`: base64url plus the colon and the dots of older tokens.
  fcm: /^[A-Za-z0-9_:.-]{64,4096}$/,
};

router.get('/config', (_req: Request, res: Response) => {
  // `transports` is what this server can deliver on: a self-hosted server holds
  // no Apple key and reports ['webpush'] (#490). `relay` is present only while the
  // admin has opted in to push.lurker.chat; without it an app contacts no relay.
  const transports = PUSH_TRANSPORTS.filter((t) => senderFor(t).isConfigured());
  const relay = advertisedRelay();
  res.json({ publicKey: getPublicKey(), transports, ...(relay ? { relay } : {}) });
});

// Separate from /subscriptions (#490): no `keys`, and the cross-user collision
// rule is the opposite (see upsertSubscription).
router.post('/devices', (req: Request, res: Response) => {
  const { token, transport } = req.body || {};
  if (!token || typeof token !== 'string') {
    res.status(400).json({ error: 'token is required' });
    return;
  }
  // 'webpush' is refused: a row with no keypair is undeliverable, and every later
  // read would skip it.
  if (!isNativeTransport(transport)) {
    res.status(400).json({ error: `transport must be one of: ${NATIVE_TRANSPORTS.join(', ')}` });
    return;
  }
  if (!TOKEN_SHAPES[transport].test(token)) {
    res.status(400).json({ error: `token is not a valid ${transport} device token` });
    return;
  }
  // Reached by a self-hoster's user on the App Store build.
  if (!senderFor(transport).isConfigured()) {
    res.status(503).json({
      error: `this server is not configured for ${transport} push`,
      transport,
    });
    return;
  }
  const result = upsertSubscription(
    req.user!.id,
    {
      transport,
      endpoint: token,
      userAgent: req.headers['user-agent'] || null,
    },
    req.oauthToken?.id ?? null,
  );
  if (!result.ok || !result.sub) {
    // Native upserts rebind across users, so !ok is a storage failure.
    res.status(500).json({ error: 'device could not be registered' });
    return;
  }
  res.status(201).json({ device: { id: result.sub.id, transport: result.sub.transport } });
});

// The app calls this before /auth/logout, while it still has a session. When
// that fails, the native rebind rule in upsertSubscription keeps the stale token
// from stranding the next user of the phone.
router.delete('/devices', (req: Request, res: Response) => {
  const { token } = req.body || {};
  if (!token || typeof token !== 'string') {
    res.status(400).json({ error: 'token is required' });
    return;
  }
  deleteByEndpoint(req.user!.id, token);
  res.json({ ok: true });
});

router.get('/subscriptions', (req: Request, res: Response) => {
  // Keys are never sent to a client.
  const subs = listAllForUser(req.user!.id).map((s) => ({
    id: s.id,
    endpoint: s.endpoint,
    transport: s.transport,
    user_agent: s.user_agent,
    enabled: s.enabled,
    created_at: s.created_at,
    last_seen_at: s.last_seen_at,
  }));
  res.json({ subscriptions: subs });
});

router.post('/subscriptions', (req: Request, res: Response) => {
  const { endpoint, keys, userAgent } = req.body || {};
  if (!endpoint || !keys?.p256dh || !keys?.auth) {
    res.status(400).json({ error: 'endpoint and keys.p256dh + keys.auth are required' });
    return;
  }
  // Enforced as well as advertised: an app that read /config before the relay was
  // turned off must not register against it.
  if (typeof endpoint === 'string' && !relayAllows(endpoint)) {
    res.status(403).json({ error: "this server's admin hasn't turned on the push relay" });
    return;
  }
  const result = upsertSubscription(
    req.user!.id,
    {
      transport: 'webpush',
      endpoint,
      p256dh: keys.p256dh,
      auth: keys.auth,
      userAgent: userAgent || req.headers['user-agent'] || null,
    },
    req.oauthToken?.id ?? null,
  );
  if (!result.ok) {
    res.status(409).json({
      error:
        'this browser is already registered for push under another account; disable push there first',
    });
    return;
  }
  if (!result.sub) {
    // The row was written but did not read back.
    res.status(500).json({ error: 'subscription could not be stored' });
    return;
  }
  res.status(201).json({ subscription: { id: result.sub.id, endpoint: result.sub.endpoint } });
});

router.delete('/subscriptions', (req: Request, res: Response) => {
  const { endpoint } = req.body || {};
  if (!endpoint) {
    res.status(400).json({ error: 'endpoint required' });
    return;
  }
  deleteByEndpoint(req.user!.id, endpoint);
  res.json({ ok: true });
});

router.post('/heartbeat', (req: Request, res: Response) => {
  const { endpoint } = req.body || {};
  if (!endpoint) {
    res.status(400).json({ error: 'endpoint required' });
    return;
  }
  const updated = heartbeatByEndpoint(req.user!.id, endpoint);
  // `enabled` is false for a row disabled after failed pushes.
  const enabled = updated && isEnabledByEndpoint(req.user!.id, endpoint);
  res.json({ ok: true, present: updated, enabled });
});

// The push log (#1272): kept 7 days, newest first.
export const PUSH_LOG_DEFAULT_LIMIT = 100;
export const PUSH_LOG_MAX_LIMIT = 1000;

export function parseLogLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return PUSH_LOG_DEFAULT_LIMIT;
  return Math.min(n, PUSH_LOG_MAX_LIMIT);
}

/** `?before=<id>`: the page below that row. Absent or malformed means the top. */
export function parseBefore(raw: unknown): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

router.get('/log', (req: Request, res: Response) => {
  const log = listPushLogForUser(
    req.user!.id,
    parseLogLimit(req.query.limit),
    parseBefore(req.query.before),
  );
  res.json({ log });
});

// A client reporting itself visible is why a push was held.
router.get('/clients', (req: Request, res: Response) => {
  res.json({ clients: liveClientsForUser(req.user!.id) });
});

// Skips every gate maybePush applies: this tests the pipe, not the policy.
// `devices` counts enabled subscriptions, `disabled` those the strike rule
// switched off (#441). One test per account per cooldown, so the button cannot
// flood the relay or APNs/FCM.
export const TEST_PUSH_COOLDOWN_MS = 5_000;
const lastTestAt = new Map<number, number>();

router.post('/test', async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const now = Date.now();
  const last = lastTestAt.get(userId) ?? 0;
  if (now - last < TEST_PUSH_COOLDOWN_MS) {
    const retryAfter = Math.ceil((TEST_PUSH_COOLDOWN_MS - (now - last)) / 1000);
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: `wait ${retryAfter}s between test pushes`, retryAfter });
    return;
  }
  lastTestAt.set(userId, now);
  const all = listAllForUser(userId);
  const devices = all.filter((s) => s.enabled).length;
  const disabled = all.length - devices;
  const result = await deliver(userId, {
    kind: 'test',
    // The iOS relay extension refuses an empty target. sw.js skips the jump for
    // this kind.
    networkId: 0,
    networkName: 'Lurker',
    target: 'test',
    text: 'Lurker can reach this device.',
    time: new Date().toISOString(),
  });
  res.json({ ...result, devices, disabled });
});

/** Tests only. */
export function resetTestPushCooldowns(): void {
  lastTestAt.clear();
}

export default router;
