// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import type { MetadataRecord } from '../services/irc/ircMetadata.js';

// Persistent mirror of a connection's `userMetadata` map (other nicks' IRCv3
// metadata), so departed peers keep their avatars across reconnects and
// restarts (#1246, #1269). No row cap: IrcConnection.snapshot bounds the wire.

export interface CachedUserMetadata {
  /** Case as last seen. */
  nick: string;
  nickLower: string;
  record: MetadataRecord;
  /** Null while the nick is a channel member, a watched DM peer or the user. */
  absentSince: string | null;
}

interface Row {
  nick: string;
  nick_lower: string;
  record: string;
  absent_since: string | null;
}

const listStmt = db.prepare(`
  SELECT nick, nick_lower, record, absent_since
    FROM user_metadata_cache WHERE network_id = ?
`);

const listRecentStmt = db.prepare(`
  SELECT nick, nick_lower, record, absent_since
    FROM user_metadata_cache
   WHERE network_id = ? AND (absent_since IS NULL OR absent_since >= ?)
`);

const upsertStmt = db.prepare(`
  INSERT INTO user_metadata_cache
    (network_id, user_id, nick, nick_lower, record, absent_since, updated_at)
  VALUES (@networkId, @userId, @nick, @nickLower, @record, @absentSince, datetime('now'))
  ON CONFLICT(network_id, nick_lower) DO UPDATE SET
    nick = excluded.nick,
    record = excluded.record,
    absent_since = excluded.absent_since,
    updated_at = excluded.updated_at
`);

const deleteStmt = db.prepare(`
  DELETE FROM user_metadata_cache WHERE network_id = ? AND nick_lower = ?
`);

// Only the line types a client draws an avatar or display name on. Served by
// idx_messages_net_nick (network, nick NOCASE).
const hasLinesStmt = db.prepare(`
  SELECT 1 FROM messages
   WHERE network_id = ? AND nick = ? COLLATE NOCASE
     AND type IN ('message', 'action', 'notice')
   LIMIT 1
`);

// The second parameter is a JSON array of lowercase nicks to keep.
const pruneStmt = db.prepare(`
  DELETE FROM user_metadata_cache AS c
   WHERE c.network_id = ?
     AND c.nick_lower NOT IN (SELECT value FROM json_each(?))
     AND NOT EXISTS (
       SELECT 1 FROM messages m
        WHERE m.network_id = c.network_id AND m.nick = c.nick COLLATE NOCASE
          AND m.type IN ('message', 'action', 'notice')
     )
  RETURNING nick, nick_lower
`);

function decode(row: Row): CachedUserMetadata | null {
  let record: unknown;
  try {
    record = JSON.parse(row.record);
  } catch {
    return null;
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const clean: MetadataRecord = {};
  for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
    if (typeof value === 'string') clean[key] = value;
  }
  if (Object.keys(clean).length === 0) return null;
  return {
    nick: row.nick,
    nickLower: row.nick_lower,
    record: clean,
    absentSince: row.absent_since,
  };
}

/** With `absentSinceAfter`, only rows present or absent since then. */
export function listUserMetadataCache(
  networkId: number,
  opts: { absentSinceAfter?: string } = {},
): CachedUserMetadata[] {
  const rows =
    opts.absentSinceAfter === undefined
      ? (listStmt.all(networkId) as Row[])
      : (listRecentStmt.all(networkId, opts.absentSinceAfter) as Row[]);
  const out: CachedUserMetadata[] = [];
  for (const row of rows) {
    const decoded = decode(row);
    if (decoded) out.push(decoded);
  }
  return out;
}

/** Drops rows whose nick has no chat line left, except `presentLowers`. */
export function pruneUserMetadataCache(
  networkId: number,
  presentLowers: string[],
): Array<{ nick: string; nickLower: string }> {
  const rows = pruneStmt.all(networkId, JSON.stringify(presentLowers)) as Array<{
    nick: string;
    nick_lower: string;
  }>;
  return rows.map((row) => ({ nick: row.nick, nickLower: row.nick_lower }));
}

/** An entry with an empty record deletes the nick's row. */
export const writeUserMetadataCache = db.transaction(
  (userId: number, networkId: number, entries: CachedUserMetadata[]): void => {
    for (const entry of entries) {
      if (Object.keys(entry.record).length === 0) {
        deleteStmt.run(networkId, entry.nickLower);
        continue;
      }
      upsertStmt.run({
        networkId,
        userId,
        nick: entry.nick,
        nickLower: entry.nickLower,
        record: JSON.stringify(entry.record),
        absentSince: entry.absentSince,
      });
    }
  },
);

export function nickHasChatLines(networkId: number, nick: string): boolean {
  return hasLinesStmt.get(networkId, nick) !== undefined;
}
