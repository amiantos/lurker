// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { idInHalves } from './idInHalves.js';
import {
  findAcrossDrain,
  resolveBuffer,
  resolveBufferIdByNetwork,
  resolveOrMintForInsert,
} from './bufferResolve.js';
import { markBufferDirty, noteNoiseInsert } from './retention.js';
import { foldTargetFor, networkCasemapping } from './buffers.js';
import { foldTargetWith } from './casemapping.js';
import { isServicesNick } from '../utils/servicesNick.js';
import type { Casemapping } from './casemapping.js';
import { EARLY_PRUNE_TYPES } from '../../shared/eventFilter.js';
import { countsTowardPage } from '../../shared/eventFilter.js';
import type { PageUnit } from '../../shared/eventFilter.js';
import type { ModeChange } from '../../shared/modes.js';
import type { MessageReaction } from '../../shared/reactions.js';
import type { Redaction } from '../../shared/redaction.js';
import { removeAllReactions } from './reactions.js';
import {
  COUNTABLE_TYPES,
  COUNTABLE_TYPES_SQL,
  SERVER_COUNTABLE_TYPES,
  SERVER_COUNTABLE_TYPES_SQL,
  isServerTarget,
} from './unreadRule.js';
import { readUnreadCount } from './unreadCounts.js';
import { REPLY_EXCERPT_MAX, REPLY_LINE_TYPES_SQL } from '../../shared/replies.js';
import { relayedByOf } from '../../shared/parseRelay.js';
import type { DraftReply, DraftReplyRef, ReplyContext, ReplyParent } from '../../shared/replies.js';

// Every predicate filters on `buffer_id`; `target` is the name the network
// used at insert and is never read as a key. Entry points take (networkId,
// target) and resolve it once; a miss reads as no such buffer (empty, false, 0).

interface MessageRow {
  id: number;
  network_id: number;
  buffer_id: number;
  target: string;
  time: string;
  type: string;
  nick: string | null;
  text: string | null;
  kind: string | null;
  self: number;
  extra: string | null;
  userhost: string | null;
  alt: number;
  matched_rule_id: number | null;
  from_ignored: number;
  mirrored: number;
  msgid: string | null;
  // IRCv3 replies (#993): the msgid this line answers, and whether that line
  // is one of the owner's own.
  reply_msgid: string | null;
  reply_to_self: number;
  // The msgid at the top of this reply's thread; sent as replyTo.root (#1225).
  reply_root_msgid: string | null;
  // Redaction (#1013): set when the network deleted the line; `text` is NULL.
  redacted_at: string | null;
  redacted_by: string | null;
  redact_reason: string | null;
  // The deleted text (#1593); NULL on a line deleted before it was kept.
  redacted_text: string | null;
  // JSON from REPLY_COL; NULL when the msgid names no stored line, absent on
  // reads without the column.
  reply_parent?: string | null;
  // 0/1 from BOOKMARKED_COL; only on the SELECTs that ask for it.
  bookmarked?: number;
  // JSON array from REACTIONS_COL; NULL when there are none.
  reactions?: string | null;
}

interface MessageRowWithNetwork extends MessageRow {
  network_name: string;
}

export interface MessageEvent {
  id: number;
  networkId: number;
  // Absent only on synthetic events that are never persisted (wsHub's
  // not-connected warnings).
  bufferId?: number;
  target: string;
  time: string;
  type: string;
  nick: string | null;
  text: string | null;
  kind: string | null;
  self: boolean;
  userhost: string | null;
  alt: boolean;
  matched: boolean;
  matchedRuleId: number | null;
  fromIgnored: boolean;
  // A duplicate of a closed-buffer NOTICE shown in the server buffer (#439);
  // excluded from search and highlights.
  mirrored: boolean;
  // Fetched after the fact (#1283): history backfill or playback at attach.
  // Never a push or a toast. Only on the live frame.
  replay?: boolean;
  // IRCv3 msgid (#450). Absent, not null, when the network sent none.
  msgid?: string;
  // IRCv3 vendor and relay tags, as decoded by irc-framework.
  tags?: Record<string, string>;
  // Absent, not false, when the owner has not saved the line.
  bookmarked?: true;
  // IRCv3 reactions, oldest first. Absent when there are none.
  reactions?: MessageReaction[];
  // IRCv3 reply (#993). Absent on a non-reply and on reads without REPLY_COL.
  replyTo?: ReplyContext;
  // This line answers one of the owner's own, so it is a highlight with no rule
  // behind it. Absent when false. Counts and feeds read this stamp, not
  // replyTo.parent, which can be gone or late.
  replyToSelf?: true;
  // The line was deleted (#1013) and `text` is null. Absent otherwise.
  redaction?: Redaction;
  // The bare msgid this line replies to. Only on the bouncer's history reads
  // (loadHistoryWindow, listRecentMessages), which replay it as the +reply tag
  // (#991).
  replyMsgid?: string;
  [key: string]: unknown;
}

// A reaction in a history window. The bouncer replays it as a TAGMSG in time
// order among the lines, as soju does (#991). `parentMsgid` is the network
// msgid of the reacted line, which the TAGMSG's reply tag names.
export interface HistoryReaction {
  type: 'reaction';
  id: number;
  time: string;
  nick: string;
  userhost: string | null;
  self: boolean;
  value: string;
  parentMsgid: string;
  // Taken back at `time` (#1009): replayed as the +draft/unreact TAGMSG.
  unreact: boolean;
}

export type HistoryRow = MessageEvent | HistoryReaction;

// MessageEvent.type is any string, so the tag alone doesn't narrow the union.
export function isHistoryReaction(row: HistoryRow): row is HistoryReaction {
  return row.type === 'reaction' && typeof (row as HistoryReaction).parentMsgid === 'string';
}

export interface MessageEventWithNetwork extends MessageEvent {
  networkName: string;
}

export interface MessageInput {
  networkId: number;
  target: string;
  time: string;
  type: string;
  nick?: string | null;
  text?: string | null;
  kind?: string | null;
  self?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  extra?: Record<string, any> | null; // untyped IRC extra fields
  matchedRuleId?: number | null;
  userhost?: string | null;
  fromIgnored?: boolean;
  mirrored?: boolean;
  msgid?: string | null;
  // IRCv3 reply (#993): the msgid this line answers, and whether that line is
  // the owner's (the highlight stamp).
  replyMsgid?: string | null;
  replyToSelf?: boolean;
  replyRootMsgid?: string | null;
  // Server-buffer notability (#470), default true. False for Lurker's own
  // connection-status notices: shown, but neither unread nor a highlight.
  notable?: boolean;
}

export interface BufferSummary {
  target: string;
  lastMessageAt: string;
}

export interface MaxIdByBufferRow {
  target: string;
  maxId: number;
}

// Alt parity is read from the buffer's most recent striped row. better-sqlite3
// is synchronous and the IRC pipeline single-threaded, so no transaction is
// needed. Non-striped types get alt=0, which is never read.
const insertStmt = db.prepare(`
  INSERT INTO messages (network_id, buffer_id, target, time, type, nick, text, kind, self, extra, matched_rule_id, userhost, from_ignored, mirrored, notable, msgid, reply_msgid, reply_to_self, reply_root_msgid, alt)
  VALUES (
    @networkId, @bufferId, @target, @time, @type, @nick, @text, @kind, @self, @extra, @matchedRuleId, @userhost, @fromIgnored, @mirrored, @notable, @msgid, @replyMsgid, @replyToSelf, @replyRootMsgid,
    CASE WHEN @type IN ('message', 'action', 'notice')
         THEN 1 - COALESCE(
           (SELECT alt FROM messages
             WHERE buffer_id = @bufferId
               AND type IN ('message', 'action', 'notice')
             ORDER BY id DESC LIMIT 1),
           1)
         ELSE 0
    END
  )
`);

const altByIdStmt = db.prepare(`SELECT alt FROM messages WHERE id = ?`);

export function insertMessage(row: MessageInput): {
  id: number | bigint;
  alt: boolean;
  bufferId: number;
} {
  // Resolved before the insert: a row with buffer_id NULL is invisible to
  // every id-keyed read.
  const bufferId = resolveOrMintForInsert(row.networkId, row.target, !!row.fromIgnored);
  if (bufferId === undefined) {
    // Only reachable for a networkId that does not exist.
    throw new Error(`insertMessage: cannot resolve a buffer for network ${row.networkId}`);
  }
  const result = insertStmt.run({
    networkId: row.networkId,
    bufferId,
    target: row.target,
    time: row.time,
    type: row.type,
    nick: row.nick ?? null,
    text: row.text ?? null,
    kind: row.kind ?? null,
    self: row.self ? 1 : 0,
    extra: row.extra ? JSON.stringify(row.extra) : null,
    matchedRuleId: row.matchedRuleId ?? null,
    userhost: row.userhost ?? null,
    fromIgnored: row.fromIgnored ? 1 : 0,
    mirrored: row.mirrored ? 1 : 0,
    notable: row.notable === false ? 0 : 1,
    // `||` not `??`: an empty-string msgid would be indexed (msgid IS NOT NULL)
    // yet never surfaced, since rowToEvent reads it truthily.
    msgid: row.msgid || null,
    replyMsgid: row.replyMsgid || null,
    replyToSelf: row.replyToSelf ? 1 : 0,
    replyRootMsgid: row.replyRootMsgid || null,
  });
  const id = result.lastInsertRowid;
  markBufferDirty(bufferId);
  // A noise row with a past stored time (server-time, replay) can land below
  // the noise-clock cursor; this rewinds it so the row is still swept.
  if (EARLY_PRUNE_TYPES.has(row.type)) noteNoiseInsert(bufferId, row.time);
  const altRow = altByIdStmt.get(id) as { alt: number } | undefined;
  return { id, alt: altRow?.alt === 1, bufferId };
}

// Whether the owning user has bookmarked a row. Computed per row because a
// bookmark set grows without bound and is not sent whole at connect. The owner
// comes from the message's network, the same join addBookmark gates on.
// `alias` is the table's name or alias in the enclosing query.
const BOOKMARKED_COL = (alias: string) => `EXISTS (
    SELECT 1 FROM user_bookmarks ub
    WHERE ub.message_id = ${alias}.id
      AND ub.user_id = (SELECT n_own.user_id FROM networks n_own WHERE n_own.id = ${alias}.network_id)
  ) AS bookmarked`;

// The reactions standing on a row, as a JSON array. Only on the timeline reads
// (pages, around, resume): the bouncer's history reads and searchMessages never
// render them. NULL, not '[]', when there are none, so the field stays absent.
const REACTIONS_COL = (alias: string) => `(
    SELECT json_group_array(
      json_object('nick', r.nick, 'value', r.value, 'self', r.self) ORDER BY r.id
    )
    FROM message_reactions r
    WHERE r.message_id = ${alias}.id AND r.removed_at IS NULL
    HAVING count(*) > 0
  ) AS reactions`;

