// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { refoldFishKeys } from './fishKeys.js';
import db from './index.js';
import { foldTargetWith } from './casemapping.js';
import type { Casemapping } from './casemapping.js';
import { absorbBufferRow } from './renameBuffer.js';
import { invalidateCasemappingCache } from './buffers.js';
import { moveRuleScopes, type RuleScopeMoves } from './ruleScopeRename.js';
import { moveChannelName } from './nickMetadata.js';

// Re-folds one network's buffers when the server's 005 CASEMAPPING differs
// from the stored one (#707), and is the stored mapping's only writer. Rows
// that now fold together (`#foo[bar]` and `#foo{bar}` under rfc1459) merge.

export interface RefoldMerge {
  survivorId: number;
  survivorTarget: string;
  absorbedId: number;
  absorbedTarget: string;
  /** The surviving draft differs from what the survivor had before. */
  draftChanged: boolean;
  /** A closed survivor must not be announced, or clients show a sidebar row
   *  for a conversation closed everywhere. */
  survivorOpen: boolean;
  /** Rule lists whose scopes moved to the survivor's spelling (#719); the
   *  caller invalidates and announces them. */
  rulesMoved: RuleScopeMoves;
}

interface Row {
  id: number;
  target: string;
  target_folded: string;
  state: string;
}

// Server/system sentinels never re-fold. A 'dcc' row does: `=Nick` folds like
// any target, and a stale fold would let ensureBuffer mint a duplicate. Rows
// an earlier merge is still draining are skipped.
const rowsStmt = db.prepare(`
  SELECT id, target, target_folded, state FROM buffers
  WHERE user_id = ? AND network_id = ? AND kind IN ('channel', 'dm', 'dcc')
    AND merged_into IS NULL
`);
const lastMessageStmt = db.prepare(`SELECT MAX(id) AS m FROM messages WHERE buffer_id = ?`);
const setFoldedStmt = db.prepare(`UPDATE buffers SET target_folded = ? WHERE id = ?`);
const storeMappingStmt = db.prepare(`UPDATE networks SET casemapping = ? WHERE id = ?`);

const work = db.transaction(
  (
    userId: number,
    networkId: number,
    mapping: Casemapping,
    chunkRows: number | undefined,
  ): RefoldMerge[] => {
    // Stored inside the transaction: the stored value is the only "already
    // done" signal, so a mapping committed ahead of a failed refold would
    // never be retried.
    storeMappingStmt.run(mapping, networkId);
    const rows = rowsStmt.all(userId, networkId) as Row[];
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
      const folded = foldTargetWith(mapping, row.target);
      const group = groups.get(folded);
      if (group) group.push(row);
      else groups.set(folded, [row]);
    }

    const merges: RefoldMerge[] = [];
    const finalFolds: { row: Row; folded: string }[] = [];
    for (const [folded, group] of groups) {
      let survivor = group[0];
      if (group.length > 1) {
        const ranked = group
          .map((row) => ({
            row,
            open: row.state === 'open' ? 1 : 0,
            last: Number((lastMessageStmt.get(row.id) as { m: number | null }).m ?? 0),
          }))
          .sort((a, b) => b.open - a.open || b.last - a.last || a.row.id - b.row.id);
        survivor = ranked[0].row;
        for (const { row: absorbed } of ranked.slice(1)) {
          const { draftChanged } = absorbBufferRow(
            userId,
            networkId,
            survivor,
            absorbed,
            chunkRows,
          );
          // absorbBufferRow may have opened the survivor; later absorbs in
          // this group must see that.
          if (absorbed.state === 'open') survivor.state = 'open';
          // Rules match on text, so a mute on the absorbed spelling would
          // stop matching.
          moveChannelName(userId, networkId, absorbed.target, survivor.target);
          const rulesMoved = moveRuleScopes(
            userId,
            networkId,
            absorbed.target,
            survivor.target,
            (name) => foldTargetWith(mapping, name),
          );
          merges.push({
            survivorId: survivor.id,
            survivorTarget: survivor.target,
            absorbedId: absorbed.id,
            absorbedTarget: absorbed.target,
            draftChanged,
            survivorOpen: survivor.state === 'open',
            rulesMoved,
          });
        }
      }
      finalFolds.push({ row: survivor, folded });
    }

    // Order cannot trip idx_buffers_key: a row's new fold equals another's
    // stored old fold only for pairs that merged above.
    for (const { row, folded } of finalFolds) {
      if (row.target_folded !== folded) setFoldedStmt.run(folded, row.id);
    }
    return merges;
  },
);

/**
 * Returns the merges for the caller to announce. Runs as an IMMEDIATE
 * transaction: it reads before it writes, which under Litestream can otherwise
 * fail with SQLITE_BUSY_SNAPSHOT. History past a merge's first chunk follows
 * in the background (#1307).
 */
export function refoldNetworkBuffers(
  userId: number,
  networkId: number,
  mapping: Casemapping,
  chunkRows?: number,
): RefoldMerge[] {
  const merges = work.immediate(userId, networkId, mapping, chunkRows);
  // After the commit, so the cache never runs ahead of the database.
  invalidateCasemappingCache(networkId);
  // FiSH keys are filed by folded name too (#1607).
  refoldFishKeys(networkId);
  return merges;
}
