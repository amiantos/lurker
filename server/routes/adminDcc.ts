// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Instance DCC settings and per-account grants for chat, receive and send
// (#1080, #1086). Each grant also needs LURKER_DCC_ENABLED. Self-host only.
// Revoking a grant stops new activity only; anything already running finishes.

import { Router } from 'express';
import type { Request, Response } from 'express';
import { findUserById, listUsers } from '../db/users.js';
import {
  CAPABILITY_DCC_CHAT,
  CAPABILITY_DCC_RECEIVE,
  CAPABILITY_DCC_SEND,
  setUserCapability,
  userHasCapability,
  userIdsWithCapability,
} from '../db/userCapabilities.js';
import {
  dccAllowPrivateHosts,
  dccMasterEnabled,
  dccMaxFileBytes,
} from '../services/dcc/dccConfig.js';
import { DCC_FREE_DISK_FLOOR_BYTES, dccRoot } from '../services/dcc/dccPaths.js';
import { listDccStoredBytes } from '../db/dccTransfers.js';
import {
  getDccStorageLimit,
  listDccStorageLimits,
  setDccStorageLimit,
} from '../db/dccStorageLimits.js';
import { isNodeMode } from '../utils/edition.js';

const router = Router();

router.use((_req: Request, res: Response, next) => {
  if (isNodeMode()) {
    res.status(409).json({ error: 'DCC is not available in node edition' });
    return;
  }
  next();
});

router.get('/', (_req: Request, res: Response) => {
  const chat = userIdsWithCapability(CAPABILITY_DCC_CHAT);
  const receive = userIdsWithCapability(CAPABILITY_DCC_RECEIVE);
  const send = userIdsWithCapability(CAPABILITY_DCC_SEND);
  const limits = listDccStorageLimits();
  const stored = listDccStoredBytes();
  res.json({
    // Grants still list while off, so an admin can clear them first.
    enabled: dccMasterEnabled(),
    directory: dccRoot(),
    maxFileBytes: dccMaxFileBytes(),
    allowPrivateHosts: dccAllowPrivateHosts(),
    freeDiskFloorBytes: DCC_FREE_DISK_FLOOR_BYTES,
    users: listUsers().map((u) => ({
      id: u.id,
      username: u.username,
      chat: chat.has(u.id),
      receive: receive.has(u.id),
      send: send.has(u.id),
      // Null for no limit (#1125).
      limitBytes: limits.get(u.id) ?? null,
      // Includes partial files.
      usedBytes: stored.get(u.id) ?? 0,
    })),
  });
});

router.put('/users/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const { chat, receive, send, limitBytes } = (req.body ?? {}) as {
    chat?: unknown;
    receive?: unknown;
    send?: unknown;
    limitBytes?: unknown;
  };
  const valid = (v: unknown) => v === undefined || typeof v === 'boolean';
  const validLimit =
    limitBytes === undefined ||
    limitBytes === null ||
    (Number.isSafeInteger(limitBytes) && (limitBytes as number) > 0);
  if (
    !valid(chat) ||
    !valid(receive) ||
    !valid(send) ||
    !validLimit ||
    (chat === undefined && receive === undefined && send === undefined && limitBytes === undefined)
  ) {
    res.status(400).json({
      error:
        'send chat, receive and/or send (true or false), and/or limitBytes (a positive number, or null)',
    });
    return;
  }
  if (!findUserById(id)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (typeof chat === 'boolean') setUserCapability(id, CAPABILITY_DCC_CHAT, chat);
  if (typeof receive === 'boolean') setUserCapability(id, CAPABILITY_DCC_RECEIVE, receive);
  if (typeof send === 'boolean') setUserCapability(id, CAPABILITY_DCC_SEND, send);
  if (limitBytes !== undefined) setDccStorageLimit(id, limitBytes as number | null);
  res.json({
    chat: userHasCapability(id, CAPABILITY_DCC_CHAT),
    receive: userHasCapability(id, CAPABILITY_DCC_RECEIVE),
    send: userHasCapability(id, CAPABILITY_DCC_SEND),
    limitBytes: getDccStorageLimit(id),
  });
});

export default router;
