// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Tiered sort for the quick switcher (#393): highlighted (#1734), recent,
// pinned, unread, then alphabetical. Each buffer lands in the highest tier it
// qualifies for.

export interface SwitcherItem {
  // The buffer's handle, or a bare sentinel (`:system:`) for a virtual buffer.
  key: string;
  pinned: boolean;
  unread: number;
  highlighted: number;
  // Lowercased, leading '#' stripped (bufferSortKey).
  sortKey: string;
}

export interface SmartSortOptions {
  // 0 = most recent, Infinity = unvisited this session.
  recencyRank: (key: string) => number;
}

const TIER_HIGHLIGHT = 0;
const TIER_RECENT = 1;
const TIER_PINNED = 2;
const TIER_UNREAD = 3;
const TIER_ALPHA = 4;

export function smartSortRows<T extends SwitcherItem>(rows: T[], opts: SmartSortOptions): T[] {
  const { recencyRank } = opts;

  const tierOf = (r: T): number => {
    if (r.highlighted > 0) return TIER_HIGHLIGHT;
    if (recencyRank(r.key) !== Infinity) return TIER_RECENT;
    if (r.pinned) return TIER_PINNED;
    if (r.unread > 0) return TIER_UNREAD;
    return TIER_ALPHA;
  };

  return rows.toSorted((a, b) => {
    const ta = tierOf(a);
    const tb = tierOf(b);
    if (ta !== tb) return ta - tb;
    if (ta === TIER_RECENT) return recencyRank(a.key) - recencyRank(b.key);
    if (ta === TIER_HIGHLIGHT && a.highlighted !== b.highlighted) {
      return b.highlighted - a.highlighted;
    }
    if (ta === TIER_UNREAD && a.unread !== b.unread) return b.unread - a.unread;
    return a.sortKey.localeCompare(b.sortKey);
  });
}

export interface SwitcherMatchable {
  // The channel / DM name, '[server]' or '[system]'.
  label: string;
  networkName: string;
  // A second name the row answers to: the channel's real one, under a name of
  // the user's own (#1698).
  alias?: string;
}

// Every whitespace-separated word of `q` must appear in the row's name or its
// network's name (#1465). `q` arrives trimmed and lowercased. Rows matched by
// name alone come back apart so the caller can list them first.
export function matchSwitcherRows<T extends SwitcherMatchable>(
  rows: T[],
  q: string,
): { byName: T[]; byNetwork: T[] } {
  const words = q.split(/\s+/).filter(Boolean);
  const byName: T[] = [];
  const byNetwork: T[] = [];
  for (const r of rows) {
    const label = r.alias ? `${r.label} ${r.alias}`.toLowerCase() : r.label.toLowerCase();
    if (words.every((w) => label.includes(w))) {
      byName.push(r);
      continue;
    }
    const net = r.networkName.toLowerCase();
    if (words.every((w) => label.includes(w) || net.includes(w))) byNetwork.push(r);
  }
  return { byName, byNetwork };
}
