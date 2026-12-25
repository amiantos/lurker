// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Buffer operations that answer the one who asked. Most of what a client does
// to a buffer is a WS verb with no reply (close, pin, mark read); a merge can
// be refused for reasons the user has to be told, so it is a request.

import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { requireBufferForUser, resolveBuffer } from '../db/bufferResolve.js';
import { mergeBuffersForUser } from '../services/ws/wsHub.js';

const router = Router();
router.use(requireAuth);

const STATUS: Record<string, number> = {
  not_found: 404,
  same_buffer: 400,
  different_network: 400,
  kind: 400,
  joined: 409,
};

// POST /api/buffers/merge { intoBufferId, fromBufferId | from } — merge one
// buffer into another, for good (#1007). `from` is a name on the destination's
// network, for `/merge <nick>`: it finds a closed buffer too, which a client
// holds no id for. `200 {networkId, bufferId, from, to}`; otherwise a `code`:
// `not_found` (404), `joined` (409: part the channel first), `same_buffer`,
// `different_network`, `kind` (400).
router.post('/merge', (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = req.user!.id;
    const intoId = body.intoBufferId;
    if (!Number.isInteger(intoId)) {
      res.status(400).json({ error: 'intoBufferId is required', code: 'bad_request' });
      return;
    }
    let fromId: number | undefined;
    if (Number.isInteger(body.fromBufferId)) {
      fromId = body.fromBufferId as number;
    } else if (typeof body.from === 'string' && body.from) {
      const into = requireBufferForUser(userId, intoId as number);
      if (into?.networkId != null) fromId = resolveBuffer(userId, into.networkId, body.from)?.id;
      if (fromId === undefined) {
        res.status(404).json({ error: 'no such buffer', code: 'not_found' });
        return;
      }
    } else {
      res.status(400).json({ error: 'fromBufferId or from is required', code: 'bad_request' });
      return;
    }
    const answer = mergeBuffersForUser(userId, fromId, intoId as number);
    if (!answer.ok) {
      res.status(STATUS[answer.code] ?? 400).json({ error: answer.code, code: answer.code });
      return;
    }
    const { networkId, bufferId, from, to } = answer;
    res.json({ networkId, bufferId, from, to });
  } catch (err) {
    next(err);
  }
});

export default router;
