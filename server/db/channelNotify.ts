// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { resolveBuffer } from './bufferResolve.js';

export interface ChannelNotifyShape {
  notifyAlways: boolean;
}

// notify_always: every message in the channel triggers push/toast, with no
// visual highlight.

const getStmt = db.prepare(`
  SELECT notify_always FROM channel_notify_settings
  WHERE user_id = ? AND buffer_id = ?
`);

const listForUserStmt = db.prepare(`
  SELECT b.network_id AS networkId, b.target AS target, b.id AS bufferId,
         c.notify_always AS notifyAlways
  FROM channel_notify_settings c JOIN buffers b ON b.id = c.buffer_id
  WHERE c.user_id = ? AND c.notify_always = 1
`);

const upsertStmt = db.prepare(`
  INSERT INTO channel_notify_settings (user_id, buffer_id, notify_always, updated_at)
  VALUES (?, ?, 1, datetime('now'))
  ON CONFLICT(user_id, buffer_id)
  DO UPDATE SET notify_always = 1, updated_at = excluded.updated_at
`);

const deleteStmt = db.prepare(`
  DELETE FROM channel_notify_settings
  WHERE user_id = ? AND buffer_id = ?
`);

export function getChannelNotifyAlways(userId: number, networkId: number, target: string): boolean {
  const buffer = resolveBuffer(userId, networkId, target);
  if (!buffer) return false;
  const row = getStmt.get(userId, buffer.id) as { notify_always: number } | undefined;
  return !!(row && row.notify_always);
}

export function getChannelFlags(
  userId: number,
  networkId: number,
  target: string,
): ChannelNotifyShape {
  return { notifyAlways: getChannelNotifyAlways(userId, networkId, target) };
}

// Shaped to match the client's channelNotify store.
export function listChannelNotifyForUser(
  userId: number,
): Map<number, Record<string, ChannelNotifyShape>> {
  const byNetwork = new Map<number, Record<string, ChannelNotifyShape>>();
  for (const row of listForUserStmt.all(userId) as Array<{
    networkId: number;
    target: string;
    notifyAlways: number;
  }>) {
    if (!byNetwork.has(row.networkId)) byNetwork.set(row.networkId, {});
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    byNetwork.get(row.networkId)![row.target] = { notifyAlways: !!row.notifyAlways };
  }
  return byNetwork;
}

/** The snapshot's `channelNotifyBuffers`: listChannelNotifyForUser by buffer id. */
export function listChannelNotifyBuffersForUser(
  userId: number,
): Map<number, Array<{ bufferId: number; target: string }>> {
  const byNetwork = new Map<number, Array<{ bufferId: number; target: string }>>();
  for (const row of listForUserStmt.all(userId) as Array<{
    networkId: number;
    bufferId: number;
    target: string;
  }>) {
    if (!byNetwork.has(row.networkId)) byNetwork.set(row.networkId, []);
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    byNetwork.get(row.networkId)!.push({ bufferId: row.bufferId, target: row.target });
  }
  return byNetwork;
}

// Off deletes the row; a row only exists while the flag is on.
export function setChannelNotifyAlways(
  userId: number,
  networkId: number,
  target: string,
  notifyAlways: boolean,
): void {
  const buffer = resolveBuffer(userId, networkId, target);
  if (!buffer) return;
  if (notifyAlways) {
    upsertStmt.run(userId, buffer.id);
  } else {
    deleteStmt.run(userId, buffer.id);
  }
}
