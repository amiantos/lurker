// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';

// Per-(user, network, nick) relay-bot marks (#277). A marked nick is a relay /
// bridge bot whose messages wrap another person's speech in an envelope like
// `[Discord] <alice> hi`; the client re-attributes those lines to the embedded
// speaker. A row's presence IS the mark; `pattern` is an optional custom
// template (empty = use the built-in default formats) and `source` an optional
// fixed label for a bot whose envelope names no platform (#1620). nick collates NOCASE so
// case-flips don't fragment, and the same nick on different networks is its own
// row because the bots may be unrelated.

/** A row from the `user_relay_bots` table. */
export interface UserRelayBot {
  user_id: number;
  network_id: number;
  nick: string;
  pattern: string;
  source: string;
  created_at: string;
}

/** Projected mark returned to callers. */
export interface RelayBotResult {
  nick: string;
  pattern: string;
  source: string;
}

const upsertStmt = db.prepare(`
  INSERT INTO user_relay_bots (user_id, network_id, nick, pattern, source, created_at)
  VALUES (@userId, @networkId, @nick, @pattern, COALESCE(@source, ''), datetime('now'))
  ON CONFLICT(user_id, network_id, nick) DO UPDATE SET
    pattern = excluded.pattern,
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

/**
 * Mark a nick as a relay bot (upsert), optionally with a custom template and a
 * fixed source. A `source` of undefined says nothing about it: a re-mark from a
 * client that predates the field keeps the one already stored. `''` clears it.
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
  pattern: string;
  source?: string;
}): RelayBotResult | null {
  upsertStmt.run({
    userId,
    networkId,
    nick,
    pattern: (pattern || '').trim(),
    source: source === undefined ? null : source.trim(),
  });
  return (getStmt.get(userId, networkId, nick) as RelayBotResult | undefined) ?? null;
}

/** Clear a relay-bot mark. */
export function removeRelayBot({
  userId,
  networkId,
  nick,
}: {
  userId: number;
  networkId: number;
  nick: string;
}): void {
  deleteStmt.run({ userId, networkId, nick });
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
  return (getStmt.get(userId, networkId, nick) as RelayBotResult | undefined) ?? null;
}

// Map<networkId, [{ nick, pattern, source }, ...]> for snapshot seeding.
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
