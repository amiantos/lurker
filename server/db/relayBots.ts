// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { foldTargetFor } from './buffers.js';

// Per-(user, network, nick) relay-bot marks (#277). A marked nick is a relay /
// bridge bot whose messages wrap another person's speech in an envelope like
// `[Discord] <alice> hi`; the client re-attributes those lines to the embedded
// speaker. A row's presence IS the mark; `pattern` is an optional custom
// template (empty = use the built-in default formats) and `source` an optional
// fixed label for a bot whose envelope names no platform (#1620). The same nick on
// different networks is its own row because the bots may be unrelated. A nick
// is matched to its row by the network's casemapping (see storedNick): the
// column's NOCASE alone misses `bridge{m}` for `Bridge[m]` under rfc1459.

/** A row from the `user_relay_bots` table. */
export interface UserRelayBot {
  user_id: number;
  network_id: number;
  nick: string;
  pattern: string;
  source: string;
  continuation_bytes: number;
  created_at: string;
}

/** Projected mark returned to callers. */
export interface RelayBotResult {
  nick: string;
  pattern: string;
  source: string;
  continuationBytes: number;
}

const upsertStmt = db.prepare(`
  INSERT INTO user_relay_bots (user_id, network_id, nick, pattern, source, continuation_bytes, created_at)
  VALUES (@userId, @networkId, @nick, COALESCE(@pattern, ''), COALESCE(@source, ''),
          COALESCE(@continuationBytes, 0), datetime('now'))
  ON CONFLICT(user_id, network_id, nick) DO UPDATE SET
    pattern = COALESCE(@pattern, pattern),
    source = COALESCE(@source, source),
    continuation_bytes = COALESCE(@continuationBytes, continuation_bytes)
`);

const deleteStmt = db.prepare(`
  DELETE FROM user_relay_bots
  WHERE user_id = @userId AND network_id = @networkId AND nick = @nick COLLATE NOCASE
`);

const getStmt = db.prepare(`
  SELECT nick, pattern, source, continuation_bytes AS continuationBytes FROM user_relay_bots
  WHERE user_id = ? AND network_id = ? AND nick = ? COLLATE NOCASE
`);

const listForUserStmt = db.prepare(`
  SELECT network_id AS networkId, nick, pattern, source, continuation_bytes AS continuationBytes
  FROM user_relay_bots
  WHERE user_id = ?
`);

const nicksStmt = db.prepare(`
  SELECT nick FROM user_relay_bots WHERE user_id = ? AND network_id = ?
`);

// The spelling this nick's mark is stored under, or the nick as given when it
// has none: the exact row first, then the one the network folds it onto.
function storedNick(userId: number, networkId: number, nick: string): string {
  const rows = nicksStmt.all(userId, networkId) as Array<{ nick: string }>;
  if (rows.some((r) => r.nick === nick)) return nick;
  const folded = foldTargetFor(networkId, nick);
  return rows.find((r) => foldTargetFor(networkId, r.nick) === folded)?.nick ?? nick;
}

/**
 * Mark a nick as a relay bot (upsert), optionally with a custom template and a
 * fixed source. A field left undefined says nothing about it and keeps what is
 * stored: a caller setting one need not resend the other, and a client that
 * predates `source` can't wipe it. `''` resets the template, or clears the source.
 */
export function setRelayBot({
  userId,
  networkId,
  nick,
  pattern,
  source,
  continuationBytes,
}: {
  userId: number;
  networkId: number;
  nick: string;
  pattern?: string;
  source?: string;
  continuationBytes?: number;
}): RelayBotResult | null {
  const stored = storedNick(userId, networkId, nick);
  upsertStmt.run({
    userId,
    networkId,
    nick: stored,
    continuationBytes: continuationBytes ?? null,
    pattern: pattern === undefined ? null : pattern.trim(),
    source: source === undefined ? null : source.trim(),
  });
  return (getStmt.get(userId, networkId, stored) as RelayBotResult | undefined) ?? null;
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

// Map<networkId, RelayBotResult[]> for snapshot seeding.
export function listForUserGrouped(userId: number): Map<number, RelayBotResult[]> {
  const out = new Map<number, RelayBotResult[]>();
  for (const row of listForUserStmt.all(userId) as Array<RelayBotResult & { networkId: number }>) {
    const { networkId, ...entry } = row;
    const list = out.get(networkId);
    if (list) list.push(entry);
    else out.set(networkId, [entry]);
  }
  return out;
}
