// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import crypto from 'crypto';
import db from './index.js';

const SESSION_DAYS = 30;

export interface Session {
  token: string;
  user_id: number;
  created_at: string;
  expires_at: string;
}

export function createSession(userId: number): { token: string; expiresAt: string } {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
    token,
    userId,
    expires,
  );
  return { token, expiresAt: expires };
}

export function findSession(token: string | null | undefined): Session | null {
  if (!token) return null;
  const row = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token) as
    | Session
    | undefined;
  if (!row) return null;
  if (new Date(row.expires_at) < new Date()) {
    deleteSession(token);
    return null;
  }
  return row;
}

export function deleteSession(token: string | null | undefined): void {
  if (!token) return;
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

/**
 * Used after account recovery, where prior sessions are assumed hostile (#855).
 * Open sockets are not re-checked against the table: pair with
 * wsHub.closeSocketsForUser() to sign out everywhere. PUT /password does not (#567).
 */
export function deleteSessionsForUser(userId: number): number {
  return db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId).changes;
}

export function purgeExpiredSessions(): void {
  // expires_at is ISO 8601 ('T' separator); datetime('now') uses a space, so a
  // raw lexical compare misorders same-day rows. datetime() normalizes both.
  db.prepare("DELETE FROM sessions WHERE datetime(expires_at) < datetime('now')").run();
}
