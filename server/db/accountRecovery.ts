// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { insertCredential, deleteAllForUser as deleteAllPasskeys } from './webauthnCredentials.js';
import { setPasswordHash } from './users.js';
import type { InsertCredentialFields } from './webauthnCredentials.js';
import {
  generateRecoveryToken,
  hashRecoveryToken,
  recoveryExpiresAt,
} from './accountRecoveryToken.js';

// Admin-issued, single-use account recovery links (#855). Accounts carry no
// email, so an admin issues a link and hands it over out of band.

export interface RecoveryTokenInfo {
  userId: number;
  createdBy: number | null;
  expiresAt: string;
  createdAt: string;
}

/** Returns the raw token. user_id is UNIQUE, so the upsert replaces any outstanding link. */
export function createRecoveryToken(
  userId: number,
  createdBy: number | null,
  now = Date.now(),
): { token: string; expiresAt: string } {
  const token = generateRecoveryToken();
  const expiresAt = recoveryExpiresAt(now);
  db.prepare(
    `INSERT INTO account_recovery_tokens (token_hash, user_id, created_by, expires_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       token_hash = excluded.token_hash,
       created_by = excluded.created_by,
       expires_at = excluded.expires_at,
       created_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
  ).run(hashRecoveryToken(token), userId, createdBy, expiresAt);
  // Returned rather than re-read: a concurrent revoke would lose the raw token.
  return { token, expiresAt };
}

/** Null for unknown and expired alike, so a caller cannot confirm a token was once real. */
export function findLiveRecoveryToken(
  token: string | null | undefined,
  now = Date.now(),
): RecoveryTokenInfo | null {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT user_id AS userId, created_by AS createdBy,
              expires_at AS expiresAt, created_at AS createdAt
         FROM account_recovery_tokens
        WHERE token_hash = ? AND expires_at > ?`,
    )
    .get(hashRecoveryToken(token), new Date(now).toISOString()) as RecoveryTokenInfo | undefined;
  return row ?? null;
}

/** One guarded DELETE, so two simultaneous redemptions cannot both win. Null if this call did not spend it. */
export function consumeRecoveryToken(token: string, now = Date.now()): number | null {
  const row = db
    .prepare(
      `DELETE FROM account_recovery_tokens
        WHERE token_hash = ? AND expires_at > ?
      RETURNING user_id AS userId`,
    )
    .get(hashRecoveryToken(token), new Date(now).toISOString()) as { userId: number } | undefined;
  return row?.userId ?? null;
}

/**
 * Null if the link was already gone. Passkeys are wiped because an attacker who
 * enrolled one would keep a way in that a password change cannot touch.
 */
export function spendRecoveryAndSetPassword(
  token: string,
  passwordHash: string,
  now = Date.now(),
): number | null {
  const run = db.transaction((): number | null => {
    const userId = consumeRecoveryToken(token, now);
    if (userId === null) return null;
    deleteAllPasskeys(userId);
    setPasswordHash(userId, passwordHash);
    return userId;
  });
  return run();
}

/**
 * One transaction: credential_id is UNIQUE instance-wide, so an authenticator
 * enrolled on another account throws SQLITE_CONSTRAINT and the rollback keeps the link.
 * The password is cleared too: an attacker who set one would still know it.
 * `expectedUserId` pins the link to the account the challenge was issued for.
 */
export function spendRecoveryAndEnroll(
  token: string,
  expectedUserId: number,
  credential: Omit<InsertCredentialFields, 'userId'>,
  now = Date.now(),
): number | null {
  const run = db.transaction((): number | null => {
    // A plain return from a better-sqlite3 transaction commits, so the user
    // check must come before the consume.
    const info = findLiveRecoveryToken(token, now);
    if (!info || info.userId !== expectedUserId) return null;
    const userId = consumeRecoveryToken(token, now);
    if (userId === null) return null;
    // Before the insert, so a duplicate-credential throw rolls the wipe back too.
    deleteAllPasskeys(userId);
    setPasswordHash(userId, null);
    insertCredential({ ...credential, userId });
    return userId;
  });
  return run();
}

export function getRecoveryTokenForUser(
  userId: number,
  now = Date.now(),
): RecoveryTokenInfo | null {
  const row = db
    .prepare(
      `SELECT user_id AS userId, created_by AS createdBy,
              expires_at AS expiresAt, created_at AS createdAt
         FROM account_recovery_tokens
        WHERE user_id = ? AND expires_at > ?`,
    )
    .get(userId, new Date(now).toISOString()) as RecoveryTokenInfo | undefined;
  return row ?? null;
}

/** userId → expiresAt for every account with a live link. */
export function listRecoveryExpiries(now = Date.now()): Map<number, string> {
  const rows = db
    .prepare(
      `SELECT user_id AS userId, expires_at AS expiresAt
         FROM account_recovery_tokens
        WHERE expires_at > ?`,
    )
    .all(new Date(now).toISOString()) as { userId: number; expiresAt: string }[];
  return new Map(rows.map((r) => [r.userId, r.expiresAt]));
}

export function deleteRecoveryTokensForUser(userId: number): boolean {
  const info = db.prepare('DELETE FROM account_recovery_tokens WHERE user_id = ?').run(userId);
  return info.changes > 0;
}

/** Housekeeping only: every read already filters on expires_at. */
export function purgeExpiredRecoveryTokens(now = Date.now()): void {
  db.prepare('DELETE FROM account_recovery_tokens WHERE expires_at <= ?').run(
    new Date(now).toISOString(),
  );
}
