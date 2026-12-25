// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { searchMessagesOffLoop } from './searchRunner.js';
import type { MessageEventWithNetwork } from '../db/messages.js';
import { listReactionsToUser } from '../db/reactions.js';
import type { ReactionFeedItem } from '../db/reactions.js';

// Highlights (replies included) and reactions to the user's lines, newest first.
// Each source pages on its own cursor, so the merge takes the later of the two
// heads: sorting by time could consume a source out of id order and skip rows.

export type ActivityItem =
  | (MessageEventWithNetwork & { kind: 'highlight' })
  | (ReactionFeedItem & { kind: 'reaction' });

export interface ActivityCursor {
  beforeMessage?: number;
  beforeReaction?: number;
}

export interface ActivityFilters {
  query?: string;
  nicks?: string[];
  target?: string;
  networkId?: number;
}

export async function listActivity(
  userId: number,
  filters: ActivityFilters,
  cursor: ActivityCursor,
  limit: number,
  signal?: AbortSignal,
): Promise<{ items: ActivityItem[]; next: ActivityCursor | null }> {
  const highlights = await searchMessagesOffLoop(
    userId,
    { matched: true, ...filters, before: cursor.beforeMessage, limit },
    signal,
  );
  const reactions = listReactionsToUser(userId, {
    ...filters,
    before: cursor.beforeReaction,
    limit,
  });

  const items: ActivityItem[] = [];
  const next: ActivityCursor = { ...cursor };
  let h = 0;
  let r = 0;
  while (items.length < limit && (h < highlights.length || r < reactions.length)) {
    const hi = highlights[h];
    const re = reactions[r];
    // Ties go to the highlight: the line came before anyone could react to it.
    if (hi && (!re || hi.time >= re.time)) {
      items.push({ ...hi, kind: 'highlight' });
      next.beforeMessage = hi.id;
      h += 1;
    } else {
      items.push({ ...re, kind: 'reaction' });
      next.beforeReaction = re.reactionId;
      r += 1;
    }
  }

  // A source that filled its fetch may have older rows past it.
  const more =
    h < highlights.length ||
    r < reactions.length ||
    highlights.length === limit ||
    reactions.length === limit;
  return { items, next: more ? next : null };
}
