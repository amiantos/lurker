// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Instance-wide settings with no pane of their own: the Jitsi Meet server for
// /jitsi (#527). Available in both editions.

import { Router } from 'express';
import type { Request, Response } from 'express';
import { instanceJitsiUrl, setInstanceJitsiUrl } from '../db/instanceSettings.js';
import { fanOutJitsiUrlToAll } from '../services/ws/wsHub.js';
import { normalizeJitsiBase } from '../../shared/jitsi.js';

const router = Router();

router.get('/', (_req: Request, res: Response) => {
  res.json({ jitsiUrl: instanceJitsiUrl() });
});

// An empty url reverts to the public Jitsi server.
router.put('/jitsi', (req: Request, res: Response) => {
  const raw = (req.body as { url?: unknown } | null)?.url;
  if (typeof raw !== 'string') {
    res.status(400).json({ error: 'url must be a string' });
    return;
  }
  const url = normalizeJitsiBase(raw);
  if (raw.trim() && !url) {
    res.status(400).json({ error: 'not a Jitsi address: expected https://host' });
    return;
  }
  if (url !== instanceJitsiUrl()) {
    setInstanceJitsiUrl(url);
    fanOutJitsiUrlToAll();
  }
  res.json({ jitsiUrl: instanceJitsiUrl() });
});

export default router;
