// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Request, Response, NextFunction } from 'express';
import { findActiveByHash, hashToken, touchLastUsed } from '../db/apiTokens.js';
import { findTokenByRaw, touchTokenLastUsed } from '../db/oauth.js';
import { findUserById, touchUserLastSeen } from '../db/users.js';

// Auth for the MCP endpoint: an API token (scoped, in req.apiToken) or an OAuth
// access token (#891), which has session access and so counts as read-write.
// MCP clients find the OAuth server after this endpoint's 401; refusing the
// token they return with would loop them through approval.
// Touches users.last_seen_at: the hosted control plane judges idleness from it.
export function requireApiAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(\S+)$/.exec(header);
  if (!match) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const raw = match[1];

  const tokenRow = findActiveByHash(hashToken(raw));
  if (tokenRow) {
    const user = findUserById(tokenRow.userId);
    if (!user) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    req.user = user;
    req.apiToken = { id: tokenRow.id, scope: tokenRow.scope };
    touchLastUsed(tokenRow.id);
    touchUserLastSeen(user.id);
    next();
    return;
  }

  const oauth = findTokenByRaw(raw);
  const user = oauth ? findUserById(oauth.userId) : undefined;
  if (!oauth || !user) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  req.user = user;
  req.oauthToken = { id: oauth.id, appId: oauth.appId };
  touchTokenLastUsed(oauth.id);
  touchUserLastSeen(user.id);
  next();
}
