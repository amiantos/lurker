// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { ensureSystemBuffer } from './buffers.js';
import { nonConformingReason } from '../../shared/username.js';
import {
  restrictionsFromStored,
  serializeAccountRestrictions,
  type AccountRestrictions,
} from '../../shared/accountRestrictions.js';

/** The first registered user is promoted to 'admin'. */
export type UserRole = 'admin' | 'user';

/** Excludes password_hash. */
export interface User {
  id: number;
  username: string;
  role: UserRole;
  created_at: string;
  last_seen_at: string | null;
  // 0 | 1. A paused account is off IRC but keeps read-only access to history.
  is_paused: number;
  // Admin-set identd override (#643); NULL derives it from the username.
  // Never writable by the account itself (shared/ident.ts).
  ident: string | null;
  // Serialized restrictions, NULL for none. Read through restrictionsOf().
  restrictions: string | null;
}

const USER_COLUMNS = 'id, username, role, created_at, last_seen_at, is_paused, ident, restrictions';

// Exact match first, so a grandfathered case-twin pair resolves to the name
// typed. A folded match counts only when unique: guessing between twins could
// authenticate the wrong person. NOCASE folds ASCII only, as the charset is.
export function findUserByUsername(username: string): User | undefined {
  const exact = db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE username = ?`).get(username) as
    | User
    | undefined;
  if (exact) return exact;
  const folded = db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE username = ? COLLATE NOCASE`)
    .all(username) as User[];
  return folded.length === 1 ? folded[0] : undefined;
}

// Unlike findUserByUsername, true for an ambiguous case-twin pair.
export function usernameTaken(username: string): boolean {
  return !!db.prepare('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE').get(username);
}

export function findUserById(id: number | bigint): User | undefined {
  return db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(id) as User | undefined;
}

export function listUsers(): User[] {
  return db.prepare(`SELECT ${USER_COLUMNS} FROM users ORDER BY id`).all() as User[];
}

// The WHERE clause throttles the write to once a minute per user.
export function touchUserLastSeen(userId: number): void {
  db.prepare(
    `
    UPDATE users
       SET last_seen_at = datetime('now')
     WHERE id = ?
       AND (last_seen_at IS NULL OR last_seen_at < datetime('now', '-60 seconds'))
  `,
  ).run(userId);
}

export function countUsers(): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
}

export function countAdmins(): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin'`).get() as { n: number })
    .n;
}

// `restrictions` go in the INSERT itself so the row never exists unrestricted.
export function createUser(
  username: string,
  { role = 'user', restrictions }: { role?: UserRole; restrictions?: AccountRestrictions } = {},
): User {
  const info = db
    .prepare('INSERT INTO users (username, role, restrictions) VALUES (?, ?, ?)')
    .run(username, role, restrictions ? serializeAccountRestrictions(restrictions) : null);
  const user = findUserById(info.lastInsertRowid);
  if (!user) throw new Error('createUser: row missing immediately after insert');
  // Read pointers and the connect walk resolve the system buffer by id, so it
  // is created with the account, not lazily.
  ensureSystemBuffer(user.id);
  return user;
}

export function getPasswordHash(userId: number): string | null {
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId) as
    | { password_hash: string | null }
    | undefined;
  return row ? row.password_hash : null;
}

export function userHasPassword(userId: number): boolean {
  return getPasswordHash(userId) !== null;
}

export function setPasswordHash(userId: number, hash: string | null): boolean {
  const info = db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId);
  return info.changes > 0;
}

// Returns false only when no row matched. Only writes the row: the caller
// tears down or re-establishes IRC.
export function setUserPaused(userId: number, paused: boolean): boolean {
  const info = db
    .prepare('UPDATE users SET is_paused = ? WHERE id = ?')
    .run(paused ? 1 : 0, userId);
  return info.changes > 0;
}

// A missing row reads as unrestricted; every caller answers 404 for it.
export function restrictionsOf(user: Pick<User, 'restrictions'> | undefined): AccountRestrictions {
  return restrictionsFromStored(user?.restrictions);
}

// Writes NULL for the unrestricted shape. Only writes the row: the caller
// drops connections the new set no longer allows.
export function setUserRestrictions(userId: number, restrictions: AccountRestrictions): boolean {
  const info = db
    .prepare('UPDATE users SET restrictions = ? WHERE id = ?')
    .run(serializeAccountRestrictions(restrictions), userId);
  return info.changes > 0;
}

// Null clears the override. Takes effect on the next IRC connect: the ircd
// asks for the ident once, during registration.
export function setUserIdent(userId: number, ident: string | null): boolean {
  const info = db.prepare('UPDATE users SET ident = ? WHERE id = ?').run(ident, userId);
  return info.changes > 0;
}

// Accounts whose names the current rules would reject (a space, or a case-twin
// of another account). They keep working; this feeds a boot log line.
export function listGrandfatheredUsernames(): Array<{ id: number; username: string; why: string }> {
  const rows = listUsers();
  const foldedCounts = new Map<string, number>();
  for (const u of rows) {
    const key = u.username.toLowerCase();
    foldedCounts.set(key, (foldedCounts.get(key) ?? 0) + 1);
  }
  const out: Array<{ id: number; username: string; why: string }> = [];
  for (const u of rows) {
    const shape = nonConformingReason(u.username);
    // Both rows of a case-twin pair are reported so the operator sees the pair.
    const twin = (foldedCounts.get(u.username.toLowerCase()) ?? 0) > 1;
    const why = shape ?? (twin ? 'differs from another account only by case' : null);
    if (why) out.push({ id: u.id, username: u.username, why });
  }
  return out;
}

// Dependent rows (sessions, networks, messages, settings, etc.) go by ON DELETE CASCADE.
export function deleteUser(id: number): boolean {
  const info = db.prepare('DELETE FROM users WHERE id = ?').run(id);
  return info.changes > 0;
}
