// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import crypto from 'crypto';
import db from './index.js';
import { oauthRoutingPrefix } from '../utils/edition.js';

// Storage for the OAuth 2 authorization server (#891). Every secret but the
// client id is 32 random bytes stored only as its SHA-256; unguessable input
// makes an unsalted hash enough. In node edition a code or token starts with
// the cell's name (oauthRoutingPrefix), which the hash covers. Codes and tokens
// are hard-deleted when spent or revoked, so a row that exists is live.
//
// Timestamps are ISO-8601 UTC strings compared lexicographically.

export const CODE_TTL_MS = 10 * 60 * 1000;
export const PENDING_APP_TTL_MS = 60 * 60 * 1000;
export const MAX_PENDING_APPS = 1000;

export function generateSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSecret(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

const iso = (ms: number): string => new Date(ms).toISOString();

export interface OAuthApp {
  id: number;
  clientId: string;
  clientName: string;
  clientUri: string | null;
  redirectUris: string[];
  createdAt: string;
  firstAuthorizedAt: string | null;
}

interface AppRow {
  id: number;
  client_id: string;
  client_name: string;
  client_uri: string | null;
  redirect_uris: string;
  created_at: string;
  first_authorized_at: string | null;
}

function rowToApp(row: AppRow | undefined): OAuthApp | null {
  if (!row) return null;
  let redirectUris: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.redirect_uris);
    if (Array.isArray(parsed)) {
      redirectUris = parsed.filter((u): u is string => typeof u === 'string');
    }
  } catch {
    // A corrupt row matches no redirect, which refuses every authorization.
  }
  return {
    id: row.id,
    clientId: row.client_id,
    clientName: row.client_name,
    clientUri: row.client_uri,
    redirectUris,
    createdAt: row.created_at,
    firstAuthorizedAt: row.first_authorized_at,
  };
}

