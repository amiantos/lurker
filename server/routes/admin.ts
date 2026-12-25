// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import {
  listUsers,
  findUserById,
  countAdmins,
  setUserPaused,
  setUserIdent,
  restrictionsOf,
  setUserRestrictions,
} from '../db/users.js';
import {
  isUnrestricted,
  readAccountRestrictions,
  restrictionsFromStored,
  sameRestrictions,
  type AccountRestrictions,
} from '../../shared/accountRestrictions.js';
import { hostOffInstanceList } from '../services/networkPolicy.js';
import type { User } from '../db/users.js';
import {
  createInvite,
  listInvites,
  deleteInvite,
  getInvite,
  isInviteSpent,
} from '../db/invites.js';
import {
  createRecoveryToken,
  deleteRecoveryTokensForUser,
  listRecoveryExpiries,
} from '../db/accountRecovery.js';
import ircManager from '../services/irc/ircManager.js';
import { presenceDiagnostics } from '../services/ws/wsHub.js';
import { identStatus, isIdentConfigured } from '../services/identd.js';
import type { IdentStatus } from '../engine/protocol.js';
import { EngineLink, engineConfigured } from '../services/engineLink.js';
import { isNodeMode } from '../utils/edition.js';
import {
  clearLoginLockouts,
  listLoginLockouts,
  LOGIN_BACKOFF_MS,
  LOGIN_FAILURE_MAX,
  LOGIN_FAILURE_WINDOW_MS,
} from '../middleware/rateLimit.js';
import { deriveIdent, isValidIdentOverride, MAX_IDENT_LENGTH } from '../../shared/ident.js';
import adminUploadersRouter from './adminUploaders.js';
import adminNetworksRouter from './adminNetworks.js';
import adminStorageRouter from './adminStorage.js';
import adminDccRouter from './adminDcc.js';
import adminPushRouter from './adminPush.js';
import adminGeneralRouter from './adminGeneral.js';
import { deleteAccount } from '../services/auth/deleteAccount.js';

const router = Router();
router.use(requireAuth, requireAdmin);

router.use('/uploaders', adminUploadersRouter);

router.use('/networks', adminNetworksRouter);

router.use('/storage', adminStorageRouter);
router.use('/dcc', adminDccRouter);

router.use('/push', adminPushRouter);

router.use('/general', adminGeneralRouter);

// Which process answers ident lookups: whoever holds the sockets, so the engine
// in engine mode (#1139). 'unknown' is the link down or an engine too old to
// say, and is not "off" (#1138). An older engine gets a guess from the shared .env.
type IdentReport = { status: IdentStatus | 'unknown'; host: 'server' | 'engine' };