function parseReactionsCol(raw: string | null | undefined): MessageReaction[] | null {
  if (!raw) return null;
  try {
    const list = JSON.parse(raw) as { nick: string; value: string; self: number }[];
    return list.map((r) => ({ nick: r.nick, value: r.value, self: r.self === 1 }));
  } catch (_) {
    return null;
  }
}

// A row is a highlight when a rule matched it or it answers one of the owner's
// own lines. countHighlightsNewer and the filter-only searchMessages path probe
// the halves separately, one partial index each; the OR implies neither index.
export const HIGHLIGHTED_SQL = (alias: string) =>
  `(${alias}.matched_rule_id IS NOT NULL OR ${alias}.reply_to_self = 1)`;

// The line a reply answers, as JSON, found by msgid in the reply's own buffer:
// a reply can name a msgid seen elsewhere, and #a's reply must not quote #b.
// The newest copy of a repeated msgid wins. `+p.buffer_id` keeps the planner on
// idx_messages_msgid (network_id, msgid). Chat lines only, and not from someone
// ignored when it arrived: quoting them would put their words back on screen.
// RELAY_OF_EXTRA is a RELAYMSG line's `relay` out of its `extra` (#1700), NULL
// on other rows. Nested CASE, not AND: SQLite evaluates json_extract even where
// json_valid is false, and json() throws on a `relay` that is not an object.
const RELAY_OF_EXTRA = (col: string) =>
  `json(CASE WHEN json_valid(${col}) THEN
        CASE WHEN json_type(${col}, '$.relay') = 'object' THEN json_extract(${col}, '$.relay') END
      END)`;
const REPLY_PARENT_JSON = `json_object(
      'id', p.id, 'nick', p.nick, 'type', p.type,
      'text', substr(p.text, 1, ${REPLY_EXCERPT_MAX}), 'userhost', p.userhost,
      'self', p.self, 'redacted', p.redacted_at IS NOT NULL,
      'relay', ${RELAY_OF_EXTRA('p.extra')}
    )`;
const REPLY_PARENT_WHERE = `p.type IN ${REPLY_LINE_TYPES_SQL}
      AND p.from_ignored = 0`;

// The line a composer draft or input-history entry replies to, by id: a chat
// line in that buffer, not from someone ignored, with a msgid. Null when
// retention took it or it no longer qualifies; the draft then loses the reply.
// Pass qualified columns: the subquery reads messages, so a bare `buffer_id`
// would be the message's own and the buffer check would always pass.
const DRAFT_REPLY_WHERE = `${REPLY_PARENT_WHERE} AND p.msgid IS NOT NULL AND p.msgid != ''`;
export const DRAFT_REPLY_PARENT_COL = (idCol: string, bufferCol: string) => `CASE
    WHEN ${idCol} IS NULL THEN NULL ELSE (
      SELECT ${REPLY_PARENT_JSON} FROM messages p
      WHERE p.id = ${idCol} AND p.buffer_id = ${bufferCol} AND ${DRAFT_REPLY_WHERE}
    ) END`;

export function draftReplyFrom(
  parentJson: string | null | undefined,
  addressed: number | null | undefined,
): DraftReply | null {
  const parent = parseReplyParent(parentJson);
  return parent ? { messageId: parent.id, addressed: addressed === 1, parent } : null;
}

// A draft reply a client sent, resolved as a stored one would read back, for
// the input-history fan-out.
const draftReplyParentStmt = db.prepare(`
  SELECT ${REPLY_PARENT_JSON} AS parent FROM messages p
  WHERE p.id = ? AND p.buffer_id = ? AND ${DRAFT_REPLY_WHERE}
`);
export function resolveDraftReply(
  userId: number,
  networkId: number,
  target: string,
  ref: DraftReplyRef,
): DraftReply | null {
  if (replySendMsgid(userId, networkId, target, ref.messageId) === null) return null;
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return null;
  const row = draftReplyParentStmt.get(ref.messageId, bufferId) as { parent: string } | undefined;
  return draftReplyFrom(row?.parent, ref.addressed ? 1 : 0);
}

// Resolved at read time, not stored, so retention taking the parent leaves
// nothing to keep in step. Also on search and bookmarks (#998).
// Only where rows come out in index order: SQLite computes result columns
// before a sorter, so a sorting read would run this for every candidate row,
// not the LIMIT's worth. Those reads use withReplyCol.
export const REPLY_COL = (alias: string) => `CASE WHEN ${alias}.reply_msgid IS NULL THEN NULL ELSE (
    SELECT ${REPLY_PARENT_JSON}
    FROM messages p
    WHERE p.network_id = ${alias}.network_id AND p.msgid = ${alias}.reply_msgid
      AND +p.buffer_id = ${alias}.buffer_id AND ${REPLY_PARENT_WHERE}
    ORDER BY p.id DESC LIMIT 1
  ) END AS reply_parent`;

const TIMELINE_COLS = (alias: string) =>
  `${BOOKMARKED_COL(alias)}, ${REACTIONS_COL(alias)}, ${REPLY_COL(alias)}`;

// replyContextOf is undefined on reads without `reply_parent`: a null parent
// there would claim the parent was unavailable.
// withReplyCol wraps a LIMITed page read (`inner`, selecting m.*) so the parent
// lookup runs once per row returned. The outer ORDER BY restores the page's
// order, which a subquery does not promise.
export function withReplyCol(inner: string): string {
  return `SELECT page.*, ${REPLY_COL('page')} FROM (${inner}) page ORDER BY page.id DESC`;
}

export function replyContextOf(row: {
  reply_msgid?: string | null;
  reply_parent?: string | null;
  reply_root_msgid?: string | null;
}): ReplyContext | undefined {
  if (!row.reply_msgid || row.reply_parent === undefined) return undefined;
  const ctx: ReplyContext = { msgid: row.reply_msgid, parent: parseReplyParent(row.reply_parent) };
  if (row.reply_root_msgid) ctx.root = row.reply_root_msgid;
  return ctx;
}

function parseReplyParent(raw: string | null | undefined): ReplyParent | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Omit<ReplyParent, 'self' | 'redacted' | 'relay'> & {
      self: number;
      redacted?: number;
      relay?: unknown;
    };
    const parent: ReplyParent = {
      id: p.id,
      nick: p.nick ?? '',
      type: p.type,
      text: p.text ?? '',
      userhost: p.userhost ?? null,
      self: p.self === 1,
    };
    if (p.redacted === 1) parent.redacted = true;
    const relay = relayedByOf(p.relay);
    if (relay) parent.relay = relay;
    return parent;
  } catch (_) {
    return null;
  }
}

const replyParentStmt = db.prepare(`
  SELECT ${REPLY_PARENT_JSON} AS parent
  FROM messages p
  WHERE p.network_id = ? AND p.msgid = ? AND +p.buffer_id = ? AND ${REPLY_PARENT_WHERE}
  ORDER BY p.id DESC LIMIT 1
`);

// REPLY_COL's lookup for a line being inserted: the live frame needs the
// context, and the insert needs to know whether the parent is the owner's.
export function findReplyParent(
  networkId: number,
  bufferId: number,
  msgid: string,
): ReplyParent | null {
  const row = findAcrossDrain(
    bufferId,
    (id) => replyParentStmt.get(networkId, msgid, id) as { parent: string } | undefined,
  );
  return row ? parseReplyParent(row.parent) : null;
}

// The parent's own root. Unlike the quote lookup this accepts a line from
// someone ignored: skipping it would split their thread in two.
const replyRootStmt = db.prepare(`
  SELECT reply_root_msgid AS root FROM messages
  WHERE network_id = ? AND msgid = ? AND +buffer_id = ?
    AND type IN ${REPLY_LINE_TYPES_SQL}
  ORDER BY id DESC LIMIT 1
`);

// The thread root for a reply to `parentMsgid`: the parent's root when it is
// itself a reply, else the parent, including a parent not held. `bufferId`
// undefined means no buffer yet, so no parent.
export function replyRootFor(
  networkId: number,
  bufferId: number | undefined,
  parentMsgid: string,
): string {
  if (bufferId === undefined) return parentMsgid;
  const row = findAcrossDrain(
    bufferId,
    (id) => replyRootStmt.get(networkId, parentMsgid, id) as { root: string | null } | undefined,
  );
  return row?.root || parentMsgid;
}

const replySendStmt = db.prepare(`
  SELECT m.msgid FROM messages m
  JOIN networks n ON n.id = m.network_id
  WHERE m.id = ? AND n.user_id = ? AND m.network_id = ? AND m.buffer_id = ?
    AND m.type IN ${REPLY_LINE_TYPES_SQL}
    AND m.msgid IS NOT NULL AND m.msgid != ''
    AND (m.extra IS NULL OR NOT json_valid(m.extra) OR json_extract(m.extra, '$.private') IS NULL)
`);

// The msgid for a reply the user sends to `target`, naming their stored line
// `messageId`. Null unless the line is theirs to see, has a msgid and sits in that
// buffer: a reply in #b naming a line from #a would quote to #b something only
// #a saw. For the same reason, not a line sent to the user alone and shown in
// a channel (+channel-context, #1614).
export function replySendMsgid(
  userId: number,
  networkId: number,
  target: string,
  messageId: number,
): string | null {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return null;
  const row = findAcrossDrain(
    bufferId,
    (id) => replySendStmt.get(messageId, userId, networkId, id) as { msgid: string } | undefined,
  );
  return row?.msgid ?? null;
}

function rowToEvent(row: MessageRow): MessageEvent {
  const event: MessageEvent = {
    id: row.id,
    networkId: row.network_id,
    bufferId: row.buffer_id,
    target: row.target,
    time: row.time,
    type: row.type,
    nick: row.nick,
    text: row.text,
    kind: row.kind,
    self: !!row.self,
    userhost: row.userhost ?? null,
    alt: row.alt === 1,
    matched: row.matched_rule_id != null || row.reply_to_self === 1,
    matchedRuleId: row.matched_rule_id,
    fromIgnored: row.from_ignored === 1,
    mirrored: row.mirrored === 1,
  };
  if (row.msgid) event.msgid = row.msgid;
  if (row.extra) {
    try {
      Object.assign(event, JSON.parse(row.extra));
    } catch (_) {
      /* ignore malformed */
    }
  }
  // After the `extra` spread, and deleted rather than only overwritten: `extra`
  // is built from what a network sent, so a stray key there must not mark a
  // line nobody saved. Assigning only when true would leave a forged key on
  // every unbookmarked row, where nothing overwrites it.
  delete event.bookmarked;
  if (row.bookmarked) event.bookmarked = true;
  // Same for reactions: only the column may set them.
  delete event.reactions;
  const reactions = parseReactionsCol(row.reactions);
  if (reactions) event.reactions = reactions;
  // And for the reply context.
  delete event.replyTo;
  delete event.replyToSelf;
  if (row.reply_to_self === 1) event.replyToSelf = true;
  const replyTo = replyContextOf(row);
  if (replyTo) event.replyTo = replyTo;
  // And for redaction (#1013).
  delete event.redaction;
  const redaction = redactionOf(row);
  if (redaction) event.redaction = redaction;
  return event;
}