export function createApp(
  input: { clientName: string; clientUri: string | null; redirectUris: string[] },
  now = Date.now(),
): OAuthApp {
  const clientId = generateSecret();
  const createdAt = iso(now);
  const info = db
    .prepare(
      `INSERT INTO oauth_apps (client_id, client_name, client_uri, redirect_uris, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      clientId,
      input.clientName,
      input.clientUri,
      JSON.stringify(input.redirectUris),
      createdAt,
    );
  return {
    id: Number(info.lastInsertRowid),
    clientId,
    clientName: input.clientName,
    clientUri: input.clientUri,
    redirectUris: input.redirectUris,
    createdAt,
    firstAuthorizedAt: null,
  };
}

export function findAppByClientId(clientId: string): OAuthApp | null {
  return rowToApp(
    db.prepare('SELECT * FROM oauth_apps WHERE client_id = ?').get(clientId) as AppRow | undefined,
  );
}

/**
 * Node edition: the orchestrator holds registrations and hands a cell each app
 * a member is about to approve. A pending app's clock restarts on arrival, so
 * the purge can't delete it while the member is on the approval page.
 */
export function upsertAppFromFleet(
  clientId: string,
  input: { clientName: string; clientUri: string | null; redirectUris: string[] },
  now = Date.now(),
): OAuthApp {
  db.prepare(
    `INSERT INTO oauth_apps (client_id, client_name, client_uri, redirect_uris, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(client_id) DO UPDATE SET created_at = excluded.created_at
      WHERE oauth_apps.first_authorized_at IS NULL`,
  ).run(clientId, input.clientName, input.clientUri, JSON.stringify(input.redirectUris), iso(now));
  return findAppByClientId(clientId)!;
}

export function countPendingApps(): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM oauth_apps WHERE first_authorized_at IS NULL')
    .get() as { n: number };
  return row.n;
}

/**
 * Returns the raw code. Marks the app approved, which exempts it from the
 * pending-registration purge.
 */
export function createCode(
  input: { appId: number; userId: number; redirectUri: string; codeChallenge: string },
  now = Date.now(),
): string {
  const code = oauthRoutingPrefix() + generateSecret();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO oauth_codes (code_hash, app_id, user_id, redirect_uri, code_challenge, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      hashSecret(code),
      input.appId,
      input.userId,
      input.redirectUri,
      input.codeChallenge,
      iso(now + CODE_TTL_MS),
    );
    db.prepare(
      'UPDATE oauth_apps SET first_authorized_at = ? WHERE id = ? AND first_authorized_at IS NULL',
    ).run(iso(now), input.appId);
  })();
  return code;
}

export interface ConsumedCode {
  appId: number;
  userId: number;
  redirectUri: string;
  codeChallenge: string;
}

/**
 * One auto-committing statement, so two simultaneous exchanges cannot both win.
 * The caller checks client, redirect and PKCE verifier after the code is gone;
 * a transaction that rolled back on a failed check would hand the code back.
 * A code that fails those checks was seen by someone it wasn't issued to, so
 * burning it is intended.
 */
export function consumeCode(code: string, now = Date.now()): ConsumedCode | null {
  const row = db
    .prepare(
      `DELETE FROM oauth_codes WHERE code_hash = ? AND expires_at > ?
       RETURNING app_id AS appId, user_id AS userId, redirect_uri AS redirectUri,
                 code_challenge AS codeChallenge`,
    )
    .get(hashSecret(code), iso(now)) as ConsumedCode | undefined;
  return row ?? null;
}

/** Returns the raw token. It never expires; revoking deletes it. */
export function createToken(appId: number, userId: number, now = Date.now()): string {
  const token = oauthRoutingPrefix() + generateSecret();
  db.prepare(
    'INSERT INTO oauth_tokens (token_hash, app_id, user_id, created_at) VALUES (?, ?, ?, ?)',
  ).run(hashSecret(token), appId, userId, iso(now));
  return token;
}

export interface OAuthToken {
  id: number;
  appId: number;
  userId: number;
}

export function findTokenByRaw(raw: string): OAuthToken | null {
  const row = db
    .prepare('SELECT id, app_id AS appId, user_id AS userId FROM oauth_tokens WHERE token_hash = ?')
    .get(hashSecret(raw)) as OAuthToken | undefined;
  return row ?? null;
}

// Throttled in SQL so a busy client doesn't rewrite the row on every request.
// ISO on both sides of the comparison so it orders correctly.
const touchStmt = db.prepare(`
  UPDATE oauth_tokens
     SET last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE id = ?
     AND (last_used_at IS NULL
          OR last_used_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-60 seconds'))
`);

export function touchTokenLastUsed(id: number): void {
  touchStmt.run(id);
}

export interface DeletedToken {
  id: number;
  userId: number;
}

export function deleteTokenByRaw(raw: string): DeletedToken | null {
  const row = db
    .prepare('DELETE FROM oauth_tokens WHERE token_hash = ? RETURNING id, user_id AS userId')
    .get(hashSecret(raw)) as DeletedToken | undefined;
  return row ?? null;
}

/** Only revokes a token issued to `clientId` (RFC 7009). */
export function deleteTokenForClient(raw: string, clientId: string): DeletedToken | null {
  const row = db
    .prepare(
      `DELETE FROM oauth_tokens
        WHERE token_hash = ? AND app_id = (SELECT id FROM oauth_apps WHERE client_id = ?)
       RETURNING id, user_id AS userId`,
    )
    .get(hashSecret(raw), clientId) as DeletedToken | undefined;
  return row ?? null;
}

/**
 * Deletes unexchanged codes too, which would otherwise mint a fresh token after
 * the revoke. Returns the deleted token ids so the caller can close their sockets.
 */
export function deleteOAuthForApp(userId: number, appId: number): number[] {
  return db.transaction(() => {
    db.prepare('DELETE FROM oauth_codes WHERE user_id = ? AND app_id = ?').run(userId, appId);
    const rows = db
      .prepare('DELETE FROM oauth_tokens WHERE user_id = ? AND app_id = ? RETURNING id')
      .all(userId, appId) as Array<{ id: number }>;
    return rows.map((r) => r.id);
  })();
}

export function deleteOAuthForUser(userId: number): number[] {
  return db.transaction(() => {
    db.prepare('DELETE FROM oauth_codes WHERE user_id = ?').run(userId);
    const rows = db
      .prepare('DELETE FROM oauth_tokens WHERE user_id = ? RETURNING id')
      .all(userId) as Array<{ id: number }>;
    return rows.map((r) => r.id);
  })();
}

export interface AuthorizedApp {
  id: number;
  name: string;
  clientUri: string | null;
  authorizedAt: string;
  lastUsedAt: string | null;
}

export function listAuthorizedApps(userId: number): AuthorizedApp[] {
  return db
    .prepare(
      `SELECT a.id AS id, a.client_name AS name, a.client_uri AS clientUri,
              MIN(t.created_at) AS authorizedAt, MAX(t.last_used_at) AS lastUsedAt
         FROM oauth_tokens t
         JOIN oauth_apps a ON a.id = t.app_id
        WHERE t.user_id = ?
        GROUP BY a.id
        ORDER BY authorizedAt DESC`,
    )
    .all(userId) as AuthorizedApp[];
}

/** The app half bounds the table against anonymous registration. */
export function purgeOAuth(now = Date.now()): { codes: number; apps: number } {
  const codes = db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').run(iso(now)).changes;
  const apps = db
    .prepare('DELETE FROM oauth_apps WHERE first_authorized_at IS NULL AND created_at <= ?')
    .run(iso(now - PENDING_APP_TTL_MS)).changes;
  return { codes, apps };
}
