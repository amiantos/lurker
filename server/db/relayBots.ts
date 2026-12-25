// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { foldTargetFor } from './buffers.js';

// Relay-bot marks per (user, network, nick) (#277). A row's presence is the mark; empty
// `pattern` means the built-in formats, `source` labels a bot whose envelope names no platform (#1620).
// Nicks match by the network's casemapping: NOCASE alone misses `bridge{m}` for `Bridge[m]` under rfc1459.

export interface UserRelayBot {
  user_id: number;
  network_id: number;
  nick: string;
  pattern: string;
  source: string;
  created_at: string;
}

export interface RelayBotResult {
  nick: string;
  pattern: string;
  source: string;
}

const upsertStmt = db.prepare(`
  INSERT INTO user_relay_bots (user_id, network_id, nick, pattern, source, created_at)
  VALUES (@userId, @networkId, @nick, COALESCE(@pattern, ''), COALESCE(@source, ''), datetime('now'))
  ON CONFLICT(user_id, network_id, nick) DO UPDATE SET
    pattern = COALESCE(@pattern, pattern),
    source = COALESCE(@source, source)
`);

const deleteStmt = db.prepare(`
  DELETE FROM user_relay_bots
  WHERE user_id = @userId AND network_id = @networkId AND nick = @nick COLLATE NOCASE
`);

const getStmt = db.prepare(`
  SELECT nick, pattern, source FROM user_relay_bots
  WHERE user_id = ? AND network_id = ? AND nick = ? COLLATE NOCASE
`);

const listForUserStmt = db.prepare(`
  SELECT network_id AS networkId, nick, pattern, source
  FROM user_relay_bots
  WHERE user_id = ?
`);

const nicksStmt = db.prepare(`
  SELECT nick FROM user_relay_bots WHERE user_id = ? AND network_id = ?
`);

// The spelling the mark is stored under: the exact row, else the one the network folds the nick onto,
// else the nick as given.
function storedNick(userId: number, networkId: number, nick: string): string {
  const rows = nicksStmt.all(userId, networkId) as Array<{ nick: string }>;
  if (rows.some((r) => r.nick === nick)) return nick;
  const folded = foldTargetFor(networkId, nick);
  return rows.find((r) => foldTargetFor(networkId, r.nick) === folded)?.nick ?? nick;
}

/**
 * An undefined `pattern` or `source` keeps the stored value, so a client that predates `source` cannot
 * wipe it; `''` resets the template or clears the source.
 */
export function setRelayBot({
  userId,
  networkId,
  nick,
  pattern,
  source,
}: {
  userId: number;
  networkId: number;
  nick: string;
  pattern?: string;
  source?: string;
}): RelayBotResult | null {
  const stored = storedNick(userId, networkId, nick);
  upsertStmt.run({
    userId,
    networkId,
    nick: stored,
    pattern: pattern === undefined ? null : pattern.trim(),
    source: source === undefined ? null : source.trim(),
  });
  return (getStmt.get(userId, networkId, stored) as RelayBotResult | undefined) ?? null;
}

export function removeRelayBot({
  userId,
  networkId,
  nick,
}: {
  userId: number;
  networkId: number;
  nick: string;
}): void {
  deleteStmt.run({ userId, networkId, nick: storedNick(userId, networkId, nick) });
}

export function getRelayBot({
  userId,
  networkId,
  nick,
}: {
  userId: number;
  networkId: number;
  nick: string;
}): RelayBotResult | null {
  const stored = storedNick(userId, networkId, nick);
  return (getStmt.get(userId, networkId, stored) as RelayBotResult | undefined) ?? null;
}

export function listForUserGrouped(userId: number): Map<number, RelayBotResult[]> {
  const out = new Map<number, RelayBotResult[]>();
  for (const row of listForUserStmt.all(userId) as Array<RelayBotResult & { networkId: number }>) {
    const entry = { nick: row.nick, pattern: row.pattern, source: row.source };
    const list = out.get(row.networkId);
    if (list) list.push(entry);
    else out.set(row.networkId, [entry]);
  }
  return out;
}
