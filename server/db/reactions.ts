// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { findAcrossDrain, resolveBuffer } from './bufferResolve.js';
import { idInHalves } from './idInHalves.js';
import type { MessageReaction } from '../../shared/reactions.js';

// IRCv3 reactions. An unreact leaves the row as a tombstone (removed_at,
// #1009), which every reader of standing reactions must skip.

export interface ReactionParent {
  id: number;
  bufferId: number;
  self: boolean;
}

// Scoped to the buffer the reaction was sent to, so a msgid learned elsewhere
// cannot put a reaction sent to #a on a line in #b. A msgid can repeat within
// a buffer; the newest copy wins. Deleted lines take no reactions (#1013).
const parentStmt = db.prepare(`
  SELECT id, buffer_id, self FROM messages
  WHERE network_id = ? AND msgid = ? AND +buffer_id = ? AND redacted_at IS NULL
  ORDER BY id DESC LIMIT 1
`);

export function findReactionParent(
  networkId: number,
  bufferId: number,
  msgid: string,
): ReactionParent | null {
  // Also searches the history a merge is still moving into the buffer (#1307).
  const row = findAcrossDrain(
    bufferId,
    (id) =>
      parentStmt.get(networkId, msgid, id) as
        | { id: number; buffer_id: number; self: number }
        | undefined,
  );
  if (!row) return null;
  // A line still draining sits under a buffer id clients have dropped.
  return { id: row.id, bufferId, self: row.self === 1 };
}

const insertStmt = db.prepare(`
  INSERT INTO message_reactions
    (message_id, network_id, nick, nick_folded, userhost, value, self, to_self, time)
  VALUES (@messageId, @networkId, @nick, @nickFolded, @userhost, @value, @self, @toSelf, @time)
  ON CONFLICT(message_id, nick_folded, value) DO NOTHING
`);

// The tombstone (#1009) stays for bouncer history to replay. removed_at is
// clamped to the react's time: the two can come from different clocks, and an
// unreact replayed before its react would leave the reaction standing.
const removeStmt = db.prepare(`
  UPDATE message_reactions SET removed_at = MAX(time, ?)
  WHERE message_id = ? AND nick_folded = ? AND value = ? AND removed_at IS NULL
`);

// A react over a tombstone replaces it with a fresh row, so the activity feed
// (paged by id) shows it as new. A react older than the unreact (upstream
// playback, a stale TAGMSG) is dropped.
const tombstoneStmt = db.prepare(`
  SELECT removed_at FROM message_reactions
  WHERE message_id = ? AND nick_folded = ? AND value = ? AND removed_at IS NOT NULL
`);
const clearTombstoneStmt = db.prepare(`
  DELETE FROM message_reactions
  WHERE message_id = ? AND nick_folded = ? AND value = ? AND removed_at IS NOT NULL
`);

export interface ReactionWrite {
  messageId: number;
  networkId: number;
  nick: string;
  userhost?: string | null;
  value: string;
  self: boolean;
  toSelf: boolean;
  time: string;
}

// Returns whether anything changed, so a repeat publishes nothing.
export const addReaction = db.transaction((r: ReactionWrite): boolean => {
  const nickFolded = r.nick.toLowerCase();
  const tombstone = tombstoneStmt.get(r.messageId, nickFolded, r.value) as
    | { removed_at: string }
    | undefined;
  if (tombstone) {
    if (r.time < tombstone.removed_at) return false;
    clearTombstoneStmt.run(r.messageId, nickFolded, r.value);
  }
  const info = insertStmt.run({
    messageId: r.messageId,
    networkId: r.networkId,
    nick: r.nick,
    nickFolded,
    userhost: r.userhost ?? null,
    value: r.value,
    self: r.self ? 1 : 0,
    toSelf: r.toSelf ? 1 : 0,
    time: r.time,
  });
  return info.changes > 0;
});

// For a deleted line (#1013). Tombstones, not deletes: bouncer history replays
// the unreact, and an older replayed react cannot bring the reaction back.
const removeAllStmt = db.prepare(`
  UPDATE message_reactions SET removed_at = MAX(time, ?)
  WHERE message_id = ? AND removed_at IS NULL
`);

export function removeAllReactions(messageId: number, time: string): number {
  return removeAllStmt.run(time, messageId).changes;
}

