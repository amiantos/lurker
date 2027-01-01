// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { foldTargetFor } from './buffers.js';
import { requireBufferForUser, resolveBuffer } from './bufferResolve.js';
import { renumberFavorites } from './favoriteBuffers.js';
import { moveRuleScopes, NO_RULE_SCOPE_MOVES, type RuleScopeMoves } from './ruleScopeRename.js';
import { moveChannelName } from './nickMetadata.js';
import {
  bufferHasMessages,
  leaveDraining,
  mergeChunkRows,
  moveMessageChunk,
  repointDraining,
} from './bufferMergeDrain.js';

// Renames a buffer: DM nick-follows and channel renames (draft/channel-rename,
// #858). A buffer's id never changes (CLIENT_PROTOCOL §5.2), so on a merge the
// source survives and the row already holding the new name is absorbed.

export interface RenameResult {
  renamed: boolean;
  bufferId: number;
  /** Registry casing, not the caller's. */
  from: string;
  to: string;
  merged: boolean;
  /** The absorbed row's id; clients must drop it. */
  mergedFromBufferId?: number;
  /** The merge changed the surviving draft. */
  draftChanged: boolean;
  /** Callers must not announce a closed survivor: clients hold no state for
   *  closed buffers and would materialize a sidebar row for one. */
  open: boolean;
  /** Rule lists whose scopes followed the rename (#719). The caller
   *  invalidates their compiled sets and announces them. */
  rulesMoved: RuleScopeMoves;
}

const setOwnNameStmt = db.prepare(`UPDATE buffers SET target = ?, target_folded = ? WHERE id = ?`);
// A row still draining into the buffer supplies the send target for reactions
// and REDACTs on its lines, so it takes the new name too. It has no fold.
const setDrainingNameStmt = db.prepare(`UPDATE buffers SET target = ? WHERE merged_into = ?`);
const setName = {
  run(target: string, folded: string, id: number): void {
    setOwnNameStmt.run(target, folded, id);
    setDrainingNameStmt.run(target, id);
  },
};
const setOpenStmt = db.prepare(`UPDATE buffers SET state = 'open', closed_at = NULL WHERE id = ?`);
const deleteRowStmt = db.prepare(`DELETE FROM buffers WHERE id = ?`);

const repointInputHistory = db.prepare(
  `UPDATE input_history SET buffer_id = ? WHERE buffer_id = ?`,
);

// Furthest read pointer, and the later clear marker with its own timestamp.
const mergeReadsStmt = db.prepare(`
  UPDATE buffer_reads SET
    last_read_message_id = MAX(
      last_read_message_id,
      COALESCE((SELECT r2.last_read_message_id FROM buffer_reads r2
                 WHERE r2.user_id = buffer_reads.user_id AND r2.buffer_id = @absorbed), 0)),
    cleared_at = CASE
      WHEN COALESCE((SELECT r2.cleared_before_message_id FROM buffer_reads r2
                      WHERE r2.user_id = buffer_reads.user_id AND r2.buffer_id = @absorbed), 0)
           > COALESCE(cleared_before_message_id, 0)
      THEN (SELECT r2.cleared_at FROM buffer_reads r2
             WHERE r2.user_id = buffer_reads.user_id AND r2.buffer_id = @absorbed)
      ELSE cleared_at END,
    cleared_before_message_id = NULLIF(MAX(
      COALESCE(cleared_before_message_id, 0),
      COALESCE((SELECT r2.cleared_before_message_id FROM buffer_reads r2
                 WHERE r2.user_id = buffer_reads.user_id AND r2.buffer_id = @absorbed), 0)), 0)
  WHERE buffer_id = @survivor
`);
const adoptReadsStmt = db.prepare(
  `UPDATE OR IGNORE buffer_reads SET buffer_id = ? WHERE buffer_id = ?`,
);

// In each adopt, the survivor's row wins and an absorbed-only row transfers.
const adoptPinStmt = db.prepare(
  `UPDATE OR IGNORE pinned_buffers SET buffer_id = ? WHERE buffer_id = ?`,
);

const adoptFavoriteStmt = db.prepare(
  `UPDATE OR IGNORE favorite_buffers SET buffer_id = ? WHERE buffer_id = ?`,
);

const adoptCategoryStmt = db.prepare(
  `UPDATE OR IGNORE category_buffers SET buffer_id = ? WHERE buffer_id = ?`,
);

