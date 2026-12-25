// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Bouncer connection details for the Settings pane, behind auth, unlike
// /api/config. `host` is null when no address is pinned: the bouncer terminates
// its own TLS, so the web origin is not reliably its address.

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import {
  bouncerPort,
  bouncerPublicAddress,
  bouncerTerminatesTls,
  bouncerTlsInfo,
} from '../utils/bouncerConfig.js';

const router = Router();
router.use(requireAuth);

router.get('/', (_req: Request, res: Response) => {
  const pinned = bouncerPublicAddress();
  res.json({
    host: pinned?.host ?? null,
    port: pinned?.port ?? bouncerPort(),
    tls: pinned?.tls ?? bouncerTerminatesTls(),
    // Self-signed by default, so the pane shows the fingerprint to check. Null
    // when an address is pinned, the listener is down, or Lurker does not
    // terminate TLS.
    certificate: pinned ? null : bouncerTlsInfo(),
  });
});

export default router;
