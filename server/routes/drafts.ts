// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { Router } from 'express';
import express from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { ownsNetwork } from '../db/networks.js';
import draftsService, { parseDraftGuard } from '../services/draftsService.js';
import { parseDraftReplyRef } from '../../shared/replies.js';

const router = Router();

// sendBeacon cannot send application/json (CORS safelist), so the client sends
// a text/plain Blob holding JSON. Read any Content-Type as text.
const beaconBody = express.text({ type: '*/*', limit: '512kb' });

// Last-ditch save on tab close. An empty body can still be a draft (a reply
// with no text); draftsService.set decides.
router.post('/flush', requireAuth, beaconBody, (req: Request, res: Response) => {
  let payload: { drafts?: unknown[] } | undefined;
  try {
    payload = req.body ? (JSON.parse(req.body as string) as { drafts?: unknown[] }) : {};
  } catch (_) {
    res.status(400).json({ error: 'invalid json' });
    return;
  }
  const items = Array.isArray(payload?.drafts) ? payload.drafts : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const networkId = Number(entry.networkId);
    const target = typeof entry.target === 'string' ? entry.target : '';
    const body = typeof entry.body === 'string' ? entry.body : '';
    if (!Number.isInteger(networkId) || networkId <= 0) continue;
    if (!target || target.startsWith(':server:')) continue;
    if (!ownsNetwork(req.user!.id, networkId)) continue;
    // The guard keeps a beacon from a long-offline page from overwriting a
    // newer draft. A refusal is silent.
    draftsService.set(
      req.user!.id,
      networkId,
      target,
      body,
      parseDraftReplyRef(entry.reply),
      null,
      parseDraftGuard(entry),
    );
  }
  res.status(204).end();
});

export default router;
