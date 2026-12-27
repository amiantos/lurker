// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// IRCv3 reactions (client-tags/react). The spec sets no limit; this is halloy's.
// An over-long value is dropped, never truncated: a truncated one would count
// as a separate reaction on other clients.
export const MAX_REACTION_GRAPHEMES = 64;

// How many recently sent reactions the server keeps per user (#1659): enough
// to fill a picker's quick row on any client.
export const RECENT_REACTIONS_KEPT = 16;

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function graphemeCount(value: string, stopAfter: number): number {
  let n = 0;
  for (const _ of segmenter.segment(value)) {
    n += 1;
    if (n > stopAfter) break;
  }
  return n;
}

// Empty and whitespace-only values render blank; a line break would break the
// line it trails.
export function isValidReactionValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!value.trim()) return false;
  if (/[\r\n]/.test(value)) return false;
  return graphemeCount(value, MAX_REACTION_GRAPHEMES) <= MAX_REACTION_GRAPHEMES;
}

// A row's reactions are ordered oldest-first, so grouping by value keeps
// first-reacted order.
export interface MessageReaction {
  nick: string;
  value: string;
  self: boolean;
}
