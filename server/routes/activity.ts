// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { listActivity } from '../services/activityFeed.js';
import { feedFilters, feedLimit, goneSignal, positiveInt, sendFeedError } from './feedParams.js';

const router = Router();
router.use(requireAuth);

// Highlights and reactions to the user's lines, newest first. The cursor is a
// pair, one per source; `next` is null when there is nothing older.
router.get('/', async (req: Request, res: Response) => {
  const gone = goneSignal(res);
  let page;
  try {
    page = await listActivity(
      req.user!.id,
      feedFilters(req),
      {
        beforeMessage: positiveInt(req.query.beforeMessage),
        beforeReaction: positiveInt(req.query.beforeReaction),
      },
      feedLimit(req),
      gone,
    );
  } catch (err) {
    if (sendFeedError(res, gone, err)) return;
    throw err;
  }
  res.json({ items: page.items, next: page.next });
});

export default router;