const removeSelfStmt = db.prepare(`
  UPDATE message_reactions SET removed_at = MAX(time, ?)
  WHERE message_id = ? AND self = 1 AND value = ? AND removed_at IS NULL
`);

// The user's own unreact matches `self`, not the nick: the nick may have
// changed since the react, and the echo arrives under the new one.
export function removeReaction(
  messageId: number,
  nick: string,
  value: string,
  self: boolean,
  time: string,
): boolean {
  if (self) return removeSelfStmt.run(time, messageId, value).changes > 0;
  return removeStmt.run(time, messageId, nick.toLowerCase(), value).changes > 0;
}

// Uses the buffer's current name: a renamed DM has moved, and messages.target
// still holds the name the line arrived under. Notices are excluded: one routed
// into a channel by +channel-context was sent to the user alone, and a reaction
// would expose its msgid to the whole channel.
const sendTargetStmt = db.prepare(`
  SELECT m.network_id, m.msgid, m.extra, b.target, b.kind
  FROM messages m
  JOIN networks n ON n.id = m.network_id
  JOIN buffers b ON b.id = m.buffer_id
  WHERE m.id = ? AND n.user_id = ?
    AND m.type IN ('message', 'action')
    AND m.msgid IS NOT NULL AND m.msgid != ''
    AND m.redacted_at IS NULL
`);

export interface ReactionSendTarget {
  networkId: number;
  target: string;
  msgid: string;
}

export function reactionSendTarget(userId: number, messageId: number): ReactionSendTarget | null {
  const row = sendTargetStmt.get(messageId, userId) as
    | { network_id: number; msgid: string; extra: string | null; target: string; kind: string }
    | undefined;
  if (!row) return null;
  // `server` (the :server:N console) and `dcc` (=nick) are not IRC targets.
  if (row.kind !== 'channel' && row.kind !== 'dm') return null;
  if (row.extra) {
    try {
      const extra = JSON.parse(row.extra) as { e2e?: unknown; private?: unknown };
      // A reaction is a cleartext tag, so it would leak what an encrypted line
      // was about. A +channel-context line was sent to the user alone (#1614).
      if (extra.e2e || extra.private) return null;
    } catch (_) {
      /* malformed extra carries no flags */
    }
  }
  return { networkId: row.network_id, target: row.target, msgid: row.msgid };
}

// Other people's reactions to the user's own lines.
export interface ReactionFeedItem {
  // The line reacted to, not the reaction.
  id: number;
  reactionId: number;
  networkId: number;
  networkName: string;
  // The buffer's current name.
  target: string;
  nick: string;
  userhost: string | null;
  value: string;
  time: string;
  text: string | null;
  messageTime: string;
}

export interface ReactionFeedOpts {
  before?: number;
  limit?: number;
  networkId?: number;
  nicks?: string[];
  target?: string;
  query?: string;
}

const userNetworkIdsStmt = db.prepare('SELECT id FROM networks WHERE user_id = ?');

