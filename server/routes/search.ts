// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { callVerb } from '../services/verbRegistry.js';
import { goneSignal, sendFeedError } from './feedParams.js';
// Registers the verbs (idempotent); a test mounting only this router needs it.
import '../services/verbs/index.js';

// The search_messages verb over REST (#676), so a superseded request can be
// aborted.

const router = Router();
router.use(requireAuth);

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

// `nick` may repeat (?nick=a&nick=b); the list OR-matches, as in /api/highlights.
function strArray(v: unknown): string[] | undefined {
  const arr = Array.isArray(v) ? v : v != null ? [v] : [];
  const out = arr.filter((x): x is string => typeof x === 'string' && !!x);
  return out.length ? out : undefined;
}

router.get('/', async (req: Request, res: Response) => {
  // A search-as-you-type client aborts superseded requests.
  if (req.destroyed) return;
  const gone = goneSignal(res);

  const rawLimit = Number(req.query.limit);
  const rawBefore = Number(req.query.before);
  const rawNetworkId = Number(req.query.networkId);

  let result: { messages: Array<{ id: number }>; hasMore: boolean };
  try {
    result = (await callVerb(
      'search_messages',
      { userId: req.user!.id, scope: 'read', transport: 'rest', signal: gone },
      {
        query: str(req.query.q),
        networkId: Number.isFinite(rawNetworkId) && rawNetworkId > 0 ? rawNetworkId : undefined,
        target: str(req.query.target),
        nicks: strArray(req.query.nick),
        before: Number.isFinite(rawBefore) && rawBefore > 0 ? rawBefore : undefined,
        // The verb clamps to 1–100; this only shields it from NaN.
        limit: Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined,
      },
    )) as { messages: Array<{ id: number }>; hasMore: boolean };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (sendFeedError(res, gone, err)) return;
    if (code === 'unknown_network') {
      res.status(404).json({ error: 'unknown network' });
      return;
    }
    if (code === 'invalid_input') {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    throw err;
  }

  // The cursor is the id of the page's oldest row when more matches exist, else null.
  const items = result.messages;
  const nextBefore = result.hasMore && items.length ? items[items.length - 1].id : null;
  res.json({ items, nextBefore });
});

export default router;
