// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// FiSH key storage (#1607). A key belongs to a channel or nick on a network,
// folded by that network's casemapping, and is encrypted at rest.

import db from './index.js';
import { foldTargetFor } from './buffers.js';
import { decryptSecret, encryptSecret } from '../utils/secretCrypto.js';
import type { FishMode } from '../services/fish/codec.js';

export interface FishKey {
  /** As given, for display. */
  target: string;
  key: string;
  mode: FishMode;
  /** The mode may still follow the peer's first line (a DH1080 exchange that
   *  named none). */
  modeOpen: boolean;
}

interface Row {
  target: string;
  key_enc: string;
  mode: FishMode;
  mode_open: number;
}

const fromRow = (r: Row): FishKey => ({
  target: r.target,
  key: decryptSecret(r.key_enc) ?? '',
  mode: r.mode,
  modeOpen: !!r.mode_open,
});

const getStmt = db.prepare(
  `SELECT target, key_enc, mode, mode_open FROM fish_keys
    WHERE user_id = ? AND network_id = ? AND target_folded = ?`,
);
const upsertStmt = db.prepare(`
  INSERT INTO fish_keys (user_id, network_id, target, target_folded, key_enc, mode, mode_open)
  VALUES (@userId, @networkId, @target, @folded, @keyEnc, @mode, @modeOpen)
  ON CONFLICT (user_id, network_id, target_folded) DO UPDATE SET
    target = excluded.target, key_enc = excluded.key_enc, mode = excluded.mode,
    mode_open = excluded.mode_open, created_at = datetime('now')
`);
const deleteStmt = db.prepare(
  `DELETE FROM fish_keys WHERE user_id = ? AND network_id = ? AND target_folded = ?`,
);
const setModeStmt = db.prepare(
  `UPDATE fish_keys SET mode = ?, mode_open = 0
    WHERE user_id = ? AND network_id = ? AND target_folded = ?`,
);
const listTargetsStmt = db.prepare(
  `SELECT target FROM fish_keys WHERE user_id = ? AND network_id = ? ORDER BY target_folded`,
);
const renameStmt = db.prepare(
  `UPDATE fish_keys SET target = ? WHERE user_id = ? AND network_id = ? AND target_folded = ?`,
);
const moveStmt = db.prepare(
  `UPDATE OR IGNORE fish_keys SET target = @to, target_folded = @toFolded
    WHERE user_id = @userId AND network_id = @networkId AND target_folded = @fromFolded`,
);

export function getFishKey(userId: number, networkId: number, target: string): FishKey | null {
  const row = getStmt.get(userId, networkId, foldTargetFor(networkId, target)) as Row | undefined;
  return row ? fromRow(row) : null;
}

export function setFishKey(
  userId: number,
  networkId: number,
  target: string,
  key: string,
  mode: FishMode,
  modeOpen = false,
): void {
  upsertStmt.run({
    userId,
    networkId,
    target,
    folded: foldTargetFor(networkId, target),
    keyEnc: encryptSecret(key),
    mode,
    modeOpen: modeOpen ? 1 : 0,
  });
}

const foldRowsStmt = db.prepare(
  `SELECT user_id AS userId, target, target_folded AS folded FROM fish_keys WHERE network_id = ?`,
);
const refoldStmt = db.prepare(
  `UPDATE OR IGNORE fish_keys SET target_folded = ?
    WHERE user_id = ? AND network_id = ? AND target_folded = ?`,
);

/**
 * Refiles every key after the network's CASEMAPPING changed. Two names that
 * now fold together keep the first's key. Call after the casemapping cache has
 * been invalidated.
 */
export function refoldFishKeys(networkId: number): void {
  for (const row of foldRowsStmt.all(networkId) as {
    userId: number;
    target: string;
    folded: string;
  }[]) {
    const folded = foldTargetFor(networkId, row.target);
    if (folded === row.folded) continue;
    if (refoldStmt.run(folded, row.userId, networkId, row.folded).changes === 0) {
      deleteStmt.run(row.userId, networkId, row.folded);
    }
  }
}

/** True when there was one. */
export function deleteFishKey(userId: number, networkId: number, target: string): boolean {
  return deleteStmt.run(userId, networkId, foldTargetFor(networkId, target)).changes > 0;
}

export function setFishKeyMode(
  userId: number,
  networkId: number,
  target: string,
  mode: FishMode,
): void {
  setModeStmt.run(mode, userId, networkId, foldTargetFor(networkId, target));
}

export function listFishTargets(userId: number, networkId: number): string[] {
  return (listTargetsStmt.all(userId, networkId) as { target: string }[]).map((r) => r.target);
}

/**
 * Moves a key on a rename. A key `to` already has stays, and `from`'s is
 * dropped. True when a key moved.
 */
export function moveFishKey(userId: number, networkId: number, from: string, to: string): boolean {
  const fromFolded = foldTargetFor(networkId, from);
  const toFolded = foldTargetFor(networkId, to);
  if (fromFolded === toFolded) {
    // Only the casing changed.
    renameStmt.run(to, userId, networkId, toFolded);
    return false;
  }
  const moved = moveStmt.run({ userId, networkId, to, toFolded, fromFolded }).changes > 0;
  if (!moved) deleteStmt.run(userId, networkId, fromFolded);
  return moved;
}
