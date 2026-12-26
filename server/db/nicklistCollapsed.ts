// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { resolveBuffer } from './bufferResolve.js';

// Only explicitly toggled channels have a row; the rest fall back to the
// client's look.layout.show_member_list default.

const listForUserStmt = db.prepare(`
  SELECT b.network_id AS networkId, b.target AS target, b.id AS bufferId,
         n.collapsed AS collapsed
  FROM nicklist_collapsed n JOIN buffers b ON b.id = n.buffer_id
  WHERE n.user_id = ?
`);

const listForUserNetworkStmt = db.prepare(`
  SELECT b.target AS target, n.collapsed AS collapsed
  FROM nicklist_collapsed n JOIN buffers b ON b.id = n.buffer_id
  WHERE n.user_id = ? AND b.network_id = ?
`);

const upsertStmt = db.prepare(`
  INSERT INTO nicklist_collapsed (user_id, buffer_id, collapsed)
  VALUES (?, ?, ?)
  ON CONFLICT(user_id, buffer_id)
  DO UPDATE SET collapsed = excluded.collapsed
`);

export function listCollapsedForUser(userId: number): Map<number, Record<string, boolean>> {
  const byNetwork = new Map<number, Record<string, boolean>>();
  for (const row of listForUserStmt.all(userId) as Array<{
    networkId: number;
    target: string;
    collapsed: number;
  }>) {
    if (!byNetwork.has(row.networkId)) byNetwork.set(row.networkId, {});
    byNetwork.get(row.networkId)![row.target] = !!row.collapsed;
  }
  return byNetwork;
}

/** The snapshot's `collapsedNicklistIds`: listCollapsedForUser keyed by buffer id. */
export function listCollapsedIdsForUser(userId: number): Map<number, Record<number, boolean>> {
  const byNetwork = new Map<number, Record<number, boolean>>();
  for (const row of listForUserStmt.all(userId) as Array<{
    networkId: number;
    bufferId: number;
    collapsed: number;
  }>) {
    if (!byNetwork.has(row.networkId)) byNetwork.set(row.networkId, {});
    byNetwork.get(row.networkId)![row.bufferId] = !!row.collapsed;
  }
  return byNetwork;
}

export function listCollapsedForUserNetwork(
  userId: number,
  networkId: number,
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const row of listForUserNetworkStmt.all(userId, networkId) as Array<{
    target: string;
    collapsed: number;
  }>) {
    out[row.target] = !!row.collapsed;
  }
  return out;
}

export function setNicklistCollapsed(
  userId: number,
  networkId: number,
  target: string,
  collapsed: boolean | number,
): void {
  const buffer = resolveBuffer(userId, networkId, target);
  if (!buffer) return;
  upsertStmt.run(userId, buffer.id, collapsed ? 1 : 0);
}