// A row's deletion (#1013) and its kept words (#1593). Undefined when not deleted.
export function redactionOf(row: {
  redacted_at: string | null;
  redacted_by: string | null;
  redact_reason: string | null;
  redacted_text: string | null;
}): Redaction | undefined {
  if (!row.redacted_at) return undefined;
  const redaction: Redaction = { by: row.redacted_by ?? '', time: row.redacted_at };
  if (row.redact_reason) redaction.reason = row.redact_reason;
  if (row.redacted_text) redaction.text = row.redacted_text;
  return redaction;
}

// Scoped to the buffer the REDACT was sent to, since a msgid is only seen by
// that target's members; a repeated msgid resolves to the newest copy. A TAGMSG is never stored as a line, so a REDACT naming a
// reaction's msgid finds nothing, as the spec says (#1013).
const redactTargetStmt = db.prepare(`
  SELECT id, buffer_id, nick, self, time, text FROM messages
  WHERE network_id = ? AND msgid = ? AND +buffer_id = ? AND type IN ${REPLY_LINE_TYPES_SQL}
  ORDER BY id DESC LIMIT 1
`);
// SQLite reads every right-hand side from the row as it was, so
// `redacted_text = text` sees the text this statement is NULLing (#1593).
const redactStmt = db.prepare(`
  UPDATE messages SET redacted_text = text, text = NULL,
    redacted_at = @time, redacted_by = @by, redact_reason = @reason
  WHERE id = @id AND redacted_at IS NULL
`);
// A notice to a closed DM also has a mirror row in the server buffer with no
// msgid, matched by nick, time and text.
const mirrorRowsStmt = db.prepare(`
  SELECT id, buffer_id FROM messages
  WHERE network_id = ? AND mirrored = 1 AND redacted_at IS NULL
    AND nick IS ? AND time = ? AND text IS ?
`);

export interface RedactInput {
  networkId: number;
  bufferId: number;
  msgid: string;
  by: string;
  reason?: string | null;
  time: string;
}

export interface RedactedLine {
  id: number;
  bufferId: number;
  nick: string | null;
  self: boolean;
  // Null when the line had no text.
  text: string | null;
  // Server-buffer mirrors blanked with it; each needs its own frame, in its buffer.
  mirrors: Array<{ id: number; bufferId: number }>;
}

// One transaction, so no read sees a deleted line still carrying its reactions.
// Null when the msgid names no line in that buffer, or one already deleted: a
// repeated REDACT publishes nothing.
export const redactMessage = db.transaction((r: RedactInput): RedactedLine | null => {
  // Also searches the history a merge has yet to move in (#1307).
  const row = findAcrossDrain(
    r.bufferId,
    (id) =>
      redactTargetStmt.get(r.networkId, r.msgid, id) as
        | {
            id: number;
            buffer_id: number;
            nick: string | null;
            self: number;
            time: string;
            text: string | null;
          }
        | undefined,
  );
  if (!row) return null;
  const stamp = { time: r.time, by: r.by, reason: r.reason ?? null };
  const info = redactStmt.run({ id: row.id, ...stamp });
  if (info.changes === 0) return null;
  removeAllReactions(row.id, r.time);
  const mirrors: Array<{ id: number; bufferId: number }> = [];
  if (row.text !== null) {
    const rows = mirrorRowsStmt.all(r.networkId, row.nick, row.time, row.text) as Array<{
      id: number;
      buffer_id: number;
    }>;
    for (const m of rows) {
      if (redactStmt.run({ id: m.id, ...stamp }).changes > 0) {
        mirrors.push({ id: m.id, bufferId: m.buffer_id });
      }
    }
  }
  // The buffer asked about, not the row's: a line still draining sits under
  // an id clients have dropped.
  return {
    id: row.id,
    bufferId: r.bufferId,
    nick: row.nick,
    self: row.self === 1,
    text: row.text,
    mirrors,
  };
});

// For a client re-syncing after a resume: a `message-redacted` frame only
// reaches connected sockets, and a resume ships only new rows. The join on
// networks limits it to lines on the user's networks. Chunked under SQLite's
// variable limit.
const REDACTION_SYNC_CHUNK = 500;
export function redactionsForMessages(
  userId: number,
  messageIds: number[],
): Map<number, Redaction> {
  const out = new Map<number, Redaction>();
  for (let i = 0; i < messageIds.length; i += REDACTION_SYNC_CHUNK) {
    const chunk = messageIds.slice(i, i + REDACTION_SYNC_CHUNK);
    const rows = db
      .prepare(
        `SELECT m.id, m.redacted_at, m.redacted_by, m.redact_reason, m.redacted_text
         FROM messages m
         JOIN networks n ON n.id = m.network_id
         WHERE n.user_id = ? AND m.redacted_at IS NOT NULL
           AND m.id IN (${chunk.map(() => '?').join(', ')})`,
      )
      .all(userId, ...chunk) as Array<{
      id: number;
      redacted_at: string;
      redacted_by: string | null;
      redact_reason: string | null;
      redacted_text: string | null;
    }>;
    for (const row of rows) {
      const redaction = redactionOf(row);
      if (redaction) out.set(row.id, redaction);
    }
  }
  return out;
}

// Null when the line isn't the user's, has no msgid, sits in a buffer that
// isn't an IRC target, or is already deleted. Whether the network allows the
// REDACT is its answer (a FAIL): the spec says to let the user try.
const redactSendStmt = db.prepare(`
  SELECT m.network_id, m.msgid, m.extra, b.target, b.kind
  FROM messages m
  JOIN networks n ON n.id = m.network_id
  JOIN buffers b ON b.id = m.buffer_id
  WHERE m.id = ? AND n.user_id = ?
    AND m.type IN ${REPLY_LINE_TYPES_SQL}
    AND m.msgid IS NOT NULL AND m.msgid != ''
    AND m.redacted_at IS NULL
`);

export interface RedactSendTarget {
  networkId: number;
  target: string;
  msgid: string;
}

export function redactSendTarget(userId: number, messageId: number): RedactSendTarget | null {
  const row = redactSendStmt.get(messageId, userId) as
    | { network_id: number; msgid: string; extra: string | null; target: string; kind: string }
    | undefined;
  if (!row) return null;
  // A notice of the user's kept in the server buffer (chat.notice_buffer,
  // #1174) was sent to the nick it names.
  const sentTo = sentToOf(row.extra);
  if (sentTo) return { networkId: row.network_id, target: sentTo.target, msgid: row.msgid };
  // `server` (the :server:N console) and `dcc` (=nick) are not IRC targets.
  if (row.kind !== 'channel' && row.kind !== 'dm') return null;
  // A line sent to the user alone and shown in a channel (+channel-context,
  // #1614) has a msgid the channel never saw.
  try {
    if (row.extra && (JSON.parse(row.extra) as { private?: unknown }).private) return null;
  } catch (_) {
    /* malformed extra carries no flag */
  }
  return { networkId: row.network_id, target: row.target, msgid: row.msgid };
}

// `before` pages backward (id < before), `afterId` forward (the WS resume gap).
// Always oldest-first.
export function listMessages(
  networkId: number,
  target: string,
  opts: { before?: number; afterId?: number; limit?: number } = {},
): MessageEvent[] {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return [];
  return listMessagesById(bufferId, opts);
}

function listMessagesById(
  bufferId: number,
  { before, afterId, limit = 50 }: { before?: number; afterId?: number; limit?: number } = {},
): MessageEvent[] {
  if (afterId) {
    const rows = db
      .prepare(
        `SELECT *, ${TIMELINE_COLS('messages')} FROM messages WHERE buffer_id = ? AND id > ?
       ORDER BY id ASC LIMIT ?`,
      )
      .all(bufferId, afterId, limit) as MessageRow[];
    return rows.map(rowToEvent);
  }
  const sql = before
    ? `SELECT *, ${TIMELINE_COLS('messages')} FROM messages WHERE buffer_id = ? AND id < ? ORDER BY id DESC LIMIT ?`
    : `SELECT *, ${TIMELINE_COLS('messages')} FROM messages WHERE buffer_id = ? ORDER BY id DESC LIMIT ?`;
  const params = before ? [bufferId, before, limit] : [bufferId, limit];
  const rows = db.prepare(sql).all(...params) as MessageRow[];
  return rows.map(rowToEvent).toReversed();
}

// Pages sized in rows the client draws: clients consolidate a run of
// join/part/quit/nick/chghost into one line, so a row-counted page can render
// as a few lines. `countsTowardPage` defines what counts per unit (#666).

// Bounds the scan and the payload: a netsplit can put tens of thousands of
// joins between two sentences. Past this many rows the page ships fewer
// counting rows than asked and `hasMoreOlder` stays true.
export const RENDERABLE_MAX_SCAN = 2000;

/** Null for non-mode rows. Malformed JSON reads as no changes, so the row counts. */
function parseScannedModes(extra: string | null): ModeChange[] | null {
  if (!extra) return null;
  try {
    const parsed = JSON.parse(extra) as { modes?: ModeChange[] };
    return Array.isArray(parsed?.modes) ? parsed.modes : null;
  } catch (_) {
    return null;
  }
}

interface PageOptions {
  before?: number;
  afterId?: number;
  limit?: number;
  maxScan?: number;
}

/**
 * Up to `limit` rows that count under `unit`, plus every non-counting row
 * between them (consolidation needs the whole run). Oldest-first, with
 * `listMessages`' cursor semantics. The result is a contiguous id range, which
 * the `before` cursor, `hasMoreOlder` and prepend-and-dedupe rely on.
 */
export function listMessagesCounted(
  networkId: number,
  target: string,
  unit: PageUnit,
  opts: PageOptions = {},
): MessageEvent[] {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return [];
  return listMessagesCountedById(bufferId, unit, opts);
}

