// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Per-IP rate limiting for the public auth surface (#568). In-memory, single-process.
// A trip is a 429 backoff, not a lockout: a lockout lets an attacker lock a real user out.

import type { NextFunction, Request, Response } from 'express';
import { isNodeMode } from '../utils/edition.js';

// Set by the control-plane proxy to the true client IP. Read only in node mode:
// in standalone an inbound copy is caller-spoofable.
export const CLIENT_IP_HEADER = 'x-lurker-client-ip';

let warnedMissingClientIp = false;

function firstHeaderValue(v: string | string[] | undefined): string {
  const raw = Array.isArray(v) ? v[0] : v;
  return (raw ?? '').split(',')[0].trim();
}

// Null means no trustworthy key, and callers fail open: one shared key would let a
// few bad attempts lock out the whole instance (#568).
export function clientIp(req: Request): string | null {
  if (isNodeMode()) {
    const fwd = firstHeaderValue(req.headers[CLIENT_IP_HEADER]);
    if (fwd) return fwd;
    // Missing in node mode means a proxy misconfiguration, not a direct client.
    if (!warnedMissingClientIp) {
      warnedMissingClientIp = true;
      console.warn(
        `[lurker] node mode but no ${CLIENT_IP_HEADER} header on auth requests — ` +
          `auth rate limiting is disabled until the proxy sets it`,
      );
    }
    return null;
  }
  // X-Forwarded-For is spoofable, so it is honored only when the operator opts in.
  if (process.env.LURKER_TRUST_PROXY === 'true') {
    const xff = firstHeaderValue(req.headers['x-forwarded-for']);
    if (xff) return xff;
  }
  return req.socket.remoteAddress ?? null;
}

export interface FailureThrottleConfig {
  windowMs: number;
  maxFailures: number;
  backoffMs: number;
  /** Caps tracked keys so a spray of failures from distinct IPs cannot grow the map unbounded. */
  maxKeys?: number;
}

interface FailureEntry {
  /** Epoch ms of failures inside the window. */
  fails: number[];
  /** Epoch ms; 0 when not blocked. */
  blockedUntil: number;
}

export class FailureThrottle {
  private entries = new Map<string, FailureEntry>();
  private readonly now: () => number;
  private readonly maxKeys: number;

  constructor(
    private readonly cfg: FailureThrottleConfig,
    now: () => number = Date.now,
  ) {
    this.now = now;
    this.maxKeys = cfg.maxKeys ?? 10_000;
  }

  /** Seconds left on the block, or null when allowed. Clears an elapsed block. */
  retryAfter(key: string): number | null {
    const entry = this.entries.get(key);
    if (!entry || entry.blockedUntil === 0) return null;
    const now = this.now();
    if (now >= entry.blockedUntil) {
      this.entries.delete(key);
      return null;
    }
    return Math.ceil((entry.blockedUntil - now) / 1000);
  }

