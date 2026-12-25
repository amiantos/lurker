// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { isChannelTarget, stripChannelPrefix } from '../../../shared/channels.js';

// Joined channels matching `prefix` (case-insensitive), most recently visited
// first, then alphabetical. A prefix with no sigil is a slash command's channel
// argument (#533) and matches the name with its sigils stripped.

interface ChannelBuffer {
  target?: string;
}

// `rank` is recency: 0 = most recent, Infinity = unvisited this session (#393).
export function buildChannelCandidates(
  buffers: ChannelBuffer[],
  prefix: string,
  rank: (target: string) => number,
): string[] {
  const lower = prefix.toLowerCase();
  const bare = !isChannelTarget(prefix);
  const key = (t: string) => (bare ? stripChannelPrefix(t) : t).toLowerCase();
  return (
    buffers
      .map((b) => b.target ?? '')
      .filter((t) => isChannelTarget(t) && key(t).startsWith(lower))
      // Ranked once up front: a rank lookup is a linear scan of the MRU trail.
      .map((target) => ({ target, rank: rank(target) }))
      .toSorted((a, b) =>
        // Equality first: Infinity - Infinity is NaN.
        a.rank === b.rank ? a.target.localeCompare(b.target) : a.rank - b.rank,
      )
      .map((c) => c.target)
  );
}