function listMessagesCountedById(
  bufferId: number,
  unit: PageUnit,
  { before, afterId, limit = 100, maxScan = RENDERABLE_MAX_SCAN }: PageOptions = {},
): MessageEvent[] {
  // 'event' counts every stored row, as the plain pager does.
  if (unit === 'event') return listMessagesById(bufferId, { before, afterId, limit });

  const forward = afterId != null && afterId > 0;

  // `extra` is read only for mode rows, the one type whose countability depends
  // on its contents (member-status churn and the user limit fold, a ban doesn't).
  const cols = `id, type, CASE WHEN type = 'mode' THEN extra END AS extra`;
  const scanSql = forward
    ? `SELECT ${cols} FROM messages WHERE buffer_id = ? AND id > ? ORDER BY id ASC LIMIT ?`
    : before
      ? `SELECT ${cols} FROM messages WHERE buffer_id = ? AND id < ? ORDER BY id DESC LIMIT ?`
      : `SELECT ${cols} FROM messages WHERE buffer_id = ? ORDER BY id DESC LIMIT ?`;
  const cursor = forward ? afterId : before;
  const scanParams: Array<number | string> = cursor
    ? [bufferId, cursor, maxScan]
    : [bufferId, maxScan];
  const scanned = db.prepare(scanSql).all(...scanParams) as Array<{
    id: number;
    type: string;
    extra: string | null;
  }>;
  if (scanned.length === 0) return [];

  // Stopping on the `limit`-th counting row leaves adjacent noise for the next
  // page, where it consolidates with the rest of its run.
  let boundary = scanned[scanned.length - 1].id;
  let counted = 0;
  for (const row of scanned) {
    if (!countsTowardPage({ type: row.type, modes: parseScannedModes(row.extra) }, unit)) continue;
    counted += 1;
    if (counted === limit) {
      boundary = row.id;
      break;
    }
  }

  const conds = ['buffer_id = ?'];
  const params: Array<number | string> = [bufferId];
  if (forward) {
    conds.push('id > ?', 'id <= ?');
    params.push(afterId as number, boundary);
  } else {
    conds.push('id >= ?');
    params.push(boundary);
    if (before) {
      conds.push('id < ?');
      params.push(before);
    }
  }
  const rows = db
    .prepare(
      `SELECT *, ${TIMELINE_COLS('messages')} FROM messages WHERE ${conds.join(' AND ')} ORDER BY id ASC`,
    )
    .all(...params) as MessageRow[];
  return rows.map(rowToEvent);
}

// `halfLimit` older rows, the anchor, `halfLimit` newer; oldest-first. The
// anchor lookup is scoped to the buffer, so a bare message id can't read
// another buffer's rows.
export function listMessagesAround(
  networkId: number,
  target: string,
  anchorId: number,
  halfLimit = 100,
  // Sizes each side in the caller's unit: a client entering a buffer with a
  // pending jump hydrates from this slice alone.
  countBy: PageUnit = 'event',
  // The anchor is a place (a read marker): when its row is gone, the window is
  // the rows either side of where it was.
  nearest = false,
):
  | { events: MessageEvent[]; hasMoreOlder: boolean; hasMoreNewer: boolean }
  | { events: []; hasMoreOlder: false; hasMoreNewer: false; anchorMissing: true } {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  const anchorRow =
    bufferId === undefined
      ? undefined
      : (db
          .prepare(
            `SELECT *, ${TIMELINE_COLS('messages')} FROM messages WHERE id = ? AND buffer_id = ?`,
          )
          .get(anchorId, bufferId) as MessageRow | undefined);
  if (bufferId === undefined || (!anchorRow && !nearest)) {
    return { events: [], hasMoreOlder: false, hasMoreNewer: false, anchorMissing: true };
  }
  const older = listMessagesCountedById(bufferId, countBy, {
    before: anchorId,
    limit: halfLimit,
  });
  const newer = listMessagesCountedById(bufferId, countBy, {
    afterId: anchorId,
    limit: halfLimit,
  });
  const events = [...older, ...(anchorRow ? [rowToEvent(anchorRow)] : []), ...newer];
  if (!events.length) {
    return { events: [], hasMoreOlder: false, hasMoreNewer: false, anchorMissing: true };
  }
  const oldestId = events[0].id as number;
  const newestId = events[events.length - 1].id as number;
  return {
    events,
    hasMoreOlder: hasOlderThanById(bufferId, oldestId),
    hasMoreNewer: hasNewerThanById(bufferId, newestId),
  };
}

function hasOlderThanById(bufferId: number, id: number): boolean {
  return !!db
    .prepare(`SELECT 1 FROM messages WHERE buffer_id = ? AND id < ? LIMIT 1`)
    .get(bufferId, id);
}

function hasNewerThanById(bufferId: number, id: number): boolean {
  return !!db
    .prepare(`SELECT 1 FROM messages WHERE buffer_id = ? AND id > ? LIMIT 1`)
    .get(bufferId, id);
}

export function hasOlderRow(networkId: number, target: string, id: number): boolean {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  return bufferId === undefined ? false : hasOlderThanById(bufferId, id);
}
export function hasNewerRow(networkId: number, target: string, id: number): boolean {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  return bufferId === undefined ? false : hasNewerThanById(bufferId, id);
}

// Whether more than `count` rows are newer than `afterId`, without reading them.
// OFFSET, not id arithmetic: message ids are one sequence shared by every
// buffer. Selecting only `id` keeps the probe index-only.
export function hasMoreThan(
  networkId: number,
  target: string,
  afterId: number,
  count: number,
): boolean {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return false;
  return !!db
    .prepare(
      `SELECT 1 FROM (
         SELECT id FROM messages
         WHERE buffer_id = ? AND id > ?
         ORDER BY id ASC LIMIT 1 OFFSET ?
       )`,
    )
    .get(bufferId, afterId, count);
}

// Only rows playbackLines emits count toward a chathistory limit: a window of
// a netsplit's QUITs returned as an empty batch would read as the start of
// history and stop the client paging.
const chathistoryMsgFilter = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `${p}type IN ('message', 'action', 'notice') AND ${p}mirrored = 0 AND ${p}text IS NOT NULL AND ${p}text != ''`;
};

// Event rows a draft/event-playback client also gets, as soju replays them.
// No chghost or invite: soju keeps neither, and the spec's list names neither.
export const HISTORY_EVENT_TYPES = ['join', 'part', 'quit', 'nick', 'kick', 'mode', 'topic'];

// `me` is the user's current nick on the network.
export interface HistoryEvents {
  me: string | null;
}

// foldTargetWith as an SQL function, so a stored nick folds as the network
// folds nicks (#707). SQLite's own lower() is ASCII-only.
const FOLD_NICK_FN = 'lurker_fold_nick';
db.function(FOLD_NICK_FN, { deterministic: true }, (mapping: unknown, nick: unknown) =>
  typeof nick === 'string'
    ? foldTargetWith(typeof mapping === 'string' ? (mapping as Casemapping) : null, nick)
    : null,
);

// isServicesNick as an SQL function, for targets: the user's lines to services
// carry credentials and are never replayed.
const SERVICES_NICK_FN = 'lurker_is_services_nick';
db.function(SERVICES_NICK_FN, { deterministic: true }, (nick: unknown) =>
  typeof nick === 'string' && isServicesNick(nick) ? 1 : 0,
);

// Event rows count toward the limit, as soju's do. Filtered here rather than at
// playback: a batch shorter than its limit reads as the start of history to
// halloy and gamja.
//
// A JOIN, PART, QUIT or NICK from the current nick, or a KICK of it (under the
// network's CASEMAPPING), stays out; its MODE and TOPIC rows do not. goguma applies replayed lines to its live state, so an old PART marks the
// channel as left and an old NICK renames the user; HexDroid rejoins on an old JOIN.
function historyFilter(
  alias: string,
  events: HistoryEvents | null | undefined,
  mapping: Casemapping | null,
): { sql: string; params: Array<string | null> } {
  const messages = chathistoryMsgFilter(alias);
  if (!events) return { sql: messages, params: [] };
  const p = alias ? `${alias}.` : '';
  const types = HISTORY_EVENT_TYPES.map((t) => `'${t}'`).join(', ');
  let eventSql = `${p}type IN (${types})`;
  const params: Array<string | null> = [];
  if (events.me) {
    // COALESCE, or a row with no nick would compare NULL and drop out too.
    const nick = `${FOLD_NICK_FN}(?, COALESCE(${p}nick, ''))`;
    const kicked = `${FOLD_NICK_FN}(?, COALESCE(CASE WHEN json_valid(${p}extra) THEN json_extract(${p}extra, '$.kicked') END, ''))`;
    eventSql += ` AND NOT (${p}type IN ('join', 'part', 'quit', 'nick') AND ${nick} = ?)`;
    eventSql += ` AND NOT (${p}type = 'kick' AND ${kicked} = ?)`;
    const me = foldTargetWith(mapping, events.me);
    params.push(mapping, me, mapping, me);
  }
  return { sql: `((${messages}) OR (${eventSql}))`, params };
}

// `lower`/`upper` are exclusive ISO time bounds (null = unbounded). `newestFirst`
// takes the limit from the recent end of the window (BEFORE/LATEST) rather than
// the old end (AFTER); the result is always oldest-first.
//
// Ordered by time (id breaks ties), not id: clients page by @time, and a ZNC
// upstream replaying its buffer with old server-time tags gives old rows fresh
// ids. The sort rides idx_messages_buf_time (#1075).
//
// `reactions` (#991): reactions in the window are rows at their own time and
// count toward the limit, as soju's stored reaction TAGMSGs do. halloy pages
// from a batch's first event, a reaction included.
export interface HistoryWindowOptions {
  newestFirst?: boolean;
  events?: HistoryEvents | null;
  reactions?: boolean;
  withoutSelf?: boolean;
}

// Exported so messagesEqp.test.ts pins the plan of the statement that runs.
export function loadHistoryWindowSql(
  bufferId: number,
  mapping: Casemapping | null,
  lower: string | null,
  upper: string | null,
  limit: number,
  { newestFirst = false, events: forEvents, withoutSelf = false }: HistoryWindowOptions = {},
): { sql: string; params: (string | number | null)[]; dir: 'ASC' | 'DESC' } {
  const filter = historyFilter('', forEvents, mapping);
  const conds = ['buffer_id = ?', filter.sql];
  const params: (string | number | null)[] = [bufferId, ...filter.params];
  // Filtered in SQL so own lines don't use up the limit: halloy and gamja read a
  // short batch as the start of history.
  if (withoutSelf) conds.push('self = 0');
  if (lower !== null) {
    conds.push('time > ?');
    params.push(lower);
  }
  if (upper !== null) {
    conds.push('time < ?');
    params.push(upper);
  }
  params.push(limit);
  const dir = newestFirst ? 'DESC' : 'ASC';
  return {
    sql: `SELECT *, ${BOOKMARKED_COL('messages')} FROM messages WHERE ${conds.join(' AND ')}
       ORDER BY time ${dir}, id ${dir} LIMIT ?`,
    params,
    dir,
  };
}

