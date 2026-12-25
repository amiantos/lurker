// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { resolveBuffer } from './bufferResolve.js';
import { DRAFT_REPLY_PARENT_COL, draftReplyFrom, resolveDraftReply } from './messages.js';
import type { DraftReply, DraftReplyRef } from '../../shared/replies.js';

// Buffers are resolved against the caller's userId: the FK points at buffers(id)
// alone, so ownership is enforced here. An add for an unknown buffer is dropped.

const insertStmt = db.prepare(`
  INSERT INTO input_history (user_id, buffer_id, text, reply_message_id, reply_addressed)
  VALUES (?, ?, ?, ?, ?)
`);

// Qualified: inside the lookup's subquery a bare `buffer_id` is the message's.
const listRecentStmt = db.prepare(`
  SELECT h.text AS text,
         ${DRAFT_REPLY_PARENT_COL('h.reply_message_id', 'h.buffer_id')} AS replyParent,
         h.reply_addressed AS replyAddressed
  FROM input_history h
  WHERE h.user_id = ? AND h.buffer_id = ?
  ORDER BY h.id DESC
  LIMIT ?
`);

// The reply is stored only if it resolves, as with a draft (upsertDraft).
// Returns the resolved reply, or null.
export function addEntry(
  userId: number,
  networkId: number,
  target: string,
  text: string,
  reply: DraftReplyRef | null = null,
): DraftReply | null {
  const buffer = resolveBuffer(userId, networkId, target);
  if (!buffer) return null;
  const resolved = reply ? resolveDraftReply(userId, networkId, target, reply) : null;
  insertStmt.run(
    userId,
    buffer.id,
    text,
    resolved ? resolved.messageId : null,
    resolved?.addressed ? 1 : 0,
  );
  return resolved;
}

export interface InputHistoryEntry {
  text: string;
  reply: DraftReply | null;
}

// Oldest-first: the client's up-arrow order.
export function listRecentEntries(
  userId: number,
  networkId: number,
  target: string,
  limit = 200,
): InputHistoryEntry[] {
  const buffer = resolveBuffer(userId, networkId, target);
  if (!buffer) return [];
  const rows = listRecentStmt.all(userId, buffer.id, limit) as Array<{
    text: string;
    replyParent: string | null;
    replyAddressed: number;
  }>;
  return rows
    .map((row) => ({ text: row.text, reply: draftReplyFrom(row.replyParent, row.replyAddressed) }))
    .toReversed();
}

// `inputHistoryReplies` is index-aligned with `inputHistory` and present only
// when some entry has a reply, so clients unaware of replies are unaffected.
export function inputHistoryFields(
  userId: number,
  networkId: number,
  target: string,
  limit: number,
): { inputHistory: string[]; inputHistoryReplies?: Array<DraftReply | null> } {
  const entries = listRecentEntries(userId, networkId, target, limit);
  const inputHistory = entries.map((e) => e.text);
  if (!entries.some((e) => e.reply)) return { inputHistory };
  return { inputHistory, inputHistoryReplies: entries.map((e) => e.reply) };
}
