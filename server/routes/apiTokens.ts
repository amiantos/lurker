// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { createToken, listForUser, revoke } from '../db/apiTokens.js';
import { dropSessionsForApiToken } from '../services/bouncer/bouncer.js';

// Authenticated by the browser session cookie, not by the bearer tokens it
// manages.

const router = Router();
router.use(requireAuth);

const VALID_SCOPES = new Set(['read', 'read-write']);
const MAX_NAME_LEN = 64;

router.get('/', (req: Request, res: Response) => {
  res.json({ items: listForUser(req.user!.id) });
});

router.post('/', (req: Request, res: Response) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const scope = typeof req.body?.scope === 'string' ? req.body.scope : '';
  if (!name) {
    res.status(400).json({ error: 'name required' });
    return;
  }
  if (name.length > MAX_NAME_LEN) {
    res.status(400).json({ error: `name too long (max ${MAX_NAME_LEN})` });
    return;
  }
  if (!VALID_SCOPES.has(scope)) {
    res.status(400).json({ error: 'invalid scope' });
    return;
  }
  // The raw token is returned only here and is never persisted.
  const created = createToken({ userId: req.user!.id, name, scope });
  res.status(201).json(created);
});

router.delete('/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const ok = revoke(id, req.user!.id);
  if (!ok) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  // An IRC client checks its token once, at login (#914).
  dropSessionsForApiToken(id, 'API token revoked');
  res.json({ ok: true });
});

export default router;
