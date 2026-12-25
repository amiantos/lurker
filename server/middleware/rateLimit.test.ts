// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { setupTestDb, createTestApp, testRequest } from '../test-utils/testApp.js';
import {
  FailureThrottle,
  RequestThrottle,
  LOGIN_FAILURE_MAX,
  resetAuthRateLimits,
} from './rateLimit.js';

describe('FailureThrottle', () => {
  const cfg = { windowMs: 1000, maxFailures: 3, backoffMs: 5000 };

  it('allows until the threshold, then blocks with a Retry-After', () => {
    let now = 0;
    const t = new FailureThrottle(cfg, () => now);
    expect(t.retryAfter('ip')).toBeNull();
    t.recordFailure('ip');
    t.recordFailure('ip');
    expect(t.retryAfter('ip')).toBeNull();
    t.recordFailure('ip');
    const retry = t.retryAfter('ip');
    expect(retry).toBe(5); // seconds
  });

  it('auto-clears once the backoff elapses', () => {
    let now = 0;
    const t = new FailureThrottle(cfg, () => now);
    for (let i = 0; i < cfg.maxFailures; i++) t.recordFailure('ip');
    expect(t.retryAfter('ip')).not.toBeNull();
    now += cfg.backoffMs;
    expect(t.retryAfter('ip')).toBeNull();
  });

  it('ages out failures older than the window (never trips on slow drips)', () => {
    let now = 0;
    const t = new FailureThrottle(cfg, () => now);
    t.recordFailure('ip');
    now += 600;
    t.recordFailure('ip');
    now += 600; // the first failure is older than windowMs
    t.recordFailure('ip');
    expect(t.retryAfter('ip')).toBeNull();
  });

  it('a success (reset) wipes the slate', () => {
    let now = 0;
    const t = new FailureThrottle(cfg, () => now);
    t.recordFailure('ip');
    t.recordFailure('ip');
    t.reset('ip');
    t.recordFailure('ip');
    expect(t.retryAfter('ip')).toBeNull();
  });

  it('keys are independent', () => {
    let now = 0;
    const t = new FailureThrottle(cfg, () => now);
    for (let i = 0; i < cfg.maxFailures; i++) t.recordFailure('a');
    expect(t.retryAfter('a')).not.toBeNull();
    expect(t.retryAfter('b')).toBeNull();
  });
});

describe('FailureThrottle.blocked', () => {
  const cfg = { windowMs: 1000, maxFailures: 2, backoffMs: 5000 };

  it('lists only keys in backoff, and drops one whose backoff elapsed', () => {
    let now = 0;
    const t = new FailureThrottle(cfg, () => now);
    t.recordFailure('a');
    t.recordFailure('a'); // trips at t=0
    t.recordFailure('b');
    now = 2000;
    t.recordFailure('c');
    t.recordFailure('c'); // trips at t=2000
    expect(t.blocked()).toEqual([
      { key: 'a', retryAfter: 3 },
      { key: 'c', retryAfter: 5 },
    ]);
    now = 5000;
    expect(t.blocked()).toEqual([{ key: 'c', retryAfter: 2 }]);
  });
});

describe('RequestThrottle', () => {
  it('caps requests per window and reports Retry-After', () => {
    let now = 0;
    const t = new RequestThrottle({ windowMs: 1000, maxRequests: 2 }, () => now);
    expect(t.allow('ip').ok).toBe(true);
    expect(t.allow('ip').ok).toBe(true);
    const blocked = t.allow('ip') as { ok: false; retryAfter: number };
    expect(blocked.ok).toBe(false);
    expect(blocked.retryAfter).toBe(1);
    now += 1000;
    expect(t.allow('ip').ok).toBe(true);
  });
});

const ctx = setupTestDb('middleware-ratelimit');

let app: Express;

beforeAll(async () => {
  const router = (await import('../routes/auth.js')).default;
  app = createTestApp({ '/api/auth': router });
  await testRequest(app)
    .post('/api/auth/setup/password')
    .send({ username: 'admin', password: 'correct-horse' });
});

afterAll(() => ctx.cleanup());

beforeEach(() => resetAuthRateLimits());

describe('POST /api/auth/login/password rate limiting', () => {
  it('backs off with 429 + Retry-After after repeated failures', async () => {
    for (let i = 0; i < LOGIN_FAILURE_MAX; i++) {
      const r = await testRequest(app)
        .post('/api/auth/login/password')
        .send({ username: 'admin', password: 'wrong' });
      expect(r.status).toBe(401);
    }
    const blocked = await testRequest(app)
      .post('/api/auth/login/password')
      .send({ username: 'admin', password: 'wrong' });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('does not throttle a correct login, and a success clears the slate', async () => {
    for (let i = 0; i < LOGIN_FAILURE_MAX - 1; i++) {
      await testRequest(app)
        .post('/api/auth/login/password')
        .send({ username: 'admin', password: 'wrong' });
    }
    const ok = await testRequest(app)
      .post('/api/auth/login/password')
      .send({ username: 'admin', password: 'correct-horse' });
    expect(ok.status).toBe(200);
    const after = await testRequest(app)
      .post('/api/auth/login/password')
      .send({ username: 'admin', password: 'wrong' });
    expect(after.status).toBe(401);
  });

  it('keys per client IP so one attacker cannot lock out another user', async () => {
    // X-Forwarded-For is honored only under LURKER_TRUST_PROXY; without it both
    // simulated clients share 127.0.0.1.
    const prevTrustProxy = process.env.LURKER_TRUST_PROXY;
    process.env.LURKER_TRUST_PROXY = 'true';
    try {
      for (let i = 0; i < LOGIN_FAILURE_MAX; i++) {
        await testRequest(app)
          .post('/api/auth/login/password')
          .set('X-Forwarded-For', '10.0.0.1')
          .send({ username: 'admin', password: 'wrong' });
      }
      const attacker = await testRequest(app)
        .post('/api/auth/login/password')
        .set('X-Forwarded-For', '10.0.0.1')
        .send({ username: 'admin', password: 'wrong' });
      expect(attacker.status).toBe(429);
      const other = await testRequest(app)
        .post('/api/auth/login/password')
        .set('X-Forwarded-For', '10.0.0.2')
        .send({ username: 'admin', password: 'wrong' });
      expect(other.status).toBe(401);
    } finally {
      if (prevTrustProxy === undefined) delete process.env.LURKER_TRUST_PROXY;
      else process.env.LURKER_TRUST_PROXY = prevTrustProxy;
    }
  });
});