// The survivor keeps its own number; without one it takes the absorbed row's.
const adoptNumberStmt = db.prepare(
  `UPDATE OR IGNORE buffer_numbers SET buffer_id = ? WHERE buffer_id = ?`,
);

// A buffer has one home, and the adopts can leave it two. A favorite wins over
// a category, and a category over a pin.
const dropCategoryOfFavoriteStmt = db.prepare(
  `DELETE FROM category_buffers
    WHERE buffer_id = @id
      AND EXISTS (SELECT 1 FROM favorite_buffers f
                   WHERE f.buffer_id = @id AND f.user_id = category_buffers.user_id)`,
);
const dropPinOfCategorizedStmt = db.prepare(
  `DELETE FROM pinned_buffers
    WHERE buffer_id = @id
      AND EXISTS (SELECT 1 FROM category_buffers c WHERE c.buffer_id = @id)`,
);

const adoptNicklistStmt = db.prepare(
  `UPDATE OR IGNORE nicklist_collapsed SET buffer_id = ? WHERE buffer_id = ?`,
);
const adoptNotifyStmt = db.prepare(
  `UPDATE OR IGNORE channel_notify_settings SET buffer_id = ? WHERE buffer_id = ?`,
);
// The survivor keeps its own value for a setting; one only the absorbed row had moves (#1768).
const adoptSettingsStmt = db.prepare(
  `UPDATE OR IGNORE buffer_settings SET buffer_id = ? WHERE buffer_id = ?`,
);
const adoptDraftStmt = db.prepare(
  `UPDATE OR IGNORE user_drafts SET buffer_id = ? WHERE buffer_id = ?`,
);
const draftBodyStmt = db.prepare(
  `SELECT body FROM user_drafts WHERE user_id = ? AND buffer_id = ?`,
);

// Autojoin and the +k key belong to the channel both rows name, so the
// survivor takes their union. `key` is encrypted at rest; the blob is copied.
const mergeChannelPropsStmt = db.prepare(`
  UPDATE buffers SET
    autojoin = MAX(autojoin, (SELECT b2.autojoin FROM buffers b2 WHERE b2.id = @absorbed)),
    key = COALESCE(key, (SELECT b2.key FROM buffers b2 WHERE b2.id = @absorbed))
  WHERE id = @survivor
`);

const renumberPinsStmt = db.prepare(`
  UPDATE pinned_buffers SET position = (
    SELECT rn - 1 FROM (
      SELECT p2.buffer_id AS bid2,
             ROW_NUMBER() OVER (
               PARTITION BY p2.user_id, p2.network_id ORDER BY p2.position, p2.buffer_id
             ) AS rn
      FROM pinned_buffers p2
      WHERE p2.user_id = pinned_buffers.user_id AND p2.network_id = pinned_buffers.network_id
    ) WHERE bid2 = pinned_buffers.buffer_id
  )
  WHERE user_id = ? AND network_id = ?
`);

/**
 * Absorbs one buffer row into another, inside the caller's transaction. Used
 * by rename merges and the CASEMAPPING re-fold pass (#707). Only the newest
 * `chunkRows` messages move here; if more remain, the absorbed row stays as a
 * draining row and the rest follow in the background (#1307).
 */