export function loadHistoryWindow(
  networkId: number,
  target: string,
  lower: string | null,
  upper: string | null,
  limit: number,
  opts: HistoryWindowOptions = {},
): HistoryRow[] {
  const { newestFirst = false, events: forEvents, reactions = false, withoutSelf = false } = opts;
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return [];
  const built = loadHistoryWindowSql(
    bufferId,
    forEvents?.me ? networkCasemapping(networkId) : null,
    lower,
    upper,
    limit,
    opts,
  );
  const dir = built.dir;
  const rows = db.prepare(built.sql).all(...built.params) as MessageRow[];
  let window: HistoryRow[] = rows.map(historyRowToEvent);
  if (reactions) {
    // `limit` of each is enough: the first `limit` of the merge are the first
    // `limit` of both together.
    const reacted = loadReactionWindow(networkId, bufferId, lower, upper, limit, dir, withoutSelf);
    window = mergeHistory(window, reacted, newestFirst).slice(0, limit);
  }
  return newestFirst ? window.toReversed() : window;
}

function historyRowToEvent(row: MessageRow): MessageEvent {
  const event = rowToEvent(row);
  // Only the column may set it: rowToEvent spreads `extra`, where a stray key
  // would forge a reply tag.
  delete event.replyMsgid;
  if (row.reply_msgid) event.replyMsgid = row.reply_msgid;
  return event;
}

// Replayable means on a line history replays with its msgid: one that has a
// msgid, of a kind the window holds, and not a decrypted E2E line, which
// replays without one. Shared with
// TARGETS, so it never lists activity a window won't hold.
function replayableReactionSql(withoutSelf: boolean): string {
  const conds = [
    'm.msgid IS NOT NULL',
    chathistoryMsgFilter('m'),
    // CASE, not AND: SQLite evaluates json_extract even when json_valid is
    // false, and a malformed `extra` would throw.
    "NOT COALESCE(CASE WHEN json_valid(m.extra) THEN json_extract(m.extra, '$.e2e') END, 0)",
  ];
  if (withoutSelf) conds.push('r.self = 0', 'm.self = 0');
  return conds.join(' AND ');
}

function loadReactionWindow(
  networkId: number,
  bufferId: number,
  lower: string | null,
  upper: string | null,
  limit: number,
  dir: 'ASC' | 'DESC',
  withoutSelf: boolean,
): HistoryReaction[] {
  // A tombstone was made at `time` and taken back at `removed_at` (#1009), so it
  // yields both events.
  const reacts = reactionEvents(networkId, bufferId, lower, upper, limit, dir, withoutSelf, false);
  const unreacts = reactionEvents(networkId, bufferId, lower, upper, limit, dir, withoutSelf, true);
  // A react sorts before an unreact at the same instant: one row's react and
  // unreact can share a millisecond.
  const rank = (e: HistoryReaction) => (e.unreact ? 1 : 0);
  const cmp = (a: HistoryReaction, b: HistoryReaction) => {
    const c = a.time < b.time ? -1 : a.time > b.time ? 1 : rank(a) - rank(b) || a.id - b.id;
    return dir === 'DESC' ? -c : c;
  };
  return [...reacts, ...unreacts].toSorted(cmp).slice(0, limit);
}

// Reacts run down idx_message_reactions_net_time, unreacts (tombstones, at
// `removed_at`) down idx_message_reactions_net_removed.
function reactionEvents(
  networkId: number,
  bufferId: number,
  lower: string | null,
  upper: string | null,
  limit: number,
  dir: 'ASC' | 'DESC',
  withoutSelf: boolean,
  unreacts: boolean,
): HistoryReaction[] {
  const at = unreacts ? 'r.removed_at' : 'r.time';
  const conds = ['r.network_id = ?', 'm.buffer_id = ?', replayableReactionSql(withoutSelf)];
  if (unreacts) conds.push('r.removed_at IS NOT NULL');
  const params: (string | number)[] = [networkId, bufferId];
  if (lower !== null) {
    conds.push(`${at} > ?`);
    params.push(lower);
  }
  if (upper !== null) {
    conds.push(`${at} < ?`);
    params.push(upper);
  }
  params.push(limit);
  const rows = db
    .prepare(
      `SELECT r.id, r.nick, r.userhost, r.self, r.value, ${at} AS at, m.msgid AS parent_msgid
         FROM message_reactions r JOIN messages m ON m.id = r.message_id
        WHERE ${conds.join(' AND ')}
        ORDER BY ${at} ${dir}, r.id ${dir} LIMIT ?`,
    )
    .all(...params) as Array<{
    id: number;
    nick: string;
    userhost: string | null;
    self: number;
    value: string;
    at: string;
    parent_msgid: string;
  }>;
  return rows.map((r) => ({
    type: 'reaction',
    id: r.id,
    time: r.at,
    nick: r.nick,
    userhost: r.userhost,
    self: r.self === 1,
    value: r.value,
    parentMsgid: r.parent_msgid,
    unreact: unreacts,
  }));
}

// Oldest first, a line sorts before a reaction at the same instant; newest
// first is the exact reverse, so a page read either way agrees about order.
function mergeHistory(
  lines: HistoryRow[],
  reacted: HistoryReaction[],
  newestFirst: boolean,
): HistoryRow[] {
  // <= 0: the line goes first.
  const cmp = (line: HistoryRow, reaction: HistoryReaction) => {
    const c = line.time < reaction.time ? -1 : line.time > reaction.time ? 1 : -1;
    return newestFirst ? -c : c;
  };
  const out: HistoryRow[] = [];
  let i = 0;
  let j = 0;
  while (i < lines.length || j < reacted.length) {
    if (j >= reacted.length || (i < lines.length && cmp(lines[i], reacted[j]) <= 0)) {
      out.push(lines[i++]);
    } else {
      out.push(reacted[j++]);
    }
  }
  return out;
}

// Counts only the rows a chathistory window counts, so joins and parts don't use
// up the limit. In id order down idx_messages_buf_unread: a time-ordered window
// would read and sort the whole buffer on every attach.
export function listRecentMessages(
  networkId: number,
  target: string,
  limit: number,
): MessageEvent[] {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return [];
  const rows = db
    .prepare(
      `SELECT *, ${BOOKMARKED_COL('messages')} FROM messages
        WHERE buffer_id = ? AND ${chathistoryMsgFilter()}
        ORDER BY id DESC LIMIT ?`,
    )
    .all(bufferId, limit) as MessageRow[];
  return rows.map(historyRowToEvent).toReversed();
}

// For CHATHISTORY TARGETS. Bounds are exclusive and may arrive in either order.
// Applies the window's filter: a buffer whose only in-window rows are JOINs is
// active only to a draft/event-playback client (soju).
export function listActiveTargetsInWindow(
  networkId: number,
  isoA: string,
  isoB: string,
  limit: number,
  {
    events,
    reactions = false,
    withoutSelfInDms = false,
  }: { events?: HistoryEvents | null; reactions?: boolean; withoutSelfInDms?: boolean } = {},
): BufferSummary[] {
  const [lo, hi] = isoA <= isoB ? [isoA, isoB] : [isoB, isoA];
  const filter = historyFilter('m', events, events?.me ? networkCasemapping(networkId) : null);
  // Grouped by buffer_id so the summary carries the registry's canonical casing.
  // Excluded by shape as well as kind: #528 minted `=nick` rows as kind 'dm'.
  // A `=nick` (DCC) target must never reach the wire: an attached client would
  // open a query on it and PRIVMSG it.
  // A row a merge is still draining (#1307) would list its survivor twice.
  const buffersOnly = `b.kind NOT IN ('server', 'system', 'dcc')
          AND substr(b.target, 1, 1) <> '='
          AND b.merged_into IS NULL`;
  // TARGETS must not list a buffer or a time its window won't deliver: own lines
  // in a DM to a client without self-messages, or in a services buffer
  // (replaysSelfLine). `?` is withoutSelfInDms.
  const selfHidden = (isSelf: string) =>
    `(b.kind = 'dm' AND (${isSelf}) AND (? OR ${SERVICES_NICK_FN}(b.target)))`;
  const hideSelf = withoutSelfInDms ? 1 : 0;
  if (!reactions) {
    return db
      .prepare(
        `SELECT b.target AS target, MAX(m.time) AS lastMessageAt
           FROM messages m
           JOIN buffers b ON b.id = m.buffer_id
          WHERE b.network_id = ?
            AND ${buffersOnly}
            AND NOT ${selfHidden('m.self = 1')}
            AND ${filter.sql}
            AND m.time > ? AND m.time < ?
          GROUP BY b.id
          ORDER BY lastMessageAt DESC
          LIMIT ?`,
      )
      .all(networkId, hideSelf, ...filter.params, lo, hi, limit) as BufferSummary[];
  }
  // A reaction in the window counts as activity (#991), as in soju: goguma asks
  // TARGETS what changed and would never fetch a buffer whose only news is one.
  // One arm per event: a react at `time`, an unreact at `removed_at` (#1009,
  // NULL on a standing reaction).
  const reactionArm = (at: string) => `         SELECT b.id, b.target, ${at}
           FROM message_reactions r
           JOIN messages m ON m.id = r.message_id
           JOIN buffers b ON b.id = m.buffer_id
          WHERE r.network_id = ?
            -- The line's buffer must be the reaction's network's, as the window
            -- finds it (its buffer resolves from the network asked about).
            -- Always so live; only an edited archive could pair them otherwise.
            AND b.network_id = r.network_id
            AND ${buffersOnly}
            AND ${replayableReactionSql(false)}
            AND NOT ${selfHidden('r.self = 1 OR m.self = 1')}
            AND ${at} > ? AND ${at} < ?`;
  return db
    .prepare(
      `SELECT target, MAX(t) AS lastMessageAt FROM (
         SELECT b.id AS bid, b.target AS target, m.time AS t
           FROM messages m
           JOIN buffers b ON b.id = m.buffer_id
          WHERE b.network_id = ?
            AND ${buffersOnly}
            AND NOT ${selfHidden('m.self = 1')}
            AND ${filter.sql}
            AND m.time > ? AND m.time < ?
         UNION ALL
${reactionArm('r.time')}
         UNION ALL
${reactionArm('r.removed_at')}
       )
       GROUP BY bid
       ORDER BY lastMessageAt DESC
       LIMIT ?`,
    )
    .all(
      networkId,
      hideSelf,
      ...filter.params,
      lo,
      hi,
      networkId,
      hideSelf,
      lo,
      hi,
      networkId,
      hideSelf,
      lo,
      hi,
      limit,
    ) as BufferSummary[];
}

export function listRecentForBuffers(
  networkId: number,
  targets: string[],
  perBuffer = 50,
): Record<string, MessageEvent[]> {
  const out: Record<string, MessageEvent[]> = {};
  for (const t of targets) {
    out[t] = listMessages(networkId, t, { limit: perBuffer });
  }
  return out;
}

// An existence probe per registry row: O(buffers) seeks on idx_messages_buf_unread.
const listBufferTargetsStmt = db.prepare(`
  SELECT target FROM buffers b
  WHERE b.network_id = ? AND b.merged_into IS NULL
    AND EXISTS (SELECT 1 FROM messages m WHERE m.buffer_id = b.id)
  ORDER BY target
`);
export function listBufferTargets(networkId: number): string[] {
  return (listBufferTargetsStmt.all(networkId) as Array<{ target: string }>).map((r) => r.target);
}