function identReport(): IdentReport {
  if (!engineConfigured()) return { status: identStatus(), host: 'server' };
  const link = EngineLink.shared();
  const said = link.identStatus();
  if (said) return { status: said, host: 'engine' };
  const guess = link.state === 'ready' && isIdentConfigured();
  return { status: guess ? 'on' : 'unknown', host: 'engine' };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deriveInviteStatus(row: any): string {
  if (isInviteSpent(row)) return 'consumed';
  if (row.expiresAt && Date.parse(row.expiresAt) < Date.now()) return 'expired';
  return 'pending';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function publicInvite(row: any, { origin }: { origin: string }): Record<string, unknown> {
  return {
    token: row.token,
    url: `${origin}/invite/${row.token}`,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    usedAt: row.usedAt,
    usedByUsername: row.usedByUsername || null,
    restrictions: restrictionsFromStored(row.restrictions),
    createdByUsername: row.createdByUsername || null,
    status: deriveInviteStatus(row),
  };
}

// Behind a reverse proxy or the Vite dev proxy, req.protocol and the Host header
// describe the upstream Express address, not the URL the admin is using.
function originFromRequest(req: Request): string {
  const origin = req.get('origin');
  if (origin) return origin;
  return `${req.protocol}://${req.get('host')}`;
}

function effectiveIdent(u: User): string {
  return deriveIdent({
    nodeMode: isNodeMode(),
    accountUsername: u.username,
    accountIdent: u.ident,
  });
}

router.get('/users', (_req: Request, res: Response) => {
  const all = listUsers();
  // Distinct usernames can derive one ident (shared/ident.ts) and signup does not
  // check, so count them for the panel to flag.
  const identCounts = new Map<string, number>();
  for (const u of all) {
    const key = effectiveIdent(u).toLowerCase();
    identCounts.set(key, (identCounts.get(key) ?? 0) + 1);
  }
  const recoveryExpiries = listRecoveryExpiries();
  const ident = identReport();
  res.json({
    users: all.map((u) => ({
      id: u.id,
      username: u.username,
      role: u.role,
      createdAt: u.created_at,
      lastSeenAt: u.last_seen_at,
      isPaused: !!u.is_paused,
      // null = derived from the username.
      ident: u.ident,
      effectiveIdent: effectiveIdent(u),
      restrictions: restrictionsOf(u),
      identConflict: (identCounts.get(effectiveIdent(u).toLowerCase()) ?? 0) > 1,
      // Only the token's hash is stored, so the link itself cannot be returned (#855).
      recoveryExpiresAt: recoveryExpiries.get(u.id) ?? null,
    })),
    ident,
    // Deprecated in favour of `ident`. An older client reads a missing field as off
    // and hides the editor; null is "unknown" and keeps it.
    identdEnabled: ident.status === 'on' ? true : ident.status === 'off' ? false : null,
  });
});

// Admin-only (#643): the ident lets a network operator ban one member of a
// shared IP, so a member must not be able to pick their own.
router.put('/users/:id/ident', (req: Request, res: Response) => {
  if (isNodeMode()) {
    // Hosted idents are `lu<controlPlaneAccountId>`, fleet-unique and stable
    // across cell moves; a cell-local override would break both.
    res.status(409).json({ error: 'the ident is managed by the control plane in node edition' });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const target = findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  const raw = req.body?.ident;
  if (raw != null && typeof raw !== 'string') {
    res.status(400).json({ error: 'ident must be a string' });
    return;
  }
  const value = (raw ?? '').trim();
  if (value && !isValidIdentOverride(value)) {
    res.status(400).json({
      error: `ident must start with a letter or number and use only letters, numbers, . _ - (max ${MAX_IDENT_LENGTH})`,
    });
    return;
  }
  const next = value || null;
  // Compared case-insensitively against every other account's effective ident.
  // Clearing is exempt: refusing the account's own default would make the
  // override permanent.
  if (next) {
    const candidate = deriveIdent({
      nodeMode: false,
      accountUsername: target.username,
      accountIdent: next,
    }).toLowerCase();
    const clash = listUsers().find(
      (u) => u.id !== id && effectiveIdent(u).toLowerCase() === candidate,
    );
    if (clash) {
      res.status(409).json({ error: `that ident is already in use by ${clash.username}` });
      return;
    }
  }
  setUserIdent(id, next);
  const updated = findUserById(id)!;
  // No reconnect: the ircd asks for the ident only at registration, so live
  // connections keep theirs until they next connect.
  res.json({
    ok: true,
    ident: updated.ident,
    effectiveIdent: effectiveIdent(updated),
    appliesOnNextConnect: true,
  });
});

// Replaces the whole set, not a patch. Live connections the new host list
// disallows are dropped at once.
router.put('/users/:id/restrictions', (req: Request, res: Response) => {
  if (isNodeMode()) {
    // The control plane would overwrite a cell-local edit on its next heartbeat.
    res
      .status(409)
      .json({ error: 'restrictions are managed by the control plane in node edition' });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const read = readAccountRestrictions(req.body);
  if (read.error !== undefined) {
    res.status(400).json({ error: read.error });
    return;
  }
  const next = read.restrictions;
  const off = hostOffInstanceList(next.networks);
  if (off) {
    res.status(400).json({ error: `${off} is not allowed by this server` });
    return;
  }
  const target = findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  // Restricting an admin is refused: on the admin's own row it would lock the one
  // account that can undo it. Lifting stays allowed: for the last admin it is the
  // only way out of a restriction left by a row that failed closed.
  if (target.role === 'admin' && !isUnrestricted(next)) {
    res.status(409).json({
      error:
        target.id === req.user!.id
          ? 'cannot restrict yourself'
          : 'refusing to restrict an admin account',
    });
    return;
  }
  const prev = restrictionsOf(target);
  if (sameRestrictions(prev, next)) {
    res.json({ ok: true, unchanged: true, restrictions: next });
    return;
  }
  setUserRestrictions(id, next);
  ircManager.restrictUser(id, next, prev);
  res.json({ ok: true, restrictions: next });
});

router.delete('/users/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const target = findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (target.id === req.user!.id) {
    res.status(409).json({ error: 'cannot delete yourself' });
    return;
  }
  if (target.role === 'admin' && countAdmins() <= 1) {
    res.status(409).json({ error: 'cannot delete the only admin' });
    return;
  }
  deleteAccount(target, 'user deleted');
  res.json({ ok: true });
});

// Standalone only: in node edition the control plane owns pauses, and its
// reconciliation re-asserts them but never resumes.
router.post('/users/:id/pause', (req: Request, res: Response) => {
  if (isNodeMode()) {
    res
      .status(409)
      .json({ error: 'account state is managed by the control plane in node edition' });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const target = findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (target.id === req.user!.id) {
    res.status(409).json({ error: 'cannot pause yourself' });
    return;
  }
  if (target.is_paused) {
    res.json({ ok: true, alreadyPaused: true });
    return;
  }
  // Flag first, so the startNetwork gate is closed before suspendUser drops the
  // connections and an in-flight reconnect cannot slip back in.
  setUserPaused(id, true);
  ircManager.suspendUser(id);
  res.json({ ok: true });
});

router.post('/users/:id/resume', (req: Request, res: Response) => {
  if (isNodeMode()) {
    res
      .status(409)
      .json({ error: 'account state is managed by the control plane in node edition' });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const target = findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'not found' });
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

// Single-use recovery link (#855). Only its hash is stored, so this response is
// the only place the URL exists. Standalone only: on a hosted cell the control
// plane owns sign-in, and redeeming would drop session rows it believes are live.
router.post('/users/:id/recovery', (req: Request, res: Response) => {
  if (isNodeMode()) {
    res.status(409).json({ error: 'sign-in is managed by the control plane in node edition' });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const user = findUserById(id);
  if (!user) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  const { token, expiresAt } = createRecoveryToken(user.id, req.user!.id);
  res.json({
    recovery: {
      username: user.username,
      url: `${originFromRequest(req)}/recover/${token}`,
      expiresAt,
    },
  });
});

router.delete('/users/:id/recovery', (req: Request, res: Response) => {
  if (isNodeMode()) {
    res.status(409).json({ error: 'sign-in is managed by the control plane in node edition' });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  if (!deleteRecoveryTokensForUser(id)) {
    res.status(404).json({ error: 'no outstanding recovery link' });
    return;
  }
  res.json({ ok: true });
});

// Addresses locked out for failed logins, web and bouncer (#1039).
router.get('/login-lockouts', (_req: Request, res: Response) => {
  res.json({
    lockouts: listLoginLockouts(),
    policy: {
      maxFailures: LOGIN_FAILURE_MAX,
      windowMinutes: LOGIN_FAILURE_WINDOW_MS / 60_000,
      backoffMinutes: LOGIN_BACKOFF_MS / 60_000,
    },
  });
});

router.delete('/login-lockouts', (_req: Request, res: Response) => {
  clearLoginLockouts();
  res.json({ ok: true });
});

// Open sockets versus the visible count auto-away keys on. Open staying above
// visible is the zombie-socket signature the heartbeat reaps.
router.get('/presence', (_req: Request, res: Response) => {
  const presence = presenceDiagnostics().map((row) => {
    const u = findUserById(row.userId);
    return { ...row, username: u?.username ?? null };
  });
  res.json({ presence });
});

router.get('/invites', (req: Request, res: Response) => {
  const origin = originFromRequest(req);
  res.json({ invites: listInvites().map((r) => publicInvite(r, { origin })) });
});

// An empty host list is refused here, though the per-user route allows it: the
// new account could connect nowhere.
router.post('/invites', (req: Request, res: Response) => {
  const requested = Number(req.body?.expiresInDays);
  const expiresInDays = Number.isFinite(requested) && requested > 0 ? requested : 7;
  let restrictions: AccountRestrictions | undefined;
  if (req.body?.restrictions !== undefined) {
    const read = readAccountRestrictions(req.body.restrictions);
    if (read.error !== undefined) {
      res.status(400).json({ error: read.error });
      return;
    }
    if (read.restrictions.networks !== null && read.restrictions.networks.length === 0) {
      res.status(400).json({ error: 'an invite must allow at least one network' });
      return;
    }
    const off = hostOffInstanceList(read.restrictions.networks);
    if (off) {
      res.status(400).json({ error: `${off} is not allowed by this server` });
      return;
    }
    restrictions = read.restrictions;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const row = createInvite(req.user!.id, { expiresInDays, restrictions }) as any;
  const full = listInvites().find((r) => r.token === row?.token);
  const origin = originFromRequest(req);
  res.json({ invite: publicInvite(full || row, { origin }) });
});

router.delete('/invites/:token', (req: Request<{ token: string }>, res: Response) => {
  const token = req.params.token;
  if (!token) {
    res.status(400).json({ error: 'missing token' });
    return;
  }
  // Consumed invites can be removed too (#590). The row is the invite, so
  // deleting it makes the token unknown, not pending.
  const existing = getInvite(token);
  if (!existing) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  deleteInvite(token);
  res.json({ ok: true });
});

export default router;