export function absorbBufferRow(
  userId: number,
  networkId: number,
  survivor: { id: number; state: string },
  absorbed: { id: number; state: string },
  chunkRows?: number,
  // False when the rows name different conversations (#1007): the survivor
  // keeps its own autojoin flag and key.
  sameConversation = true,
): { draftChanged: boolean } {
  const draftBefore = (draftBodyStmt.get(userId, survivor.id) as { body: string } | undefined)
    ?.body;
  const chunk = mergeChunkRows(chunkRows);
  repointDraining(survivor.id, absorbed.id);
  const moved = moveMessageChunk(survivor.id, absorbed.id, chunk);
  repointInputHistory.run(survivor.id, absorbed.id);
  mergeReadsStmt.run({ survivor: survivor.id, absorbed: absorbed.id });
  adoptReadsStmt.run(survivor.id, absorbed.id);
  adoptPinStmt.run(survivor.id, absorbed.id);
  adoptFavoriteStmt.run(survivor.id, absorbed.id);
  adoptCategoryStmt.run(survivor.id, absorbed.id);
  dropCategoryOfFavoriteStmt.run({ id: survivor.id });
  dropPinOfCategorizedStmt.run({ id: survivor.id });
  adoptNumberStmt.run(survivor.id, absorbed.id);
  adoptNicklistStmt.run(survivor.id, absorbed.id);
  adoptNotifyStmt.run(survivor.id, absorbed.id);
  adoptSettingsStmt.run(survivor.id, absorbed.id);
  adoptDraftStmt.run(survivor.id, absorbed.id);
  if (sameConversation) {
    mergeChannelPropsStmt.run({ survivor: survivor.id, absorbed: absorbed.id });
  }
  if (absorbed.state === 'open' && survivor.state !== 'open') setOpenStmt.run(survivor.id);
  // Rows that lost an UPDATE OR IGNORE above cascade with the deleted row;
  // leaveDraining deletes them by hand.
  if (moved === chunk && bufferHasMessages(absorbed.id)) {
    leaveDraining(survivor.id, absorbed.id, chunk);
  } else {
    deleteRowStmt.run(absorbed.id);
  }
  renumberPinsStmt.run(userId, networkId);
  renumberFavorites(userId);
  const draftAfter = (draftBodyStmt.get(userId, survivor.id) as { body: string } | undefined)?.body;
  return { draftChanged: draftAfter !== draftBefore };
}

const work = db.transaction(
  (
    userId: number,
    networkId: number,
    from: string,
    to: string,
    chunkRows: number | undefined,
  ): RenameResult | undefined => {
    const src = resolveBuffer(userId, networkId, from);
    if (!src) return undefined;
    const noop: RenameResult = {
      renamed: false,
      bufferId: src.id,
      from: src.target,
      to: src.target,
      merged: false,
      draftChanged: false,
      open: src.state === 'open',
      rulesMoved: NO_RULE_SCOPE_MOVES,
    };
    // Sentinel buffers (`:`-prefixed) are never renamed, nor renamed onto.
    if (src.target.startsWith(':') || to.startsWith(':')) return noop;
    const toFolded = foldTargetFor(networkId, to);

    // Same identity under the fold: only the display casing changes.
    if (toFolded === src.targetFolded) {
      if (src.target === to) return noop;
      setName.run(to, toFolded, src.id);
      moveChannelName(userId, networkId, src.target, to);
      return {
        renamed: true,
        bufferId: src.id,
        from: src.target,
        to,
        merged: false,
        draftChanged: false,
        open: src.state === 'open',
        // Rule scopes match as text, ASCII-case-insensitively, but under
        // rfc1459 `#chat{dev}` and `#chat[dev]` fold to one channel, so a
        // scope can still have to move here.
        rulesMoved: moveRuleScopes(userId, networkId, src.target, to, (name) =>
          foldTargetFor(networkId, name),
        ),
      };
    }

    const rulesMoved = moveRuleScopes(userId, networkId, src.target, to, (name) =>
      foldTargetFor(networkId, name),
    );
    moveChannelName(userId, networkId, src.target, to);
    const dest = resolveBuffer(userId, networkId, to);
    if (!dest) {
      setName.run(to, toFolded, src.id);
      return {
        renamed: true,
        bufferId: src.id,
        from: src.target,
        to,
        merged: false,
        draftChanged: false,
        open: src.state === 'open',
        rulesMoved,
      };
    }

    const { draftChanged } = absorbBufferRow(userId, networkId, src, dest, chunkRows);
    setName.run(to, toFolded, src.id);
    return {
      renamed: true,
      bufferId: src.id,
      from: src.target,
      to,
      merged: true,
      mergedFromBufferId: dest.id,
      draftChanged,
      open: src.state === 'open' || dest.state === 'open',
      rulesMoved,
    };
  },
);

/**
 * Merges when a buffer already holds the new name. IMMEDIATE because it reads
 * before it writes: on a hosted cell a deferred BEGIN in that shape hits
 * Litestream's SQLITE_BUSY_SNAPSHOT. Undefined when the source does not exist.
 */
export function renameBuffer(
  userId: number,
  networkId: number,
  from: string,
  to: string,
  chunkRows?: number,
): RenameResult | undefined {
  if (!to || !from) return undefined;
  return work.immediate(userId, networkId, from, to, chunkRows);
}

