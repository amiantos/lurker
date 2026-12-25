// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireNodeAuth } from '../middleware/nodeAuth.js';
import { getEdition } from '../utils/edition.js';
import { sqliteUtcToIso } from '../utils/sqliteDatetime.js';
import { APP_VERSION } from '../utils/userAgent.js';
import { isValidUsername } from '../../shared/username.js';
import {
  countUsers,
  createUser,
  findUserById,
  findUserByUsername,
  listUsers,
  usernameTaken,
  setUserPaused,
  restrictionsOf,
  setUserRestrictions,
} from '../db/users.js';
import {
  isUnrestricted,
  readAccountRestrictions,
  sameRestrictions,
  type AccountRestrictions,
} from '../../shared/accountRestrictions.js';
import { markUploadRemovedById } from '../db/uploadHistory.js';
import { deleteOAuthForUser, upsertAppFromFleet } from '../db/oauth.js';
import { validateRegistration } from '../services/auth/oauth.js';
import { closeSocketsForOAuthTokens } from '../services/ws/wsHub.js';
import ircManager from '../services/irc/ircManager.js';
import { deleteAccount } from '../services/auth/deleteAccount.js';
import { sign as signCookie } from 'cookie-signature';
import { createSession } from '../db/sessions.js';
import { SESSION_COOKIE, getCookieOptions } from '../middleware/auth.js';

// Orchestrator control surface for a cell, mounted only in node edition. Every
// route requires the node secret, never a tenant session.
const router = Router();
router.use(requireNodeAuth);

// `users.count` is total provisioned accounts, not online users; placement keys on it.
router.get('/status', (_req: Request, res: Response) => {
  res.json({
    edition: getEdition(),
    version: APP_VERSION,
    users: { count: countUsers() },
  });
});

// `last_seen_at` is touched by every authenticated request, WS upgrade and answered
// heartbeat. ISO 8601 UTC; null if never seen. `is_paused` lets the control plane
// tell a resume that never landed. Mounted before `/users/:id/*`; nothing there
// answers a GET.
router.get('/users/activity', (_req: Request, res: Response) => {
  const users = listUsers()
    .filter((u) => u.role !== 'admin')
    .map((u) => ({
      id: u.id,
      last_seen_at: sqliteUtcToIso(u.last_seen_at),
      is_paused: !!u.is_paused,
    }));
  res.json({ users });
});

// Role is always 'user': a tenant must never be admin, so any role in the body is ignored.
router.post('/users', (req: Request, res: Response) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  if (!isValidUsername(username)) {
    res.status(400).json({ error: 'invalid username' });
    return;
  }
  // Case-insensitive: a retry with different case must reconcile, not create a second row.
  const taken = usernameTaken(username);
  const existing = taken ? findUserByUsername(username) : undefined;
  if (existing) {
    // Not an idempotent 200: a real clash should be visible. The id lets a retried
    // provision reconcile.
    res.status(409).json({ error: 'username already exists', id: existing.id });
    return;
  }
  if (taken) {
    // Several rows fold to this name (grandfathered case-twins). `id` is omitted: the
    // control plane recovers a 409 only when an id is present, so this lands as
    // provision_failed instead of reconciling to the wrong row.
    res.status(409).json({
      error:
        'username matches more than one existing account (case-insensitive); resolve on the cell',
    });
    return;
  }
  // Restrictions land in the same INSERT as the row: a free account must never exist
  // unrestricted, even briefly.
  let restrictions: AccountRestrictions | undefined;
  if (req.body?.restrictions !== undefined) {
    const read = readAccountRestrictions(req.body.restrictions);
    if (read.error !== undefined) {
      res.status(400).json({ error: read.error });
      return;
    }
    restrictions = read.restrictions;
  }
  const user = createUser(username, { restrictions });
  // Restrictions are echoed so the orchestrator can see the cell honored them; an older
  // cell ignores the field.
  res
    .status(201)
    .json({ id: user.id, username: user.username, restrictions: restrictionsOf(user) });
});

// Live IRC and WS are torn down before the hard delete, so an in-flight PRIVMSG
// cannot hit an FK violation.
router.delete('/users/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const target = findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  // The orchestrator manages tenants, never the operator.
  if (target.role === 'admin') {
    res.status(409).json({ error: 'refusing to delete an admin account' });
    return;
  }
  deleteAccount(target, 'deprovisioned');
  res.json({ ok: true });
});

