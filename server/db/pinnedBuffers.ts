// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { resolveBuffer } from './bufferResolve.js';

// Keyed (user_id, buffer_id). network_id is denormalized scope: position
// density is per (user, network).

const listForUserNetworkStmt = db.prepare(`
  SELECT b.target AS target
  FROM pinned_buffers p JOIN buffers b ON b.id = p.buffer_id
  WHERE p.user_id = ? AND p.network_id = ?
  ORDER BY p.position ASC, b.target ASC
`);

const listForUserStmt = db.prepare(`
  SELECT p.network_id AS networkId, b.target AS target, p.buffer_id AS bufferId
  FROM pinned_buffers p JOIN buffers b ON b.id = p.buffer_id
  WHERE p.user_id = ?
  ORDER BY p.network_id ASC, p.position ASC, b.target ASC
`);

const nextPositionStmt = db.prepare(`
  SELECT COALESCE(MAX(position), -1) + 1 AS next
  FROM pinned_buffers
  WHERE user_id = ? AND network_id = ?
`);

const insertStmt = db.prepare(`
  INSERT OR IGNORE INTO pinned_buffers (user_id, buffer_id, network_id, position)
  VALUES (?, ?, ?, ?)
`);

const deleteStmt = db.prepare(`
  DELETE FROM pinned_buffers
  WHERE user_id = ? AND buffer_id = ?
`);

const allForUserNetworkStmt = db.prepare(`
  SELECT buffer_id AS bufferId, position FROM pinned_buffers
  WHERE user_id = ? AND network_id = ?
  ORDER BY position ASC
`);

const setPositionStmt = db.prepare(`
  UPDATE pinned_buffers SET position = ?
  WHERE user_id = ? AND buffer_id = ?
`);

export function listPinnedForUserNetwork(userId: number, networkId: number): string[] {
  return (listForUserNetworkStmt.all(userId, networkId) as Array<{ target: string }>).map(
    (r) => r.target,
  );
}

const listWithIdsStmt = db.prepare(`
  SELECT p.buffer_id AS bufferId, b.target AS target
  FROM pinned_buffers p JOIN buffers b ON b.id = p.buffer_id
  WHERE p.user_id = ? AND p.network_id = ?
  ORDER BY p.position ASC, b.target ASC
`);

/** The pins-changed frame ships these as parallel-indexed `pinned` and `pinnedIds`. */
export function listPinnedWithIds(
  userId: number,
  networkId: number,
): Array<{ bufferId: number; target: string }> {
  return listWithIdsStmt.all(userId, networkId) as Array<{ bufferId: number; target: string }>;
}

export function listPinnedForUser(userId: number): Map<number, string[]> {
  const byNetwork = new Map<number, string[]>();
  for (const row of listForUserStmt.all(userId) as Array<{
    networkId: number;
    target: string;
  }>) {
    if (!byNetwork.has(row.networkId)) byNetwork.set(row.networkId, []);
    byNetwork.get(row.networkId)!.push(row.target);
  }
  return byNetwork;
}

/** The snapshot's `pinnedIds`: the same rows in the same order as listPinnedForUser. */
export function listPinnedIdsForUser(userId: number): Map<number, number[]> {
  const byNetwork = new Map<number, number[]>();
  for (const row of listForUserStmt.all(userId) as Array<{ networkId: number; bufferId: number }>) {
    if (!byNetwork.has(row.networkId)) byNetwork.set(row.networkId, []);
    byNetwork.get(row.networkId)!.push(row.bufferId);
  }
  return byNetwork;
}

// Positions stay dense (0..n-1).
function renumber(userId: number, networkId: number): void {
  const remaining = allForUserNetworkStmt.all(userId, networkId) as Array<{
    bufferId: number;
    position: number;
  }>;
  let i = 0;
  for (const row of remaining) {
    if (row.position !== i) setPositionStmt.run(i, userId, row.bufferId);
    i += 1;
  }
}

// Idempotent: re-pinning keeps the existing position.
export function pinBuffer(userId: number, networkId: number, target: string): string[] {
  const buffer = resolveBuffer(userId, networkId, target);
  if (buffer) {
    const tx = db.transaction(() => {
      const { next } = nextPositionStmt.get(userId, networkId) as { next: number };
      insertStmt.run(userId, buffer.id, networkId, next);
    });
    tx();
  }
  return listPinnedForUserNetwork(userId, networkId);
}

export function unpinBuffer(userId: number, networkId: number, target: string): string[] {
  const buffer = resolveBuffer(userId, networkId, target);
  if (buffer) {
    const tx = db.transaction(() => {
      deleteStmt.run(userId, buffer.id);
      renumber(userId, networkId);
    });
    tx();
  }
  return listPinnedForUserNetwork(userId, networkId);
}

// Null when nothing was removed, so the caller can skip the pins-changed broadcast.
export function unpinBufferCaseInsensitive(
  userId: number,
  networkId: number,
  target: string,
): string[] | null {
  const buffer = resolveBuffer(userId, networkId, target);
  if (!buffer) return null;
  let removed = 0;
  const tx = db.transaction(() => {
    removed = deleteStmt.run(userId, buffer.id).changes;
    if (removed > 0) renumber(userId, networkId);
  });
  tx();
  if (removed === 0) return null;
  return listPinnedForUserNetwork(userId, networkId);
}

// Null when a target is not pinned or is duplicated: the client's set is stale
// and the caller echoes the authoritative order. The list may be a subset: the
// client only shows pins with an open buffer, and hidden pins keep their order last (#405).
export function reorderPins(userId: number, networkId: number, targets: string[]): string[] | null {
  const pinnedIds = (
    allForUserNetworkStmt.all(userId, networkId) as Array<{ bufferId: number }>
  ).map((r) => r.bufferId);
  const pinned = new Set(pinnedIds);
  const seen = new Set<number>();
  const suppliedIds: number[] = [];
  for (const t of targets) {
    const buffer = resolveBuffer(userId, networkId, t);
    if (!buffer || !pinned.has(buffer.id) || seen.has(buffer.id)) return null;
    seen.add(buffer.id);
    suppliedIds.push(buffer.id);
  }
  const next = [...suppliedIds, ...pinnedIds.filter((id) => !seen.has(id))];
  const tx = db.transaction(() => {
    let i = 0;
    for (const id of next) {
      setPositionStmt.run(i, userId, id);
      i += 1;
    }
  });
  tx();
  return listPinnedForUserNetwork(userId, networkId);
}
