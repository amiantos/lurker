// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Read-only: resolves through the same functions the sweeper enforces with.
// Writes go over the WS verb `set-buffer-retention` and PATCH /api/settings.

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import {
  declaredRetentionCeilingLines,
  declaredEventRetentionCeilingHours,
  declaredClosedBufferCeilingDays,
  effectiveRetentionLines,
  effectiveEventRetentionHours,
} from '../services/retentionLimits.js';
import { getBufferRetentionByTarget, recentLinesPerDay } from '../db/bufferRetention.js';

const router = Router();
router.use(requireAuth);

router.get('/limits', (_req: Request, res: Response) => {
  res.json({
    maxLines: declaredRetentionCeilingLines(),
    maxEventHours: declaredEventRetentionCeilingHours(),
    maxClosedBufferDays: declaredClosedBufferCeilingDays(),
  });
});

// overrideLines null = inherit. The effective values are after inheritance and
// the operator ceiling.
router.get('/buffer', (req: Request, res: Response) => {
  const networkId = Number(req.query.networkId);
  const target = typeof req.query.target === 'string' ? req.query.target : '';
  if (!Number.isInteger(networkId) || networkId <= 0 || !target) {
    res.status(400).json({ error: 'networkId and target are required' });
    return;
  }
  const found = getBufferRetentionByTarget(req.user!.id, networkId, target);
  if (!found) {
    res.status(404).json({ error: 'no such buffer' });
    return;
  }
  res.json({
    bufferId: found.bufferId,
    overrideLines: found.maxLines,
    effectiveLines: effectiveRetentionLines(req.user!.id, found.bufferId),
    effectiveEventHours: effectiveEventRetentionHours(req.user!.id),
    recentLinesPerDay: recentLinesPerDay(found.bufferId),
  });
});

export default router;
