// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { parseChannelList } from '../../shared/channels.js';

// Rule scopes follow a buffer through a rename or a merge (#719).
// Only an entry equal to the old name under the network's fold moves; a glob
// that merely matched it stays. A rule for this network alone has the entry
// replaced; one spanning other networks gets the new name added beside the
// old, which still means the old name elsewhere.
// Every function here runs inside the caller's transaction.

export interface RuleScopeMoves {
  /** Ignore buckets touched: a network id, or null for the global one. */
  ignore: (number | null)[];
  highlight: boolean;
}

export const NO_RULE_SCOPE_MOVES: RuleScopeMoves = { ignore: [], highlight: false };

/**
 * Null when no entry names the old buffer. An entry already equal to the new
 * name case-insensitively is left alone, as the matcher compares that way.
 */
export function moveScopeEntry(
  list: readonly string[],
  from: string,
  to: string,
  fold: (name: string) => string,
  replace: boolean,
): string[] | null {
  const fromFolded = fold(from);
  const toLower = to.toLowerCase();
  // The matcher treats an entry with `*` or `?` as a glob even when a channel
  // has that exact name; it may cover other channels, so it stays.
  const names = (entry: string) =>
    !/[*?]/.test(entry) && fold(entry) === fromFolded && entry.toLowerCase() !== toLower;
  if (!list.some(names)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (entry: string) => {
    const key = entry.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  };
  for (const entry of list) {
    if (!names(entry)) push(entry);
    else if (replace) push(to);
    else {
      push(entry);
      push(to);
    }
  }
  return out;
}

interface IgnoreScopeRow {
  id: number;
  networkId: number | null;
  mask: string | null;
  channels: string;
  pattern: string | null;
  patternKind: string;
  levels: string;
  isExcept: number;
  expiresAt: string | null;
}

const ignoreRowsStmt = db.prepare(`
  SELECT id, network_id AS networkId, mask, channels, pattern,
         pattern_kind AS patternKind, levels, is_except AS isExcept,
         expires_at AS expiresAt
  FROM ignored_masks
  WHERE user_id = ? AND (network_id = ? OR network_id IS NULL) AND channels IS NOT NULL
  ORDER BY id ASC
`);
// Same identity as ignoredMasks findIdenticalStmt: everything but the expiry.
const ignoreTwinStmt = db.prepare(`
  SELECT id, expires_at AS expiresAt FROM ignored_masks
  WHERE user_id = @userId AND network_id IS @networkId AND id != @id
    AND IFNULL(mask, '') = IFNULL(@mask, '') COLLATE NOCASE
    AND channels = @channels
    AND IFNULL(pattern, '') = IFNULL(@pattern, '')
    AND pattern_kind = @patternKind
    AND levels = @levels
    AND is_except = @isExcept
  LIMIT 1
`);
const ignoreSetChannelsStmt = db.prepare(`UPDATE ignored_masks SET channels = ? WHERE id = ?`);
const ignoreSetExpiryStmt = db.prepare(`UPDATE ignored_masks SET expires_at = ? WHERE id = ?`);
const ignoreDeleteStmt = db.prepare(`DELETE FROM ignored_masks WHERE id = ?`);

// null is "never".
function laterExpiry(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return null;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function moveIgnoreScopes(
  userId: number,
  networkId: number,
  from: string,
  to: string,
  fold: (name: string) => string,
): (number | null)[] {
  const touched = new Set<number | null>();
  // Ignore scopes are stored lowercased; a later toggle dedupes on exact text.
  const toStored = to.toLowerCase();
  for (const row of ignoreRowsStmt.all(userId, networkId) as IgnoreScopeRow[]) {
    const moved = moveScopeEntry(
      row.channels.split(',').filter(Boolean),
      from,
      toStored,
      fold,
      row.networkId !== null,
    );
    if (!moved) continue;
    const channels = moved.join(',');
    touched.add(row.networkId);
    // The new name may already carry this rule (both sides of a merge muted);
    // fold the two rows into one, keeping the later expiry.
    const twin = ignoreTwinStmt.get({ ...row, userId, channels }) as
      | { id: number; expiresAt: string | null }
      | undefined;
    if (twin) {
      const expiresAt = laterExpiry(row.expiresAt, twin.expiresAt);
      if (expiresAt !== twin.expiresAt) ignoreSetExpiryStmt.run(expiresAt, twin.id);
      ignoreDeleteStmt.run(row.id);
    } else {
      ignoreSetChannelsStmt.run(channels, row.id);
    }
  }
  return [...touched];
}

const highlightRowsStmt = db.prepare(`
  SELECT r.id, r.channels,
         (SELECT COUNT(*) FROM highlight_rule_networks j WHERE j.rule_id = r.id) AS networks,
         EXISTS (SELECT 1 FROM highlight_rule_networks j
                  WHERE j.rule_id = r.id AND j.network_id = @networkId) AS here
  FROM highlight_rules r
  WHERE r.user_id = @userId AND r.channels IS NOT NULL
  ORDER BY r.id ASC
`);
const highlightSetChannelsStmt = db.prepare(`UPDATE highlight_rules SET channels = ? WHERE id = ?`);

function moveHighlightScopes(
  userId: number,
  networkId: number,
  from: string,
  to: string,
  fold: (name: string) => string,
): boolean {
  let touched = false;
  // parseChannelList reads entries back lowercased.
  const toStored = to.toLowerCase();
  const rows = highlightRowsStmt.all({ userId, networkId }) as {
    id: number;
    channels: string;
    networks: number;
    here: number;
  }[];
  for (const row of rows) {
    // No junction rows means the rule applies to every network.
    if (row.networks > 0 && !row.here) continue;
    const moved = moveScopeEntry(
      parseChannelList(row.channels),
      from,
      toStored,
      fold,
      row.networks === 1 && !!row.here,
    );
    if (!moved) continue;
    highlightSetChannelsStmt.run(moved.join(','), row.id);
    touched = true;
  }
  return touched;
}

/**
 * `fold` is passed in because the casemapping refold runs this under a
 * mapping it has not stored yet.
 */
export function moveRuleScopes(
  userId: number,
  networkId: number,
  from: string,
  to: string,
  fold: (name: string) => string,
): RuleScopeMoves {
  return {
    ignore: moveIgnoreScopes(userId, networkId, from, to, fold),
    highlight: moveHighlightScopes(userId, networkId, from, to, fold),
  };
}
