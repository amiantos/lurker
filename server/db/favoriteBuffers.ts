// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { resolveBuffer } from './bufferResolve.js';

// Positions are dense per user: one global order spanning networks. Clients
// render it as kind-filtered sections, so a subset reorder keeps the relative
// order of unmentioned rows (#405).

export interface FavoriteEntry {
  networkId: number;
  target: string;
  bufferId: number;
}

const listForUserStmt = db.prepare(`
  SELECT b.network_id AS networkId, b.target AS target, f.buffer_id AS bufferId
  FROM favorite_buffers f JOIN buffers b ON b.id = f.buffer_id
  WHERE f.user_id = ?
  ORDER BY f.position ASC, b.target ASC
`);

const nextPositionStmt = db.prepare(`
  SELECT COALESCE(MAX(position), -1) + 1 AS next
  FROM favorite_buffers
  WHERE user_id = ?
`);

const insertStmt = db.prepare(`
  INSERT OR IGNORE INTO favorite_buffers (user_id, buffer_id, position)
  VALUES (?, ?, ?)
`);

const deleteStmt = db.prepare(`
  DELETE FROM favorite_buffers
  WHERE user_id = ? AND buffer_id = ?
`);

const allForUserStmt = db.prepare(`
  SELECT buffer_id AS bufferId, position FROM favorite_buffers
  WHERE user_id = ?
  ORDER BY position ASC
`);

const setPositionStmt = db.prepare(`
  UPDATE favorite_buffers SET position = ?
  WHERE user_id = ? AND buffer_id = ?
`);

export function listFavoritesForUser(userId: number): FavoriteEntry[] {
  return listForUserStmt.all(userId) as FavoriteEntry[];
}

const isFavoriteStmt = db.prepare(`
  SELECT 1 FROM favorite_buffers WHERE user_id = ? AND buffer_id = ?
`);

/** Gates the friend-online notification. Kind-checked so a favorited channel
 *  never reads as a person. */
export function isFavoriteDmPeer(userId: number, networkId: number, nick: string): boolean {
  const buffer = resolveBuffer(userId, networkId, nick);
  if (!buffer || buffer.kind !== 'dm') return false;
  return isFavoriteStmt.get(userId, buffer.id) !== undefined;
}

// A network delete cascades favorite rows away and leaves holes; the reorder
// rewrites assume dense 0..n-1.
export function renumberFavorites(userId: number): void {
  const remaining = allForUserStmt.all(userId) as Array<{
    bufferId: number;
    position: number;
  }>;
  let i = 0;
  for (const row of remaining) {
    if (row.position !== i) setPositionStmt.run(i, userId, row.bufferId);
    i += 1;
  }
}

// A closed buffer is refused: closing unfavorites, and a favorite from a tab
// that has not seen the close would reappear when the buffer reopens.
// Returns true when a row was added.
export function favoriteBuffer(userId: number, networkId: number, target: string): boolean {
  const buffer = resolveBuffer(userId, networkId, target);
  if (!buffer || buffer.state === 'closed') return false;
  let added = 0;
  const tx = db.transaction(() => {
    const { next } = nextPositionStmt.get(userId) as { next: number };
    added = insertStmt.run(userId, buffer.id, next).changes;
  });
  tx();
  return added > 0;
}

export function unfavoriteBuffer(userId: number, networkId: number, target: string): boolean {
  const buffer = resolveBuffer(userId, networkId, target);
  if (!buffer) return false;
  let removed = 0;
  const tx = db.transaction(() => {
    removed = deleteStmt.run(userId, buffer.id).changes;
    if (removed > 0) renumberFavorites(userId);
  });
  tx();
  return removed > 0;
}

// Returns null for an unknown or duplicated id: the client's set is stale.
// `bufferIds` may be a subset; supplied ids take the front in the given order.
export function reorderFavorites(userId: number, bufferIds: number[]): FavoriteEntry[] | null {
  const currentIds = (allForUserStmt.all(userId) as Array<{ bufferId: number }>).map(
    (r) => r.bufferId,
  );
  const current = new Set(currentIds);
  const seen = new Set<number>();
  for (const id of bufferIds) {
    if (!current.has(id) || seen.has(id)) return null;
    seen.add(id);
  }
  const next = [...bufferIds, ...currentIds.filter((id) => !seen.has(id))];
  const tx = db.transaction(() => {
    let i = 0;
    for (const id of next) {
      setPositionStmt.run(i, userId, id);
      i += 1;
    }
  });
  tx();
  return listFavoritesForUser(userId);
}
