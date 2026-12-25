// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The admin opt-in to the push.lurker.chat relay for the official apps.
// The relay is never contacted before the admin opts in or runs a check.

import { Router } from 'express';
import type { Request, Response } from 'express';
import { getPublicKey, vapidSubjectStatus } from '../services/push/pushService.js';
import { senderFor } from '../services/push/index.js';
import { PUSH_TRANSPORTS } from '../db/pushSubscriptions.js';
import { pushRelayEnabled } from '../db/instanceSettings.js';
import { RELAY_ORIGIN, relayDeviceCount, setRelayEnabled } from '../services/push/relay.js';
import { peekRelayStatus, relayStatus, type RelayStatus } from '../services/push/relayStatus.js';
import { listPushLog } from '../db/pushLog.js';
import { parseBefore, parseLogLimit } from './push.js';

const router = Router();

function payload(status: RelayStatus | null) {
  return {
    publicKey: getPublicKey(),
    vapidSubject: vapidSubjectStatus(),
    transports: PUSH_TRANSPORTS.filter((t) => senderFor(t).isConfigured()),
    relay: {
      url: RELAY_ORIGIN,
      enabled: pushRelayEnabled(),
      devices: relayDeviceCount(),
      status,
    },
  };
}

// Turning on awaits the relay; a PUT /relay that finished meanwhile must win.
let toggleGeneration = 0;

router.get('/', (_req: Request, res: Response) => {
  // Cached status; never waits on the relay.
  res.json(payload(pushRelayEnabled() ? peekRelayStatus() : null));
});

// Waits for the status, for the pane to fetch after loading. Null unless opted in.
router.get('/relay/status', async (_req: Request, res: Response) => {
  res.json({ status: pushRelayEnabled() ? await relayStatus() : null });
});

// Express 5 passes a rejected handler promise to the error handler.
router.post('/relay/check', async (_req: Request, res: Response) => {
  res.json(payload(await relayStatus({ fresh: true })));
});

router.put('/relay', async (req: Request, res: Response) => {
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'enabled must be a boolean' });
    return;
  }
  const generation = ++toggleGeneration;
  // Turning on checks the relay first: with the key inactive there, every push would
  // be refused and count against the devices. A failed check never switches it off.
  let status: RelayStatus | null = null;
  if (enabled) {
    status = await relayStatus({ fresh: true });
    if (generation !== toggleGeneration) {
      res.status(409).json({ code: 'superseded', ...payload(status) });
      return;
    }
    if (status.state !== 'active') {
      res.status(409).json({ code: 'relay_inactive', ...payload(status) });
      return;
    }
  }
  const removed = setRelayEnabled(enabled);
  res.json({ ...payload(status), removed });
});

// Every user's push log (#1272), newest first; `?user=<id>` narrows it to one.
router.get('/log', (req: Request, res: Response) => {
  const raw = req.query.user;
  let userId: number | null = null;
  if (raw !== undefined) {
    userId = Number(raw);
    if (!Number.isInteger(userId) || userId < 1) {
      res.status(400).json({ error: 'user must be a positive integer' });
      return;
    }
  }
  res.json({
    log: listPushLog(parseLogLimit(req.query.limit), userId, parseBefore(req.query.before)),
  });
});

export default router;
