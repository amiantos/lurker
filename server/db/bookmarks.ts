// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { redactionOf, replyContextOf, withReplyCol } from './messages.js';

export interface BookmarkEvent {
  id: number;
  networkId: number;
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
  networkName: string;
  [key: string]: unknown;
}

interface BookmarkRow {
  id: number;
  network_id: number;
  redacted_at: string | null;
  redacted_by: string | null;
  redact_reason: string | null;
  redacted_text: string | null;
  target: string;
  time: string;
  type: string;
  nick: string | null;
  text: string | null;
  kind: string | null;
  self: number;
  userhost: string | null;
  alt: number;
  matched_rule_id: number | null;
  reply_to_self: number;
  reply_msgid: string | null;
  // JSON; NULL when the parent is absent.
  reply_parent: string | null;
  network_name: string;
  extra: string | null;
}

// The EXISTS gates on ownership: a message outside the caller's networks
// inserts nothing.
const insertStmt = db.prepare(`
  INSERT INTO user_bookmarks (user_id, message_id, created_at)
  SELECT @userId, @messageId, datetime('now')
  WHERE EXISTS (
    SELECT 1 FROM messages m
    JOIN networks n ON n.id = m.network_id
    WHERE m.id = @messageId AND n.user_id = @userId
  )
  ON CONFLICT(user_id, message_id) DO NOTHING
`);

const deleteStmt = db.prepare(`
  DELETE FROM user_bookmarks WHERE user_id = ? AND message_id = ?
`);

const existsStmt = db.prepare(`
  SELECT 1 FROM user_bookmarks WHERE user_id = ? AND message_id = ?
`);

export function addBookmark(userId: number, messageId: number): boolean {
  insertStmt.run({ userId, messageId });
  return !!existsStmt.get(userId, messageId);
}

export function removeBookmark(userId: number, messageId: number): void {
  deleteStmt.run(userId, messageId);
}

export function isBookmarked(userId: number, messageId: number): boolean {
  return !!existsStmt.get(userId, messageId);
}

// Exported so messagesEqp.test.ts pins its plan. Ordered by b.message_id, not
// m.id: SQLite then walks the (user_id, message_id) index backwards and stops
// at the LIMIT instead of sorting every bookmark.
export function listBookmarksForUserSql(
  userId: number,
  { before, limit = 50 }: { before?: number; limit?: number } = {},
): { sql: string; params: number[] } {
  // withReplyCol wraps the page, so the reply quote resolves per returned row.
  const inner = `SELECT m.*, n.name AS network_name
       FROM user_bookmarks b
       JOIN messages m ON m.id = b.message_id
       JOIN networks n ON n.id = m.network_id
       WHERE b.user_id = ?${before ? ' AND b.message_id < ?' : ''}
       ORDER BY b.message_id DESC
       LIMIT ?`;
  const params = before ? [userId, before, limit] : [userId, limit];
  return { sql: withReplyCol(inner), params };
}

export function listBookmarksForUser(
  userId: number,
  opts: { before?: number; limit?: number } = {},
): BookmarkEvent[] {
  const { sql, params } = listBookmarksForUserSql(userId, opts);
  const rows = db.prepare(sql).all(...params) as BookmarkRow[];
  return rows.map((row) => {
    const event: BookmarkEvent = {
      id: row.id,
      networkId: row.network_id,
      target: row.target,
      time: row.time,
      type: row.type,
      nick: row.nick,
      text: row.text,
      kind: row.kind,
      self: !!row.self,
      userhost: row.userhost ?? null,
      alt: row.alt === 1,
      // A reply to the user is a highlight too (HIGHLIGHTED_SQL).
      matched: row.matched_rule_id != null || row.reply_to_self === 1,
      matchedRuleId: row.matched_rule_id,
      networkName: row.network_name,
    };
    if (row.extra) {
      try {
        Object.assign(event, JSON.parse(row.extra));
      } catch (_) {
        /* ignore */
      }
    }
    // After the extra spread: only the column may set it.
    delete event.replyToSelf;
    if (row.reply_to_self === 1) event.replyToSelf = true;
    delete event.replyTo;
    const replyTo = replyContextOf(row);
    if (replyTo) event.replyTo = replyTo;
    // A deleted line stays saved, as its placeholder (#1013).
    delete event.redaction;
    const redaction = redactionOf(row);
    if (redaction) event.redaction = redaction;
    return event;
  });
}
