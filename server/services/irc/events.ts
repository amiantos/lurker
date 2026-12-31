// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { isChannelTarget, isDccChatTarget } from '../../../shared/channels.js';

export const NON_PERSISTED_TYPES = new Set([
  'state',
  'names',
  'channel-joined',
  'channel-parted',
  'typing',
  'away-state',
  'channel-modes',
  'lag',
  'send-queue',
  'send-pending',
  'send-pending-done',
  'peer-presence',
  // FiSH status lines (#1607). The apps render this type by name, so it keeps
  // its RPE2E-era name.
  'e2e',
  'ctcp',
  // Current membership state, like 'names': a replayed one would be wrong.
  'member-update',
  // IRCv3 metadata (#607): state, carried by the snapshot.
  'user-metadata',
  'channel-metadata',
  'peer-account',
  // Stored, it would be a blank line in the server buffer after every connect
  // and engine re-attach (#1518).
  'usermode',
]);

// A synchronous IRC-event handler slower than this is logged to the console.
// 0 disables.
export const IRC_HANDLER_WARN_MS = (() => {
  const raw = Number(process.env.LURKER_IRC_HANDLER_WARN_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 50;
})();

/** Callbacks for one sent line (#1149): it went, or was dropped with its
 *  socket. */
export interface SendHooks {
  onSent?: () => void;
  /**
   * `why` is set when Lurker took the line back from the queue (#1322), unset
   * when it went with its socket.
   */
  onDropped?: (why?: string) => void;
  /**
   * Publishes the sender's own row where no echo will (#1326). Runs when the
   * line goes, so a queued message is not stored as sent.
   */
  row?: () => void;
}

// How long a message that has gone stays pending for its echo's row.
export const PENDING_ECHO_WAIT_MS = 3000;

/** A message of the user's waiting in the send queue (#1326). */
export interface PendingSend {
  id: string;
  target: string;
  kind: 'privmsg' | 'action' | 'notice';
  text: string;
  /** When the user sent it (ISO 8601). */
  at: string;
  /** The idempotency key it was sent under, when it had one. */
  key?: string;
}

export interface IrcEvent {
  type: string;
  target?: string;
  // False renders the line without marking the server buffer unread (#470).
  // Omitted means notable.
  notable?: boolean;
  [key: string]: unknown;
}

// The user's notice to a nick, shown as a server-buffer row
// (chat.notice_buffer, #1174). `sentTo` is the line as it was sent.
export interface MovedNotice {
  target: string;
  text: string;
  sentTo: { target: string; text: string };
  notable: false;
}

export interface EnrichedEvent extends IrcEvent {
  userId: number;
  networkId: number;
  time: string;
  id?: number | bigint;
  /** buffers(id) of the persisted row: the wire's stable buffer key. */
  bufferId?: number;
  alt?: boolean;
  matched?: boolean;
  matchedRuleId?: number | null;
  // Hide-level ignore verdict, stamped at persist time, so a secondary copy of
  // the event does not leak an ignored sender's text (#439).
  fromIgnored?: boolean;
}

// True for a nick that can be addressed on the wire. The `:server:` console and
// a `=nick` DCC chat are buffers but not IRC targets; callers put the target
// into an IRC command, so a new pseudo-target must be excluded here.
export function isDmTargetName(target: string | undefined | null): boolean {
  if (!target) return false;
  return !isChannelTarget(target) && !target.startsWith(':server:') && !isDccChatTarget(target);
}

// A server-time stamp (#450) further ahead than this falls back to receive
// time, so a skewed server cannot pin MAX(time) buffer ordering. Far-past
// stamps are kept: bouncer and ZNC replay. Only ISO-Z may be stored: history
// and buffer ordering compare the TEXT column lexicographically.
const MAX_FUTURE_TIME_SKEW_MS = 2 * 60_000;

// A key exchange from a peer still on RPE2E (repartee, Lurker before 2.9.0).
// Dropped before the CTCP limiter, which FiSH's key exchange shares, so a
// peer's REKEY burst cannot spend what their /keyx needs.
export function isRpe2eCtcp(event: Record<string, unknown>): boolean {
  return String(event.type).toUpperCase() === 'RPEE2E';
}

// The largest |ms| a Date can hold (ECMA-262 §21.4.1.1).
const MAX_DATE_MS = 8.64e15;

export function normalizeEventTime(t: unknown): string {
  let ms: number | undefined;
  if (typeof t === 'number' && Number.isFinite(t)) ms = t;
  else if (typeof t === 'string' && t) {
    const parsed = Date.parse(t);
    if (Number.isFinite(parsed)) ms = parsed;
  }
  // toISOString() throws past MAX_DATE_MS, and a throw in an IRC handler ends
  // the process.
  if (ms === undefined || Math.abs(ms) > MAX_DATE_MS || ms - Date.now() > MAX_FUTURE_TIME_SKEW_MS) {
    return new Date().toISOString();
  }
  return new Date(ms).toISOString();
}

export function batchTypeOf(event: Record<string, unknown>): string | undefined {
  return (event.batch as { type?: string } | undefined)?.type;
}

// A CHATHISTORY page, requested by the gap-fill (#1283) or pushed unasked at
// JOIN, or ZNC's playback at attach.
export function isHistoryReplayBatch(batchType: string | undefined): boolean {
  return (
    batchType === 'chathistory' ||
    batchType === 'draft/chathistory' ||
    batchType === 'znc.in/playback'
  );
}

// Keeps relaymsg and vendor-namespaced tags (a domain, with + for client-only).
// Transport tags (batch, label) are not stored.
export function messageTags(tags?: Record<string, string>): Record<string, string> | undefined {
  if (!tags) return;
  let kept: Record<string, string> | undefined;
  for (const key of Object.keys(tags)) {
    if (
      key === 'draft/relaymsg' ||
      key === 'relaymsg' ||
      /^\+?[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[a-z0-9-]+$/i.test(key)
    ) {
      (kept ??= {})[key] = tags[key];
    }
  }
  return kept;
}

export function extractExtras(event: IrcEvent): Record<string, unknown> | null {
  let extras: Record<string, unknown> | null = null;
  switch (event.type) {
    case 'kick':
      // `selfKicked` records that the kick was of the user at the time, which
      // no later nick comparison can recover.
      extras = { kicked: event.kicked, selfKicked: event.selfKicked };
      break;
    case 'invite':
      // `nick` holds the inviter (#261).
      extras = { invited: event.invited };
      break;
    case 'nick':
      extras = { newNick: event.newNick };
      break;
    case 'mode':
      extras = { modes: event.modes };
      break;
    case 'chghost':
      extras = { newIdent: event.newIdent, newHost: event.newHost };
      break;
    case 'join':
      // extended-join account (#508). Absent without the cap and for
      // logged-out users.
      if (event.account) extras = { account: event.account };
      break;
  }
  // A notice kept in the server buffer (chat.notice_buffer, #1174): the
  // buffer does not say who it was for.
  if (event.type === 'notice' && event.sentTo) extras = { sentTo: event.sentTo };
  // The rank a line was sent to alone (`@#chan`, #1408).
  if (event.statusmsg) extras = { ...extras, statusmsg: event.statusmsg };
  if (event.tags) extras = { ...extras, tags: event.tags };
  // RELAYMSG (#1700): who spoke and through which bot. Kept whatever
  // chat.message_tags says.
  if (event.relay) extras = { ...extras, relay: event.relay };
  // Sent to the user alone but shown in a channel (+channel-context, #1614).
  if (event.private) extras = { ...extras, private: true };
  // FiSH (#1607): read with the buffer's key, could not be, or came in the
  // clear to a buffer that has one.
  if (event.fish) extras = { ...extras, fish: true };
  if (event.fishFailed) extras = { ...extras, fishFailed: true };
  if (event.fishPlain) extras = { ...extras, fishPlain: true };
  return extras;
}

// nick!ident@hostname for client-side hostmask ignore matching. Missing parts
// stay empty, not starred. Null without a nick (server events).
export function buildUserhost(event: Record<string, unknown>): string | null {
  if (!event || !event.nick) return null;
  const ident = (event.ident as string) || '';
  const host = (event.hostname as string) || '';
  if (!ident && !host) return null;
  return `${event.nick}!${ident}@${host}`;
}
