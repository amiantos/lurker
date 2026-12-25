// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { registerVerb, type VerbContext } from '../verbRegistry.js';
import { searchMessagesOffLoop } from '../searchRunner.js';
import { decorateMessage } from '../ws/wsHub.js';

registerVerb({
  name: 'search_messages',
  description:
    "Full-text search across the caller's message history. Returns matches newest-first; paginate by passing the lowest id as `before`.",
  scope: 'read',
  input: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          'Free-text query. Multiple whitespace-separated terms are ANDed together. Optional when at least one structured filter (networkId/target/nick) is provided — filter-only searches return matches without an FTS pass.',
      },
      networkId: {
        type: 'integer',
        description:
          'Optional. Restrict the search to a single network. Omit to search every network the caller owns.',
      },
      target: {
        type: 'string',
        description: 'Optional. Restrict to a single buffer target (channel name or peer nick).',
      },
      nick: {
        type: 'string',
        description: 'Optional. Restrict to messages from a specific nick.',
      },
      nicks: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional. Restrict to messages from any of these nicks (OR). Takes precedence over `nick`.',
      },
      limit: {
        type: 'integer',
        description: 'How many matches to return. Default 50, max 100.',
        minimum: 1,
        maximum: 100,
      },
      before: {
        type: 'integer',
        description: 'Optional. Return only matches with id < before, for backward pagination.',
      },
    },
    additionalProperties: false,
  },
  // Rejects with a `search_timeout` / `search_aborted` / `search_failed` code.
  async handler(ctx: VerbContext, input: Record<string, unknown>) {
    const limit = Math.min(Math.max(Number(input.limit) || 50, 1), 100);
    // One extra row tells whether more matches exist without a second FTS scan.
    // `results.length === limit` is a false positive when the total is exactly `limit`.
    const rows = await searchMessagesOffLoop(
      ctx.userId,
      {
        query: typeof input.query === 'string' ? input.query : '',
        networkId: input.networkId ? Number(input.networkId) : undefined,
        target: typeof input.target === 'string' && input.target ? input.target : undefined,
        nick: typeof input.nick === 'string' && input.nick ? input.nick : undefined,
        nicks: Array.isArray(input.nicks)
          ? (input.nicks as unknown[]).filter((n): n is string => typeof n === 'string' && !!n)
          : undefined,
        before: input.before ? Number(input.before) : undefined,
        limit: limit + 1,
      },
      ctx.signal,
    );
    const hasMore = rows.length > limit;
    // Search spans buffers, so notify-always varies per row (#679).
    const messages = (hasMore ? rows.slice(0, limit) : rows).map((e) =>
      decorateMessage(ctx.userId, e),
    );
    return { messages, hasMore };
  },
});