// Null when nothing can match. Exported so messagesEqp.test.ts pins the plan
// of the statement actually issued.
// One half per network (idInHalves), each walking
// idx_message_reactions_to_self_standing and stopping at the LIMIT: a single
// statement cannot stream the ORDER BY across networks and sorts every row.
export function listReactionsToUserSql(
  userId: number,
  opts: ReactionFeedOpts = {},
): { sql: string; params: unknown[] } | null {
  // A networkId the user does not own yields no halves, so no rows.
  const own = (userNetworkIdsStmt.all(userId) as { id: number }[]).map((n) => n.id);
  const nets = opts.networkId ? own.filter((id) => id === opts.networkId) : own;
  if (nets.length === 0) return null;
  // in: resolves per network, since folds are per-network (#707). Each half
  // binds only its own network's buffer: the whole list in every half grows
  // quadratically and hits SQLite's variable limit.
  const bufferByNet = new Map<number, number>();
  if (opts.target) {
    for (const net of nets) {
      const found = resolveBuffer(userId, net, opts.target);
      if (found) bufferByNet.set(net, found.id);
    }
    if (bufferByNet.size === 0) return null;
  }
  const bufferIds = opts.target ? [...bufferByNet.values()] : undefined;
  const nicks = opts.nicks?.length ? opts.nicks.map((n) => n.toLowerCase()) : undefined;

  // Applied in every half and again in the outer query.
  const conds = ['r.to_self = 1', 'r.self = 0', 'r.removed_at IS NULL'];
  const filterParams: unknown[] = [];
  if (opts.before) {
    conds.push('r.id < ?');
    filterParams.push(opts.before);
  }
  if (nicks) {
    conds.push(`r.nick_folded IN (${nicks.map(() => '?').join(', ')})`);
    filterParams.push(...nicks);
  }
  // Both sides use SQLite's lower(), which folds ASCII only, unlike
  // toLowerCase.
  if (opts.query) {
    conds.push('(instr(lower(m.text), lower(?)) > 0 OR instr(lower(r.value), lower(?)) > 0)');
    filterParams.push(opts.query, opts.query);
  }
  const limit = opts.limit ?? 50;
  const needsLine = !!bufferIds || !!opts.query;
  const half = `SELECT id FROM (
        SELECT r.id FROM message_reactions r${needsLine ? ' JOIN messages m ON m.id = r.message_id' : ''}
        WHERE r.network_id = ? AND ${[...conds, ...(bufferIds ? ['m.buffer_id = ?'] : [])].join(' AND ')}
        ORDER BY r.id DESC LIMIT ?)`;
  const halves: string[] = [];
  const params: unknown[] = [];
  for (const net of nets) {
    if (bufferIds && !bufferByNet.has(net)) continue;
    halves.push(half);
    params.push(net, ...filterParams);
    if (bufferIds) params.push(bufferByNet.get(net)!);
    params.push(limit);
  }
  const outer = bufferIds
    ? [...conds, `m.buffer_id IN (${bufferIds.map(() => '?').join(', ')})`]
    : conds;
  params.push(...filterParams, ...(bufferIds ?? []), userId, limit);
  const sql = `SELECT r.id AS reaction_id, r.nick, r.userhost, r.value, r.time,
              m.id, m.network_id, m.text, m.time AS message_time,
              b.target, n.name AS network_name
       FROM message_reactions r
       JOIN networks n ON n.id = r.network_id
       JOIN messages m ON m.id = r.message_id
       JOIN buffers b ON b.id = m.buffer_id
       WHERE ${idInHalves('r.id', halves)}
         AND ${outer.join(' AND ')}
         AND n.user_id = ?
       ORDER BY r.id DESC
       LIMIT ?`;
  return { sql, params };
}

export function listReactionsToUser(
  userId: number,
  opts: ReactionFeedOpts = {},
): ReactionFeedItem[] {
  const built = listReactionsToUserSql(userId, opts);
  if (!built) return [];
  const rows = db.prepare(built.sql).all(...built.params) as {
    reaction_id: number;
    nick: string;
    userhost: string | null;
    value: string;
    time: string;
    id: number;
    network_id: number;
    text: string | null;
    message_time: string;
    target: string;
    network_name: string;
  }[];
  return rows.map((row) => ({
    id: row.id,
    reactionId: row.reaction_id,
    networkId: row.network_id,
    networkName: row.network_name,
    target: row.target,
    nick: row.nick,
    userhost: row.userhost,
    value: row.value,
    time: row.time,
    text: row.text,
    messageTime: row.message_time,
  }));
}

// For a client re-syncing after a resume, which ships only new rows and so
// misses reaction changes on lines the client already holds. The join enforces
// ownership.
export const MAX_REACTION_SYNC_IDS = 5000;
const SYNC_CHUNK = 500;

export function reactionsForMessages(
  userId: number,
  messageIds: number[],
): Map<number, MessageReaction[]> {
  const out = new Map<number, MessageReaction[]>();
  const ids = messageIds.slice(0, MAX_REACTION_SYNC_IDS);
  for (let i = 0; i < ids.length; i += SYNC_CHUNK) {
    const chunk = ids.slice(i, i + SYNC_CHUNK);
    const rows = db
      .prepare(
        `SELECT r.message_id, r.nick, r.value, r.self
         FROM message_reactions r
         JOIN messages m ON m.id = r.message_id
         JOIN networks n ON n.id = m.network_id
         WHERE n.user_id = ? AND r.message_id IN (${chunk.map(() => '?').join(', ')})
           AND r.removed_at IS NULL
         ORDER BY r.id`,
      )
      .all(userId, ...chunk) as { message_id: number; nick: string; value: string; self: number }[];
    for (const row of rows) {
      let list = out.get(row.message_id);
      if (!list) out.set(row.message_id, (list = []));
      list.push({ nick: row.nick, value: row.value, self: row.self === 1 });
    }
  }
  return out;
}