// Returns the signed `lurker_session` cookie value. The reverse proxy sets it on the
// browser, so the cell's existing session auth applies to HTTP and the WS upgrade.
router.post('/users/:id/session', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const target = findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (target.role === 'admin') {
    res.status(409).json({ error: 'refusing to mint a session for an admin account' });
    return;
  }
  // The secret cookie-parser validates with, attached to req by its middleware.
  const secret = req.secret;
  if (!secret) {
    res.status(500).json({ error: 'session secret unavailable' });
    return;
  }
  const { token } = createSession(id);
  const value = 's:' + signCookie(token, secret);
  res.json({ cookieName: SESSION_COOKIE, value, maxAgeMs: getCookieOptions().maxAge });
});

// Tears down live IRC but keeps all data and the session, unlike DELETE.
router.post('/users/:id/pause', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const target = findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (target.role === 'admin') {
    res.status(409).json({ error: 'refusing to pause an admin account' });
    return;
  }
  // The orchestrator re-pushes pauses on every cell heartbeat; this keeps the sweep
  // from re-running suspendUser and re-fanning the read-only event.
  if (target.is_paused) {
    res.json({ ok: true, alreadyPaused: true });
    return;
  }
  // Flag first, so the startNetwork gate is closed before suspendUser drops the connections.
  setUserPaused(id, true);
  ircManager.suspendUser(id);
  res.json({ ok: true });
});

// setUserPaused(false) must land before resumeUser so the startNetwork gate lets
// the reconnect through.
router.post('/users/:id/resume', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const target = findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (target.role === 'admin') {
    res.status(409).json({ error: 'refusing to resume an admin account' });
    return;
  }
  if (!target.is_paused) {
    res.json({ ok: true, alreadyActive: true });
    return;
  }
  setUserPaused(id, false);
  ircManager.resumeUser(id);
  res.json({ ok: true });
});

// Body is the whole set, never a patch, so reconciliation can PUT it on every
// heartbeat. An unchanged set is a no-op: no dropped connections, no re-fanned
// account-state frame.
router.put('/users/:id/restrictions', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const read = readAccountRestrictions(req.body);
  if (read.error !== undefined) {
    res.status(400).json({ error: read.error });
    return;
  }
  const next = read.restrictions;
  const target = findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  // A lift is allowed on an admin: a row that failed closed would otherwise have no
  // way out in node edition.
  if (target.role === 'admin' && !isUnrestricted(next)) {
    res.status(409).json({ error: 'refusing to restrict an admin account' });
    return;
  }
  const prev = restrictionsOf(target);
  if (sameRestrictions(prev, next)) {
    res.json({ ok: true, unchanged: true, restrictions: next });
    return;
  }
  // Row first, so a reconnect timer firing during the teardown meets the closed gate.
  setUserRestrictions(id, next);
  ircManager.restrictUser(id, next, prev);
  res.json({ ok: true, restrictions: next });
});

// The control plane has already removed the object from storage; this tombstones the
// history row. `:id` is the cell's upload_history id. A missing row is a 404 the
// control plane treats as success.
router.post('/uploads/:id/takedown', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  if (!markUploadRemovedById(id)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json({ ok: true });
});

// OAuth (#891): the orchestrator keeps the app registry and validates each
// registration here, under self-hosted rules. An app a cell already holds keeps
// its metadata.
const CLIENT_ID = /^[A-Za-z0-9_-]{1,256}$/;

router.put('/oauth/apps/:clientId', (req: Request, res: Response) => {
  const clientId = String(req.params.clientId);
  if (!CLIENT_ID.test(clientId)) {
    res.status(400).json({ error: 'invalid client_id' });
    return;
  }
  const result = validateRegistration(req.body);
  if (!result.ok) {
    res.status(400).json({ error: result.error, error_description: result.description });
    return;
  }
  const app = upsertAppFromFleet(clientId, result.metadata);
  res.json({
    client_id: app.clientId,
    client_name: app.clientName,
    ...(app.clientUri ? { client_uri: app.clientUri } : {}),
    redirect_uris: app.redirectUris,
  });
});

// Revokes the tenant's tokens, unexchanged codes and the sockets those tokens opened.
// Called on password reset.
router.post('/users/:id/oauth/revoke', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const target = findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (target.role === 'admin') {
    res.status(409).json({ error: 'refusing to revoke apps for an admin account' });
    return;
  }
  const tokenIds = deleteOAuthForUser(id);
  closeSocketsForOAuthTokens(id, tokenIds, 'app access revoked');
  res.json({ ok: true, revoked: tokenIds.length });
});

export default router;