// For the MCP list_buffers verb and the bouncer's DM playback. Sentinel and
// `=nick` (DCC) buffers are excluded: neither an agent nor an attached IRC
// client may be handed one.
export function listBuffersForNetwork(networkId: number): BufferSummary[] {
  return db
    .prepare(
      `SELECT b.target AS target, MAX(m.time) AS lastMessageAt
         FROM buffers b
         JOIN messages m ON m.buffer_id = b.id
        WHERE b.network_id = ? AND b.merged_into IS NULL
          AND b.kind NOT IN ('server', 'system', 'dcc')
          AND substr(b.target, 1, 1) <> '='
        GROUP BY b.id
        ORDER BY lastMessageAt DESC`,
    )
    .all(networkId) as BufferSummary[];
}

// The correlated MAX is the first entry of each buffer's `id DESC` index run:
// O(buffers) seeks, where a GROUP BY scans the network's whole partition.
export function maxIdByBuffer(networkId: number): MaxIdByBufferRow[] {
  return db
    .prepare(
      `SELECT target, maxId FROM (
         SELECT b.target AS target,
                (SELECT MAX(m.id) FROM messages m WHERE m.buffer_id = b.id) AS maxId
         FROM buffers b
         WHERE b.network_id = ? AND b.merged_into IS NULL
       ) WHERE maxId IS NOT NULL`,
    )
    .all(networkId) as MaxIdByBufferRow[];
}

// 0 when empty. Ids are one global monotonic sequence, so this is a safe
// "caught up" cursor for a fresh connect that ships no rows. Not user-scoped:
// it is only a threshold, never row data.
export function maxMessageId(): number {
  const row = db.prepare('SELECT MAX(id) AS maxId FROM messages').get() as
    | { maxId: number | null }
    | undefined;
  return row?.maxId || 0;
}

export function maxIdForBuffer(networkId: number, target: string): number {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return 0;
  const row = db
    .prepare('SELECT MAX(id) AS maxId FROM messages WHERE buffer_id = ?')
    .get(bufferId) as { maxId: number | null } | undefined;
  return row?.maxId || 0;
}

// MARKREAD carries a time where the pointer is an id, and the pointer's own row
// may have been pruned, so the newest row at or below it stands in. Null when
// there is none.
export function readMarkerTime(
  networkId: number,
  target: string,
  lastReadId: number,
): string | null {
  if (!(lastReadId > 0)) return null;
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return null;
  const row = db
    .prepare('SELECT time FROM messages WHERE buffer_id = ? AND id <= ? ORDER BY id DESC LIMIT 1')
    .get(bufferId, lastReadId) as { time: string } | undefined;
  return row?.time ?? null;
}

// How far a buffer's times may run out of order: ids follow arrival, but times
// come from the network's servers and Lurker's clock. newestIdAtOrBefore is
// exact while no row's time is more than this far behind an earlier row's.
const READ_MARKER_SKEW_MS = 60_000;

// The newest row above `afterId` whose time is at or before `iso`, or 0.
// messages.time has no index, so the ids are bisected for the last row at or
// before `iso` plus the skew, then walked down to the first at or before `iso`.
export function newestIdAtOrBefore(
  networkId: number,
  target: string,
  afterId: number,
  iso: string,
): number {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return 0;
  const tail = db
    .prepare('SELECT MAX(id) AS maxId FROM messages WHERE buffer_id = ?')
    .get(bufferId) as { maxId: number | null } | undefined;
  const newestIn = db.prepare(
    'SELECT id, time FROM messages WHERE buffer_id = ? AND id > ? AND id <= ? ORDER BY id DESC LIMIT 1',
  );
  // Past year 9999 an ISO string gains a `+` and sorts before every stored time.
  const boundMs = Math.min(
    Date.parse(iso) + READ_MARKER_SKEW_MS,
    Date.UTC(9999, 11, 31, 23, 59, 59, 999),
  );
  const bound = new Date(boundMs).toISOString();
  const floor = Math.max(0, afterId);
  // Nothing above `hi` is at or before `iso`.
  let lo = floor;
  let hi = tail?.maxId ?? 0;
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    const row = newestIn.get(bufferId, lo, mid) as { id: number; time: string } | undefined;
    if (row && row.time > bound) hi = row.id - 1;
    else lo = mid;
  }
  const row = db
    .prepare(
      'SELECT id FROM messages WHERE buffer_id = ? AND id > ? AND id <= ? AND time <= ? ORDER BY id DESC LIMIT 1',
    )
    .get(bufferId, floor, lo, iso) as { id: number } | undefined;
  return row?.id ?? 0;
}

// Lets the no_such_nick router skip nicks with no history, so a typo /whois
// reply doesn't spawn an empty DM buffer.
export function hasMessageForTarget(networkId: number, target: string): boolean {
  if (!networkId || !target) return false;
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return false;
  return !!db.prepare('SELECT 1 FROM messages WHERE buffer_id = ? LIMIT 1').get(bufferId);
}

// A server can send a message twice. Buffer, sender and text must match too, so
// a server reusing a msgid for a different message loses nothing. A deleted row
// (#1013) matches without text, so a replay can't bring back what was deleted.
// `+buffer_id` keeps the planner on idx_messages_msgid, off the per-buffer index.
const sameMessageStmt = db.prepare(
  `SELECT 1 FROM messages
   WHERE network_id = ? AND msgid = ?
     AND +buffer_id = ? AND type = ? AND nick IS ? AND (text IS ? OR redacted_at IS NOT NULL)
   LIMIT 1`,
);
export function hasSameMessageWithMsgid(
  networkId: number,
  target: string,
  msgid: string,
  type: string,
  nick: string | null,
  text: string | null,
): boolean {
  if (!networkId || !target || !msgid) return false;
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return false;
  return !!sameMessageStmt.get(networkId, msgid, bufferId, type, nick, text);
}

// Network-wide, for the engine catch-up window: a NICK in the backlog can rename
// a stored line's DM buffer or reroute a notice, so the stored row is no longer
// in the buffer its copy resolves to.
const hasMsgidStmt = db.prepare(
  'SELECT 1 FROM messages WHERE network_id = ? AND msgid = ? LIMIT 1',
);
export function hasMessageWithMsgid(networkId: number, msgid: string): boolean {
  if (!networkId || !msgid) return false;
  return !!hasMsgidStmt.get(networkId, msgid);
}

// A notice may be stored in the server buffer (chat.notice_buffer, #1174), the
// line as sent kept in `extra.sentTo`, so it is matched by msgid across the
// network, by its wire text.
const SENT_TO_TEXT_SQL = `CASE WHEN json_valid(extra) THEN json_extract(extra, '$.sentTo.text') END`;
const sameNoticeAnywhereStmt = db.prepare(
  `SELECT 1 FROM messages
   WHERE network_id = ? AND msgid = ? AND type = 'notice' AND nick IS ?
     AND (text IS ? OR redacted_at IS NOT NULL OR ${SENT_TO_TEXT_SQL} IS ?)
   LIMIT 1`,
);
export function hasSameNoticeAnywhere(
  networkId: number,
  msgid: string,
  nick: string | null,
  text: string | null,
): boolean {
  if (!networkId || !msgid) return false;
  return !!sameNoticeAnywhereStmt.get(networkId, msgid, nick, text, text);
}

// A notice of the user's own kept in the server buffer, as sent. Null for any
// other row or an unreadable `extra`.
export interface SentTo {
  target: string;
  text: string;
}
export function sentToOf(extra: string | null | undefined): SentTo | null {
  if (!extra) return null;
  try {
    const sentTo = (JSON.parse(extra) as { sentTo?: Partial<SentTo> }).sentTo;
    return typeof sentTo?.target === 'string' && typeof sentTo.text === 'string'
      ? { target: sentTo.target, text: sentTo.text }
      : null;
  } catch (_) {
    return null;
  }
}

// The notice a msgid names, wherever on the network its row is: a REDACT can
// name one outside the buffer of the nick it was to or from.
const noticeByMsgidStmt = db.prepare(`
  SELECT m.buffer_id, m.nick, m.self, m.extra, b.target, b.kind
  FROM messages m JOIN buffers b ON b.id = m.buffer_id
  WHERE m.network_id = ? AND m.msgid = ? AND m.type = 'notice'
  ORDER BY m.id DESC LIMIT 1
`);
export interface NoticeElsewhere {
  bufferId: number;
  /** The buffer the row is in. */
  target: string;
  inServerBuffer: boolean;
  nick: string | null;
  self: boolean;
  sentTo: SentTo | null;
}
export function findNoticeByMsgid(networkId: number, msgid: string): NoticeElsewhere | null {
  if (!networkId || !msgid) return null;
  const row = noticeByMsgidStmt.get(networkId, msgid) as
    | {
        buffer_id: number;
        nick: string | null;
        self: number;
        extra: string | null;
        target: string;
        kind: string;
      }
    | undefined;
  if (!row) return null;
  return {
    bufferId: row.buffer_id,
    target: row.target,
    inServerBuffer: row.kind === 'server',
    nick: row.nick,
    self: row.self === 1,
    sentTo: sentToOf(row.extra),
  };
}

// Msgid-less repeat probe for networks that don't tag messages (Libera, OFTC,
// ZNC): same sender, type and text within a short window. Only valid in the
// catch-up window, where a repeat is a re-delivery.
// By buffer, not name: casemapping folds `#foo[bar]` and `#foo{bar}` into one.
// No index covers `time`, so the probe is bounded: `maxId` to rows stored
// before the catch-up began (two identical new lines in the backlog both
// stay), `tailRows` to the buffer's newest rows below that.
export const CATCH_UP_TAIL_ROWS = 1000;
export const HAS_LIKE_SQL = `SELECT 1 FROM (
     SELECT type, nick, text, time FROM messages
      WHERE buffer_id = @bufferId AND id <= @maxId ORDER BY id DESC LIMIT @tailRows
   )
   WHERE type = @type AND nick IS @nick AND text IS @text AND time BETWEEN @lo AND @hi LIMIT 1`;
const hasLikeStmt = db.prepare(HAS_LIKE_SQL);

export interface RepeatProbeOptions {
  toleranceMs?: number;
  /** Only rows with an id at or below this. Unset = every row. */
  maxId?: number;
  tailRows?: number;
}

export function hasRecentMessageLike(
  networkId: number,
  target: string,
  type: string,
  nick: string | null,
  text: string | null,
  time: string,
  {
    toleranceMs = 5000,
    maxId = Number.MAX_SAFE_INTEGER,
    tailRows = CATCH_UP_TAIL_ROWS,
  }: RepeatProbeOptions = {},
): boolean {
  if (!networkId || !target) return false;
  const t = Date.parse(time);
  if (!Number.isFinite(t)) return false;
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return false;
  const lo = new Date(t - toleranceMs).toISOString();
  const hi = new Date(t + toleranceMs).toISOString();
  return !!hasLikeStmt.get({ bufferId, maxId, tailRows, type, nick, text, lo, hi });
}

