// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { Router } from 'express';
import type { Request, Response } from 'express';
import { getEdition, isNodeMode } from '../utils/edition.js';
import { isBouncerEnabled } from '../utils/bouncerConfig.js';
import { PROTOCOL_VERSION, MIN_PROTOCOL_VERSION } from '../protocol.js';
import { previewsEnabled } from '../utils/previews.js';
import { dccMasterEnabled } from '../services/dcc/dccConfig.js';

const router = Router();

// Unauthenticated and read before login: nothing sensitive belongs here.
// A native client checks the protocol versions before opening the WebSocket
// (#569). minProtocolVersion is the oldest client this server serves.
router.get('/', (_req: Request, res: Response) => {
  res.json({
    edition: getEdition(),
    protocolVersion: PROTOCOL_VERSION,
    minProtocolVersion: MIN_PROTOCOL_VERSION,
    features: {
      linkPreviews: previewsEnabled(),
      // The bouncer's port is behind auth (routes/bouncer.ts).
      bouncer: !isNodeMode() && isBouncerEnabled(),
      // Each account still needs an admin's grant (GET /api/dcc/config).
      dcc: dccMasterEnabled(),
      // Always true: a server before 2.9.0 ignores `markup` on a send (#1610),
      // so a client checks here before leaving `||spoiler||` for it to hide.
      markup: true,
    },
  });
});

export default router;