  recordFailure(key: string): void {
    const now = this.now();
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { fails: [], blockedUntil: 0 };
      this.entries.set(key, entry);
      this.cap();
    }
    entry.fails = entry.fails.filter((t) => now - t < this.cfg.windowMs);
    entry.fails.push(now);
    if (entry.fails.length >= this.cfg.maxFailures) {
      entry.blockedUntil = now + this.cfg.backoffMs;
      entry.fails = [];
    }
  }

  reset(key: string): void {
    this.entries.delete(key);
  }

  blocked(): Array<{ key: string; retryAfter: number }> {
    const out: Array<{ key: string; retryAfter: number }> = [];
    // retryAfter deletes an elapsed key; deleting mid-iteration is safe on a Map.
    for (const key of this.entries.keys()) {
      const retryAfter = this.retryAfter(key);
      if (retryAfter !== null) out.push({ key, retryAfter });
    }
    return out;
  }

  private cap(): void {
    if (this.entries.size <= this.maxKeys) return;
    const now = this.now();
    for (const [k, e] of this.entries) {
      const stale = e.fails.length === 0 || now - e.fails[e.fails.length - 1] >= this.cfg.windowMs;
      if (e.blockedUntil === 0 && stale) this.entries.delete(k);
    }
    // Still over: evict the oldest. A Map iterates in insertion order.
    while (this.entries.size > this.maxKeys) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface RequestThrottleConfig {
  windowMs: number;
  maxRequests: number;
  maxKeys?: number;
}

export class RequestThrottle {
  private hits = new Map<string, number[]>();
  private readonly now: () => number;
  private readonly maxKeys: number;

  constructor(
    private readonly cfg: RequestThrottleConfig,
    now: () => number = Date.now,
  ) {
    this.now = now;
    this.maxKeys = cfg.maxKeys ?? 10_000;
  }

  allow(key: string): { ok: true } | { ok: false; retryAfter: number } {
    const now = this.now();
    let recent = this.hits.get(key);
    if (!recent) {
      recent = [];
      this.hits.set(key, recent);
      this.cap();
    }
    const cutoff = now - this.cfg.windowMs;
    recent = recent.filter((t) => t > cutoff);
    this.hits.set(key, recent);
    if (recent.length >= this.cfg.maxRequests) {
      const retryAfter = Math.max(1, Math.ceil((recent[0] + this.cfg.windowMs - now) / 1000));
      return { ok: false, retryAfter };
    }
    recent.push(now);
    return { ok: true };
  }

  private cap(): void {
    if (this.hits.size <= this.maxKeys) return;
    const cutoff = this.now() - this.cfg.windowMs;
    for (const [k, ts] of this.hits) {
      if (ts.length === 0 || ts[ts.length - 1] <= cutoff) this.hits.delete(k);
    }
    while (this.hits.size > this.maxKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
  }

  clear(): void {
    this.hits.clear();
  }
}

/**
 * Refuses a key in backoff with 429 before the handler runs any scrypt work.
 * Counts off the final status: 401 is a failed attempt, 2xx clears the key, and
 * 400 (malformed input) does not count.
 */
export function guardCredentialAttempt(throttle: FailureThrottle) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = clientIp(req);
    if (key === null) {
      next();
      return;
    }
    const retry = throttle.retryAfter(key);
    if (retry !== null) {
      res.set('Retry-After', String(retry));
      res.status(429).json({ error: 'too many attempts — try again later' });
      return;
    }
    res.on('finish', () => {
      if (res.statusCode === 401) throttle.recordFailure(key);
      else if (res.statusCode >= 200 && res.statusCode < 300) throttle.reset(key);
    });
    next();
  };
}

export function limitRequests(throttle: RequestThrottle) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = clientIp(req);
    if (key === null) {
      next();
      return;
    }
    const verdict = throttle.allow(key);
    if (!verdict.ok) {
      res.set('Retry-After', String(verdict.retryAfter));
      res.status(429).json({ error: 'too many requests — slow down' });
      return;
    }
    next();
  };
}

export const LOGIN_FAILURE_MAX = 10;
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60_000;
export const LOGIN_BACKOFF_MS = 15 * 60_000;

export const loginFailureThrottle = new FailureThrottle({
  windowMs: LOGIN_FAILURE_WINDOW_MS,
  maxFailures: LOGIN_FAILURE_MAX,
  backoffMs: LOGIN_BACKOFF_MS,
});

// Real UI flows fire a handful of requests, so 60/min per IP is invisible to users.
export const authRequestThrottle = new RequestThrottle({
  windowMs: 60_000,
  maxRequests: 60,
});

// Separate from the web budget: a client reconnect-looping with a stale password
// would otherwise lock its owner out of the web sign-in, where they would fix it.
export const bouncerAuthThrottle = new FailureThrottle({
  windowMs: LOGIN_FAILURE_WINDOW_MS,
  maxFailures: LOGIN_FAILURE_MAX,
  backoffMs: LOGIN_BACKOFF_MS,
});

export type LoginLockoutSource = 'web' | 'bouncer';

export interface LoginLockout {
  source: LoginLockoutSource;
  address: string;
  retryAfter: number;
  /** ISO timestamp. */
  liftsAt: string;
}

const LOCKOUT_THROTTLES: ReadonlyArray<[LoginLockoutSource, FailureThrottle]> = [
  ['web', loginFailureThrottle],
  ['bouncer', bouncerAuthThrottle],
];

export function listLoginLockouts(now = Date.now()): LoginLockout[] {
  return LOCKOUT_THROTTLES.flatMap(([source, throttle]) =>
    throttle.blocked().map((b) => ({
      source,
      address: b.key,
      retryAfter: b.retryAfter,
      liftsAt: new Date(now + b.retryAfter * 1000).toISOString(),
    })),
  );
}

/**
 * A key with failures but no block keeps its count, so a guesser one short of the
 * limit gets no fresh budget.
 */
export function clearLoginLockouts(): void {
  for (const [, throttle] of LOCKOUT_THROTTLES) {
    for (const { key } of throttle.blocked()) throttle.reset(key);
  }
}

/** Test hook: integration tests reuse one process. */
export function resetAuthRateLimits(): void {
  loginFailureThrottle.clear();
  bouncerAuthThrottle.clear();
  authRequestThrottle.clear();
}
