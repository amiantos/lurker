// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { EngineLink, engineConfigured } from '../services/engineLink.js';

const router = Router();
router.use(requireAuth);

// `engine` is null when this process dials IRC itself. `version` is the release
// that last changed the engine, so it can trail the app's version; null until
// the engine's first hello.
router.get('/', (_req: Request, res: Response) => {
  if (!engineConfigured()) {
    res.json({ engine: null });
    return;
  }
  const link = EngineLink.shared();
  res.json({ engine: { connected: link.state === 'ready', version: link.engineVersion } });
});

export default router;
