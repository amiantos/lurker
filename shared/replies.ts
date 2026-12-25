// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// IRCv3 replies (client-tags/reply, #993): the context a reply carries on its
// message row.

import type { RelayedBy } from './parseRelay.js';

// Every lookup of a parent or thread root by msgid filters on this.
export const REPLY_LINE_TYPES: readonly string[] = ['message', 'action', 'notice'];
export const REPLY_LINE_TYPES_SQL = `(${REPLY_LINE_TYPES.map((t) => `'${t}'`).join(', ')})`;

// Characters. The client shows one clipped line, so more is wire weight.
export const REPLY_EXCERPT_MAX = 300;

export interface ReplyParent {
  id: number;
  nick: string;
  type: string;
  // At most REPLY_EXCERPT_MAX characters, formatting codes intact.
  text: string;
  // For the client's ignore check: a line from someone ignored since shows as
  // unavailable.
  userhost: string | null;
  // One of the user's own lines: a reply to it from someone else is a highlight,
  // which a client re-evaluating highlight rules must keep.
  self: boolean;
  // The answered line was deleted (#1013): `text` is empty, but the line is
  // still there to jump to. Absent otherwise.
  redacted?: true;
  // The answered line was a RELAYMSG line (#1700); `nick` stays as the network
  // sent it. Absent otherwise.
  relay?: RelayedBy;
}

// Through a marked relay bot, `nick` is the person inside the envelope (#996)
// and `self` refers to that person, not the bot.
export interface QuotedLine extends ReplyParent {
  relayBot?: string;
  relaySource?: string | null;
}

// `parent` is null when no held line carries that msgid: retention took it, it
// predates history, it was a TAGMSG reaction, or its author was ignored.
export interface ReplyContext {
  msgid: string;
  parent: ReplyParent | null;
  // The parent's own root, or the parent itself when it has none. Absent on a
  // row stored before roots were tracked.
  root?: string;
}

// `+reply` is the ratified name; older clients send `+draft/reply`.
export function replyMsgidFromTags(tags: Record<string, string> | undefined): string | undefined {
  return tags?.['+reply'] || tags?.['+draft/reply'] || undefined;
}

// `addressed`: the Reply put `nick: ` into the draft, so cancelling takes it
// back. Clients send this; the server answers with a DraftReply.
export interface DraftReplyRef {
  messageId: number;
  addressed: boolean;
}

export interface DraftReply extends DraftReplyRef {
  parent: ReplyParent;
}

// undefined when the field was not sent (the stored reply stays), null to clear
// it or when malformed.
export function parseDraftReplyRef(raw: unknown): DraftReplyRef | null | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const messageId = Number(r.messageId);
  if (!Number.isInteger(messageId) || messageId <= 0) return null;
  return { messageId, addressed: r.addressed === true };
}

// As IRC writes the line: `<alice> text`, `* bob waves`, `-ChanServ- text`.
export function quoteMarks(type: string | null | undefined): [string, string] {
  if (type === 'action') return ['* ', ''];
  if (type === 'notice') return ['-', '-'];
  return ['<', '>'];
}