// The same for the user's own notice kept in the server buffer
// (chat.notice_buffer, #1174): matched on the line as sent in `extra`, with the
// nick folded per network, since a replay can spell it differently.
const ownNoticeKeptStmt = db.prepare(
  `SELECT extra FROM (
     SELECT type, self, extra, time FROM messages
      WHERE buffer_id = @bufferId AND id <= @maxId ORDER BY id DESC LIMIT @tailRows
   )
   WHERE type = 'notice' AND self = 1 AND time BETWEEN @lo AND @hi
     AND ${SENT_TO_TEXT_SQL} IS @text`,
);
export function hasRecentOwnNoticeKept(
  networkId: number,
  serverTarget: string,
  peer: string,
  text: string,
  time: string,
  {
    toleranceMs = 5000,
    maxId = Number.MAX_SAFE_INTEGER,
    tailRows = CATCH_UP_TAIL_ROWS,
  }: RepeatProbeOptions = {},
): boolean {
  if (!networkId || !peer) return false;
  const t = Date.parse(time);
  if (!Number.isFinite(t)) return false;
  const bufferId = resolveBufferIdByNetwork(networkId, serverTarget);
  if (bufferId === undefined) return false;
  const lo = new Date(t - toleranceMs).toISOString();
  const hi = new Date(t + toleranceMs).toISOString();
  const folded = foldTargetFor(networkId, peer);
  const rows = ownNoticeKeptStmt.all({ bufferId, maxId, tailRows, text, lo, hi }) as Array<{
    extra: string | null;
  }>;
  return rows.some((row) => {
    const sentTo = sentToOf(row.extra);
    return sentTo !== null && foldTargetFor(networkId, sentTo.target) === folded;
  });
}

// Time of the newest conversation line in a buffer (the rows
// chathistoryMsgFilter counts), or null: the anchor of a history backfill
// (#1283). `maxId` bounds it to rows stored before a point.
// The unary `+` on `+id` keeps `id` out of index selection. Without it the
// planner picks idx_messages_buf_unread and sorts the whole buffer by time.
export const NEWEST_CONVERSATION_SQL = `SELECT time FROM messages
   WHERE buffer_id = ? AND +id <= ? AND ${chathistoryMsgFilter()}
   ORDER BY time DESC LIMIT 1`;
const newestConversationStmt = db.prepare(NEWEST_CONVERSATION_SQL);
export function newestConversationTime(
  networkId: number,
  target: string,
  maxId = Number.MAX_SAFE_INTEGER,
): string | null {
  if (!networkId || !target) return null;
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return null;
  const row = newestConversationStmt.get(bufferId, maxId) as { time: string } | undefined;
  return row?.time ?? null;
}

// The same for every channel and DM buffer of a network, by folded target.
// Read in one go before the socket can add rows: a live line would move an
// anchor past the whole outage. One seek per buffer; MAX(time) over
// idx_messages_net would read every row.
const networkBuffersStmt = db.prepare(
  `SELECT id, target_folded AS target FROM buffers
   WHERE network_id = ? AND kind IN ('channel', 'dm') AND merged_into IS NULL`,
);
export function newestConversationTimes(
  networkId: number,
  maxId = Number.MAX_SAFE_INTEGER,
): Map<string, string> {
  const anchors = new Map<string, string>();
  if (!networkId) return anchors;
  for (const { id, target } of networkBuffersStmt.all(networkId) as Array<{
    id: number;
    target: string;
  }>) {
    const row = newestConversationStmt.get(id, maxId) as { time: string } | undefined;
    if (row) anchors.set(target, row.time);
  }
  return anchors;
}

// Whether a target holds at least one PRIVMSG or ACTION. Notice-only buffers
// (services, #439) don't count, so they take no MONITOR slot or presence dot.
export function hasConversationForTarget(networkId: number, target: string): boolean {
  if (!networkId || !target) return false;
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return false;
  return !!db
    .prepare("SELECT 1 FROM messages WHERE buffer_id = ? AND type IN ('message', 'action') LIMIT 1")
    .get(bufferId);
}

export function countOlder(networkId: number, target: string, beforeId: number): number {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return 0;
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE buffer_id = ? AND id < ?`)
      .get(bufferId, beforeId) as { n: number }
  ).n;
}

export { COUNTABLE_TYPES };

// Cap of the unread walk shown while a buffer's stored count (#1436,
// unreadCounts.ts) is still being built. An uncapped COUNT scans every row past
// the read pointer. Exact below the cap.
export const UNREAD_COUNT_CAP = 1000;

// Whether an event of `type` counts toward `target`'s unread badge. A
// `:server:` 'error' counts (#470).
export function typeCountsForUnread(target: string, type: string): boolean {
  return isServerTarget(target) ? SERVER_COUNTABLE_TYPES.has(type) : COUNTABLE_TYPES.has(type);
}

// The inner ORDER BY id DESC + LIMIT walks idx_messages_buf_unread and stops at
// the cap. An invalid cap falls back to the default: it must not become
// SQLite's unbounded `LIMIT -1`.
function countUnreadRows(
  networkId: number,
  target: string,
  afterId: number,
  typesSql: string,
  notableOnly: boolean,
  cap: number,
): number {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return 0;
  const lim = Number.isInteger(cap) && cap > 0 ? cap : UNREAD_COUNT_CAP;
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM (
           SELECT 1 FROM messages
           WHERE buffer_id = ? AND id > ?
             AND type IN ${typesSql}
             ${notableOnly ? 'AND notable = 1' : ''}
             AND from_ignored = 0
           ORDER BY id DESC
           LIMIT ?
         )`,
      )
      .get(bufferId, afterId || 0, lim) as { n: number }
  ).n;
}

export function countNewer(
  networkId: number,
  target: string,
  afterId: number,
  cap = UNREAD_COUNT_CAP,
): number {
  return countUnreadRows(networkId, target, afterId, COUNTABLE_TYPES_SQL, false, cap);
}

// The stored count when there is one for that pointer (exact), else the capped
// walk while the fill builds it (readUnreadCount queues that).
export function countUnread(networkId: number, target: string, afterId: number): number {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return 0;
  const server = isServerTarget(target);
  const stored = readUnreadCount(bufferId, afterId || 0);
  if (stored) return stored.count;
  return server
    ? countServerBufferUnread(networkId, target, afterId)
    : countNewer(networkId, target, afterId);
}

// Unread count for a `:server:` pseudo-buffer (#470): also counts `error` rows,
// and only `notable = 1` rows, so Lurker's own connection-status notices
// (notable=0) don't badge.
export function countServerBufferUnread(
  networkId: number,
  target: string,
  afterId: number,
  cap = UNREAD_COUNT_CAP,
): number {
  return countUnreadRows(networkId, target, afterId, SERVER_COUNTABLE_TYPES_SQL, true, cap);
}

// Unread highlights since `afterId`, excluding ignored senders and notable=0
// rows (#470). Index-only on the partial idx_messages_matched_buf (#1073).
// A reply to the user counts too. Two probes rather than one OR so each walks
// its own partial index; the second skips rule-matched rows to avoid double
// counting.
const countHighlightsNewerStmt = db.prepare(`
  SELECT
    (SELECT COUNT(*) FROM messages
      WHERE buffer_id = @bufferId AND id > @afterId
        AND matched_rule_id IS NOT NULL
        AND from_ignored = 0
        AND notable = 1)
  + (SELECT COUNT(*) FROM messages
      WHERE buffer_id = @bufferId AND id > @afterId
        AND reply_to_self = 1 AND matched_rule_id IS NULL
        AND from_ignored = 0
        AND notable = 1) AS n
`);

export function countHighlightsNewer(networkId: number, target: string, afterId: number): number {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return 0;
  const row = countHighlightsNewerStmt.get({ bufferId, afterId: afterId || 0 }) as { n: number };
  return row.n;
}