export type MergeRefusal =
  // Not a buffer of the user's, or one already draining.
  | 'not_found'
  | 'same_buffer'
  | 'different_network'
  // Only channel into channel or DM into DM.
  | 'kind';

export interface MergeResult {
  networkId: number;
  /** The buffer merged into; it keeps its id and name. */
  bufferId: number;
  /** Clients must drop this buffer. */
  mergedFromBufferId: number;
  /** The gone buffer's name, and the surviving one's. */
  from: string;
  to: string;
  kind: 'channel' | 'dm';
  draftChanged: boolean;
  open: boolean;
  /** The surviving buffer's `/clear` marker (0 = none). */
  cleared: { clearedBeforeId: number; clearedAt: string | null };
  /** Rules rescoped from the gone buffer's name to the surviving one (#719). */
  rulesMoved: RuleScopeMoves;
}

const setRetentionStmt = db.prepare(`
  INSERT INTO buffer_retention (user_id, buffer_id, max_lines, updated_at)
  VALUES (?, ?, ?, datetime('now'))
  ON CONFLICT (user_id, buffer_id)
  DO UPDATE SET max_lines = excluded.max_lines, updated_at = excluded.updated_at
`);

// absorbBufferRow keeps the later `/clear` marker, which across two
// conversations would hide visible lines of the other. A requested merge keeps
// the earlier marker, and none when either had none.
const clearMarkerStmt = db.prepare(
  `SELECT cleared_before_message_id AS id, cleared_at AS at
     FROM buffer_reads WHERE user_id = ? AND buffer_id = ?`,
);
const setClearMarkerStmt = db.prepare(
  `UPDATE buffer_reads SET cleared_before_message_id = ?, cleared_at = ?
    WHERE user_id = ? AND buffer_id = ?`,
);
type ClearMarker = { id: number | null; at: string | null } | undefined;

const mergeWork = db.transaction(
  (
    userId: number,
    fromId: number,
    intoId: number,
    chunkRows: number | undefined,
    retentionLines: number | undefined,
  ): MergeResult | { refused: MergeRefusal } => {
    if (fromId === intoId) return { refused: 'same_buffer' };
    const from = requireBufferForUser(userId, fromId);
    const into = requireBufferForUser(userId, intoId);
    if (!from || !into) return { refused: 'not_found' };
    if (from.networkId == null || from.networkId !== into.networkId) {
      return { refused: 'different_network' };
    }
    if (from.kind !== into.kind || (from.kind !== 'channel' && from.kind !== 'dm')) {
      return { refused: 'kind' };
    }
    const networkId = from.networkId;
    const rulesMoved = moveRuleScopes(userId, networkId, from.target, into.target, (name) =>
      foldTargetFor(networkId, name),
    );
    moveChannelName(userId, networkId, from.target, into.target);
    if (retentionLines !== undefined) setRetentionStmt.run(userId, into.id, retentionLines);
    const fromClear = clearMarkerStmt.get(userId, from.id) as ClearMarker;
    const intoClear = clearMarkerStmt.get(userId, into.id) as ClearMarker;
    const { draftChanged } = absorbBufferRow(userId, networkId, into, from, chunkRows, false);
    const earlier =
      fromClear?.id && intoClear?.id ? (fromClear.id < intoClear.id ? fromClear : intoClear) : null;
    setClearMarkerStmt.run(earlier?.id ?? null, earlier?.at ?? null, userId, into.id);
    setDrainingNameStmt.run(into.target, into.id);
    return {
      networkId,
      bufferId: into.id,
      mergedFromBufferId: from.id,
      from: from.target,
      to: into.target,
      kind: from.kind,
      draftChanged,
      open: into.state === 'open' || from.state === 'open',
      cleared: { clearedBeforeId: earlier?.id ?? 0, clearedAt: earlier?.at ?? null },
      rulesMoved,
    };
  },
);

/**
 * Merges `fromId` into `intoId` at the user's request (#1007). It cannot be
 * undone: lines keep no record of the buffer they came from. IMMEDIATE for
 * renameBuffer's reason.
 */
export function mergeBuffers(
  userId: number,
  fromId: number,
  intoId: number,
  chunkRows?: number,
  // History cap to store on the survivor when its own would trim what the
  // other kept.
  retentionLines?: number,
): MergeResult | { refused: MergeRefusal } {
  return mergeWork.immediate(userId, fromId, intoId, chunkRows, retentionLines);
}
