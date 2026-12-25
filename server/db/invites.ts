// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import crypto from 'crypto';
import db from './index.js';
import {
  restrictionsFromStored,
  serializeAccountRestrictions,
  type AccountRestrictions,
} from '../../shared/accountRestrictions.js';

export interface InviteToken {
  token: string;
  createdBy: number;
  expiresAt: string | null;
  usedByUserId: number | null;
  usedAt: string | null;
  createdAt: string;
  /** Serialized restrictions for the redeeming account; null = none. */
  restrictions: string | null;
}

export function inviteRestrictions(invite: { restrictions: string | null }): AccountRestrictions {
  return restrictionsFromStored(invite.restrictions);
}

export interface InviteTokenWithUsers extends InviteToken {
  createdByUsername: string | null;
  usedByUsername: string | null;
}

export type InviteStatusResult =
  | { status: 'unknown' }
  | { status: 'consumed' }
  | { status: 'expired' }
  | { status: 'valid'; invite: InviteToken };

function generateToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function createInvite(
  createdBy: number,
  {
    expiresInDays = 7,
    restrictions,
  }: { expiresInDays?: number; restrictions?: AccountRestrictions } = {},
): InviteToken | null {
  const token = generateToken();
  const expiresAt =
    expiresInDays > 0
      ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).toISOString()
      : null;
  db.prepare(
    `
    INSERT INTO invite_tokens (token, created_by, expires_at, restrictions)
    VALUES (?, ?, ?, ?)
  `,
  ).run(
    token,
    createdBy,
    expiresAt,
    restrictions ? serializeAccountRestrictions(restrictions) : null,
  );
  return getInvite(token);
}

export function getInvite(token: string | null | undefined): InviteToken | null {
  if (!token) return null;
  return (
    (db
      .prepare(
        `
    SELECT token, created_by AS createdBy, expires_at AS expiresAt,
           used_by_user_id AS usedByUserId, used_at AS usedAt,
           created_at AS createdAt, restrictions
    FROM invite_tokens WHERE token = ?
  `,
      )
      .get(token) as InviteToken | undefined) ?? null
  );
}

export function listInvites(): InviteTokenWithUsers[] {
  return db
    .prepare(
      `
    SELECT i.token, i.created_by AS createdBy, i.expires_at AS expiresAt,
           i.used_by_user_id AS usedByUserId, i.used_at AS usedAt,
           i.created_at AS createdAt, i.restrictions,
           c.username AS createdByUsername,
           u.username AS usedByUsername
    FROM invite_tokens i
    LEFT JOIN users c ON c.id = i.created_by
    LEFT JOIN users u ON u.id = i.used_by_user_id
    ORDER BY i.created_at DESC
  `,
    )
    .all() as InviteTokenWithUsers[];
}

export function deleteInvite(token: string): boolean {
  const info = db.prepare('DELETE FROM invite_tokens WHERE token = ?').run(token);
  return info.changes > 0;
}

// Spent if either column is set. Only used_by_user_id is a foreign key a user
// deletion can rewrite; used_at keeps such a row from becoming a live link (#590).
export function isInviteSpent(row: {
  usedByUserId: number | null;
  usedAt: string | null;
}): boolean {
  return row.usedByUserId != null || row.usedAt != null;
}

export function inviteStatus(token: string): InviteStatusResult {
  const invite = getInvite(token);
  if (!invite) return { status: 'unknown' };
  if (isInviteSpent(invite)) return { status: 'consumed' };
  if (invite.expiresAt && Date.parse(invite.expiresAt) < Date.now()) {
    return { status: 'expired' };
  }
  return { status: 'valid', invite };
}

// Atomic: the WHERE applies the isInviteSpent() rule, so only one of two
// simultaneous redemptions returns true.
export function consumeInvite(token: string, userId: number): boolean {
  const info = db
    .prepare(
      `
    UPDATE invite_tokens
    SET used_by_user_id = ?, used_at = datetime('now')
    WHERE token = ? AND used_by_user_id IS NULL AND used_at IS NULL
  `,
    )
    .run(userId, token);
  return info.changes > 0;
}
