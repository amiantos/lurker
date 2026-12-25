// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { CookieOptions, NextFunction, Request, Response } from 'express';
import { findSession } from '../db/sessions.js';
import type { Session } from '../db/sessions.js';
import { findTokenByRaw, touchTokenLastUsed } from '../db/oauth.js';
import { findUserById, touchUserLastSeen } from '../db/users.js';
import type { User } from '../db/users.js';

export const SESSION_COOKIE = 'lurker_session';
// The control plane's session cookie; mirrors CP_SESSION_COOKIE in
// lurker-control-plane's middleware/session.ts.
export const CP_SESSION_COOKIE = 'cp_session';

export function getCookieOptions(): CookieOptions {
  // Secure is opt-in, not tied to NODE_ENV: over plain-HTTP LAN hostnames or a
  // TLS-terminating proxy the browser drops Secure cookies and login never sticks.
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === 'true',
    signed: true,
    path: '/',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  };
}

export function loadSession(req: Request): { session: Session; user: User } | null {
  const token = req.signedCookies?.[SESSION_COOKIE];
  if (!token) return null;
  const session = findSession(token);
  if (!session) return null;
  const user = findUserById(session.user_id);
  if (!user) return null;
  return { session, user };
}

// A bearer token is either a session token (the raw sessions.token, from
// POST /api/auth/login/token) or an OAuth access token (#891). Sessions are
// stored raw and OAuth tokens as SHA-256, so one cannot be taken for the other.
export function bearerToken(authorization: string | undefined): string | null {
  const match = /^Bearer\s+(\S+)$/.exec(authorization ?? '');
  return match ? match[1] : null;
}

export interface BearerCredential {
  user: User;
  session: Session | null;
  oauthToken: { id: number; appId: number } | null;
}

export function loadBearerCredential(authorization: string | undefined): BearerCredential | null {
  const token = bearerToken(authorization);
  if (!token) return null;
  const session = findSession(token);
  if (session) {
    const user = findUserById(session.user_id);
    return user ? { user, session, oauthToken: null } : null;
  }
  const oauth = findTokenByRaw(token);
  if (!oauth) return null;
  const user = findUserById(oauth.userId);
  if (!user) return null;
  touchTokenLastUsed(oauth.id);
  return { user, session: null, oauthToken: { id: oauth.id, appId: oauth.appId } };
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const cookieCtx = loadSession(req);
  const ctx: BearerCredential | null = cookieCtx
    ? { user: cookieCtx.user, session: cookieCtx.session, oauthToken: null }
    : loadBearerCredential(req.headers.authorization);
  if (!ctx) {
    // A lurker_session that cannot be honored (signature or row gone) is cleared
    // along with cp_session; otherwise a hosted user is stuck with a valid
    // cp_session and a dead session. Read from the raw header: cookie-parser
    // drops a bad-signature cookie from both req.cookies and req.signedCookies.
    const hadStaleSession = (req.headers.cookie ?? '')
      .split(/;\s*/)
      .some((c) => c.startsWith(`${SESSION_COOKIE}=`));
    if (hadStaleSession) {
      const clearOpts = { ...getCookieOptions(), maxAge: undefined };
      res.clearCookie(SESSION_COOKIE, clearOpts);
      res.clearCookie(CP_SESSION_COOKIE, clearOpts);
    }
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  req.user = ctx.user;
  if (ctx.session) req.session = ctx.session;
  if (ctx.oauthToken) req.oauthToken = ctx.oauthToken;
  // Paused accounts are read-only (#573). POST /logout and the /api/node
  // pause/resume routes skip requireAuth, so they stay reachable.
  if (isPausedWrite(req)) {
    res.status(403).json({ error: 'account paused' });
    return;
  }
  touchUserLastSeen(ctx.user.id);
  next();
}

// Cookie only, for the OAuth approval endpoints (#891): approval has to happen
// in front of the member, so no bearer credential can stand in for it.
export function requireCookieSession(req: Request, res: Response, next: NextFunction): void {
  const ctx = loadSession(req);
  if (!ctx) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  req.user = ctx.user;
  req.session = ctx.session;
  if (isPausedWrite(req)) {
    res.status(403).json({ error: 'account paused' });
    return;
  }
  touchUserLastSeen(ctx.user.id);
  next();
}

// Runs after requireAuth. A missing role is 403, not 401: the client's auth
// store redirects to sign-in on a 401.
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  if (req.user.role !== 'admin') {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  next();
}

// IRC traffic is blocked by the startNetwork gate in ircManager; this only
// gives HTTP writes a clear error.
function isPausedWrite(req: Request): boolean {
  return !!req.user?.is_paused && req.method !== 'GET' && req.method !== 'HEAD';
}