// Quotes each term, so FTS5 operators in user input are inert and the terms AND
// together. NULs are dropped: FTS5 reads one as the end of the string and
// rejects the query.
function toFtsMatch(text: string): string {
  return text
    .replace(/\0/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(' ');
}

// Search is scoped to the caller's own networks: the access-control boundary.
// A missing networkId means all of the caller's networks.
const userNetworkIdsStmt = db.prepare(`SELECT id FROM networks WHERE user_id = ?`);

// `matched` restricts to highlight rows (HIGHLIGHTED_SQL). With it an all-empty
// filter set is valid: all of the user's highlights.
export interface SearchMessagesOptions {
  query?: string;
  networkId?: number;
  target?: string;
  nick?: string;
  nicks?: string[];
  matched?: boolean;
  before?: number;
  limit?: number;
}

// One list for the bounded halves and the outer page: a half that admitted a
// row the page then dropped would cut that buffer's tail short.
const SEARCH_ROW_FILTERS = (alias: string) => [
  `${alias}.type IN ${COUNTABLE_TYPES_SQL}`,
  `${alias}.from_ignored = 0`,
  // Server-buffer mirrors of closed-buffer NOTICEs (#439) are skipped; the copy
  // in the sender's buffer is the searchable one.
  `${alias}.mirrored = 0`,
];

// One bounded half for idInHalves: the newest page of the rows a predicate
// selects, under the same row filters as the outer page. Wrapped because a
// compound select's members can't carry their own ORDER BY / LIMIT. Binds: the
// predicate's params, the cursor when `cursor`, then the LIMIT.
const pagedHalf = (predicate: string, cursor: boolean) =>
  `SELECT id FROM (
          SELECT id FROM messages h
          WHERE ${predicate} AND ${SEARCH_ROW_FILTERS('h').join(' AND ')}${cursor ? ' AND h.id < ?' : ''}
          ORDER BY h.id DESC LIMIT ?)`;

// Null when the filter set can't match anything. Exported so
// messagesEqp.test.ts pins the plan of the statement actually issued.
export function searchMessagesSql(
  userId: number,
  {
    query,
    networkId,
    target,
    nick,
    nicks,
    matched,
    before,
    limit = 50,
  }: SearchMessagesOptions = {},
): { sql: string; params: (string | number)[] } | null {
  const text = typeof query === 'string' ? query.trim() : '';
  const nickList = (nicks ?? []).filter((n) => typeof n === 'string' && n);
  if (!text && !networkId && !target && !nick && nickList.length === 0 && !matched) return null;

  let from = 'messages m JOIN networks n ON n.id = m.network_id';
  const where: string[] = ['n.user_id = ?', ...SEARCH_ROW_FILTERS('m')];
  const params: (string | number)[] = [userId];

  const hasText = !!text;
  const match = hasText ? toFtsMatch(text) : '';
  if (hasText && !match) return null;

  // Folds are per-network (#707), so in: resolves once per candidate network.
  // The in:, text and from: paths derive their networks from the caller's own
  // list, so a request-supplied networkId that isn't theirs resolves to nothing.
  const own = (userNetworkIdsStmt.all(userId) as { id: number }[]).map((n) => n.id);
  const nets = networkId ? own.filter((id) => id === networkId) : own;
  // in:'s buffer on each network that holds it.
  const bufferByNet = new Map<number, number>();
  let bufferIds: number[] | undefined;
  if (target) {
    for (const net of nets) {
      const found = resolveBuffer(userId, net, target);
      if (found) bufferByNet.set(net, found.id);
    }
    bufferIds = [...bufferByNet.values()];
  }
  const nickFiltered = nickList.length > 0 || !!nick;

  if (hasText) {
    // The index carries each row's buffer and network as terms (`buf<id>`,
    // `net<id>`, MESSAGES_FTS_OBJECTS in db/index.ts), so one MATCH scopes the
    // word to in:'s buffers or the caller's networks (#1302) instead of
    // returning every hit on the instance.
    // This narrows the work only; `n.user_id = ?` stays the access boundary.
    // `text:` always, or a search for "buf33" would match buffer 33's every row.
    // FTS5's MATCH must name the virtual table, not an alias: `alias MATCH ?`
    // parses `alias` as a column.
    const scopeIds = bufferIds ?? nets;
    if (scopeIds.length === 0) return null;
    const [column, prefix] = bufferIds ? ['buffer', 'buf'] : ['network', 'net'];
    const scope = `${column}:(${scopeIds.map((id) => `"${prefix}${id}"`).join(' OR ')})`;
    from += ' JOIN messages_fts ON messages_fts.rowid = m.id';
    where.push('messages_fts MATCH ?');
    params.push(`text:(${match}) AND ${scope}`);
  }

  // The driving predicate is chosen here, not by the planner: the schema never
  // runs ANALYZE, and a stats-less planner picks indexes with scan-shaped worst
  // cases. Priority: text > highlights > from: > in: > on:. With free text FTS
  // drives and the structured filters are per-row checks.
  // Highlights (#1070): the OR in HIGHLIGHTED_SQL implies neither partial
  // index, so each stamp gets its own probe over the caller's buffers and the
  // ids reach the outer query as an IN list, which SQLite walks in id order: no
  // sort, and the LIMIT stops the fetches. INDEXED BY, so an index change that
  // no longer serves this fails to prepare.
  const highlightDriven = !!matched && !hasText;
  const nickDriven = nickFiltered && !hasText && !highlightDriven;
  const bufferDriven = bufferIds !== undefined && !hasText && !nickFiltered && !highlightDriven;
  // Set by whichever branch builds halves: the cursor then lives inside them.
  let cursorInHalves = false;
  if (matched && !highlightDriven) {
    where.push(HIGHLIGHTED_SQL('m'));
  }
  if (highlightDriven) {
    const half: string[] = [];
    const halfParams: number[] = [];
    if (bufferIds !== undefined && bufferIds.length > 0) {
      half.push(`buffer_id IN (${bufferIds.map(() => '?').join(', ')})`);
      halfParams.push(...bufferIds);
    } else if (networkId) {
      half.push(
        `buffer_id IN (SELECT b.id FROM buffers b JOIN networks n ON n.id = b.network_id
                            WHERE n.user_id = ? AND n.id = ?)`,
      );
      halfParams.push(userId, networkId);
    } else {
      half.push(
        `buffer_id IN (SELECT b.id FROM buffers b JOIN networks n ON n.id = b.network_id
                            WHERE n.user_id = ?)`,
      );
      halfParams.push(userId);
    }
    if (before) {
      half.push('id < ?');
      halfParams.push(before);
    }
    cursorInHalves = true;
    const probe = (index: string, stamp: string) =>
      `SELECT id FROM messages INDEXED BY ${index} WHERE ${[stamp, ...half].join(' AND ')}`;
    where.push(
      `m.id IN (${probe('idx_messages_matched_buf', 'matched_rule_id IS NOT NULL')}
                UNION ALL ${probe('idx_messages_reply_self_buf', 'reply_to_self = 1')})`,
    );
    params.push(...halfParams, ...halfParams);
    // With a network term the planner seeks idx_messages_net per listed id,
    // rejecting other networks' highlights in-index.
    if (networkId) {
      where.push('m.network_id = ?');
      params.push(networkId);
    }
  } else if (hasText) {
    // The unary `+` hides the network term from index selection: visible, on:
    // plus a cursor pulls the planner off FTS onto idx_messages_net, walking
    // the network's history below the cursor.
    if (networkId) {
      where.push('+m.network_id = ?');
      params.push(networkId);
    }
  } else if (nickDriven) {
    // One half per (network, nick) on idx_messages_net_nick, index-only and
    // stopping at the LIMIT. A `network_id IN (...)` or a multi-value nick IN
    // can't stream the ORDER BY and would sort every line the nick spoke.
    // With in:, each half binds its network's buffer; a network that doesn't
    // hold the channel contributes no half.
    const senders = nickList.length > 0 ? nickList : [nick as string];
    const halves: string[] = [];
    for (const net of nets) {
      const scoped = target ? bufferByNet.get(net) : undefined;
      if (target && scoped === undefined) continue;
      for (const sender of senders) {
        halves.push(
          pagedHalf(
            `h.network_id = ? AND h.nick = ? COLLATE NOCASE${scoped === undefined ? '' : ' AND h.buffer_id = ?'}`,
            !!before,
          ),
        );
        params.push(net, sender);
        if (scoped !== undefined) params.push(scoped);
        if (before) params.push(before);
        params.push(limit);
      }
    }
    cursorInHalves = true;
    if (halves.length === 0) where.push('0');
    else where.push(idInHalves('m.id', halves));
  } else if (bufferIds === undefined && networkId) {
    // on:-only: idx_messages_net drives. With buffer ids no network predicate
    // is emitted: it would pull the planner off the buffer index onto
    // idx_messages_net.
    where.push('m.network_id = ?');
    params.push(networkId);
  }

  if (bufferIds !== undefined) {
    if (bufferIds.length === 0) where.push('0');
    else if (bufferDriven && bufferIds.length > 1) {
      // A multi-value `buffer_id IN` can't stream `ORDER BY id DESC` across
      // buffers and would sort every listed buffer's history. Each buffer
      // contributes its newest page from idx_messages_buf_unread instead, and
      // the outer query pages the union by id.
      const half = pagedHalf('h.buffer_id = ?', !!before);
      cursorInHalves = true;
      where.push(
        idInHalves(
          'm.id',
          bufferIds.map(() => half),
        ),
      );
      for (const id of bufferIds) {
        params.push(id);
        if (before) params.push(before);
        params.push(limit);
      }
    } else if (!highlightDriven) {
      // The unary `+` hides the check from index selection when a half list or
      // FTS drives. Visible only on the single-buffer in: path, where
      // idx_messages_buf_unread is the driver.
      const col = !hasText && !nickFiltered ? 'm.buffer_id' : '+m.buffer_id';
      where.push(`${col} IN (${bufferIds.map(() => '?').join(', ')})`);
      params.push(...bufferIds);
    }
  }
  // COLLATE NOCASE matches the collation of idx_messages_net_nick's nick
  // column. The `+` hides the term from index selection, like the buffer term.
  if (nickList.length > 0) {
    where.push(`+m.nick COLLATE NOCASE IN (${nickList.map(() => '?').join(', ')})`);
    params.push(...nickList);
  } else if (nick) {
    where.push('+m.nick = ? COLLATE NOCASE');
    params.push(nick);
  }
  // With free text the cursor goes on the FTS rowid, which FTS5 ranges natively.
  if (before && !cursorInHalves) {
    where.push(hasText ? 'messages_fts.rowid < ?' : 'm.id < ?');
    params.push(before);
  }

  // With free text, ordering by the FTS rowid (equal to m.id) lets FTS5 stream
  // matches in order and stop at the LIMIT.
  // The reply quote is added over the picked page (withReplyCol), not computed
  // for every candidate row.
  const sql = withReplyCol(`SELECT m.*, n.name AS network_name, ${BOOKMARKED_COL('m')}
               FROM ${from}
               WHERE ${where.join(' AND ')}
               ORDER BY ${hasText ? 'messages_fts.rowid' : 'm.id'} DESC
               LIMIT ?`);
  params.push(limit);
  return { sql, params };
}

export function searchMessages(
  userId: number,
  opts: SearchMessagesOptions = {},
): MessageEventWithNetwork[] {
  const built = searchMessagesSql(userId, opts);
  if (!built) return [];
  return searchRowsToEvents(db.prepare(built.sql).all(...built.params));
}

// Separate from searchMessages so the statement can run in the search process
// (services/searchRunner.ts) and its rows be mapped here.
export function searchRowsToEvents(rows: unknown[]): MessageEventWithNetwork[] {
  return (rows as MessageRowWithNetwork[]).map((row) => ({
    ...rowToEvent(row),
    networkName: row.network_name,
  }));
}

// Nick-completion speakers from the most recent SPEAKER_SCAN_WINDOW chat rows
// of a buffer. The filters sit inside the windowed subquery so a join/quit
// flood doesn't eat the window.
const SPEAKER_SCAN_WINDOW = 300;
const listSpeakersStmt = db.prepare(`
  -- Exactly one MAX() aggregate, so SQLite takes the bare (non-grouped) \`nick\`
  -- from the same row that supplied MAX(time) — i.e. the most-recent casing,
  -- consistent with last_time. (SQLite's documented min/max bare-column rule.)
  SELECT nick, MAX(time) AS last_time
  FROM (
    SELECT nick, time
    FROM messages
    WHERE buffer_id = ?
      AND type IN ('message', 'action')
      AND self = 0
      AND nick IS NOT NULL
      AND nick <> ''
    ORDER BY id DESC
    LIMIT ?
  )
  GROUP BY LOWER(nick)
  ORDER BY last_time DESC
  LIMIT ?
`);

export function listSpeakers(
  networkId: number,
  target: string,
  // Present users come from NAMES; this only adds recent speakers who have
  // left, so a small count is enough.
  limit = 20,
  scanWindow = SPEAKER_SCAN_WINDOW,
): Array<{ nick: string; lastTime: number }> {
  const bufferId = resolveBufferIdByNetwork(networkId, target);
  if (bufferId === undefined) return [];
  return (
    listSpeakersStmt.all(bufferId, scanWindow, limit) as Array<{
      nick: string;
      last_time: string;
    }>
  )
    .map((r) => ({ nick: r.nick, lastTime: Date.parse(r.last_time) || 0 }))
    .filter((s) => s.lastTime > 0);
}
