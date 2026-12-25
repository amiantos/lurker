// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Token primitives for account recovery (#855). Must not import db/index.ts,
// which runs migrations in its module body: tools/recovery-link.ts uses these
// against a running server's database.

import { createHash, randomBytes } from 'crypto';

/** A day, because the link is hand-delivered rather than emailed. */
export const RECOVERY_TTL_MS = 24 * 60 * 60 * 1000;

/** 32 random bytes: not guessable, so the stored hash needs no salt and redemption needs no backoff. */
export function generateRecoveryToken(): string {
  return randomBytes(32).toString('base64url');
}

/** The stored form. The raw token exists only in the link, so reading the table cannot recover an account. */
export function hashRecoveryToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** ISO-8601 UTC, which orders lexicographically, so SQLite can compare it directly. */
export function recoveryExpiresAt(now = Date.now()): string {
  return new Date(now + RECOVERY_TTL_MS).toISOString();
}
