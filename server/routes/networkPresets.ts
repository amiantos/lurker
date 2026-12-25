// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Instance presets and policy for the network picker (#298). Builtin presets ship
// in the client bundle. The policy is not in /api/config because that is unauthenticated.

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { listEnabledInstanceNetworks } from '../db/instanceNetworks.js';
import { allowUserDefinedNetworks } from '../db/instanceSettings.js';

const router = Router();
router.use(requireAuth);

router.get('/', (_req: Request, res: Response) => {
  res.json({
    presets: listEnabledInstanceNetworks(),
    allowUserDefined: allowUserDefinedNetworks(),
  });
});

export default router;
