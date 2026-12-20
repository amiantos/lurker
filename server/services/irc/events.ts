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
  // A message of the user's held in the send queue, and its end (#1326).
  'send-pending',
  'send-pending-done',
  'peer-presence',
  // Encryption status lines (FiSH, #1607) are transient echoes, like /help
  // output: never written to history. The type is named for RPE2E, which was
  // removed in 2.9.0; the apps render it, so the name stays.
  'e2e',
  // CTCP request/reply notices are transient status, surfaced via
  // publishEphemeral — never persisted (#263).
  'ctcp',
  // Incremental nicklist patch (host/account). Like 'names' it describes
  // current membership state, not history — a replayed one would be wrong.
  'member-update',
  // IRCv3 metadata (#607): a nick's or a channel's current record, whole.
  // State, like member-update; the snapshot carries it for a fresh client.
  'user-metadata',
  'channel-metadata',
  // A tracked DM peer's services account, as it stands (#646). State too.
  'peer-account',
  // Our own user modes, whole, as the snapshot also carries them. Stored, it
  // was a row with no text: a blank line in the server buffer after every
  // connect and every engine re-attach (#1518).
  'usermode',
]);

// Diagnostic: a single synchronous IRC-event handler (NAMES/WHO member-list
// rebuild + serialize + fan-out) slower than this is logged. On a reconnect the
// server replays NAMES/WHO for every auto-rejoined channel; on big channels each
// is O(members), and the burst is what shows up as an [event-loop] stall with no
// [wsHub] snapshot line. Console-only. Env-tunable / 0 disables.
export const IRC_HANDLER_WARN_MS = (() => {
  const raw = Number(process.env.LURKER_IRC_HANDLER_WARN_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 50;
})();

// Events emitted internally toward wsHub. The shape is open-ended because
// different event types carry very different fields. We keep `type` and the
// common fields typed; the rest is spread dynamically.
/** What a caller wants to know about one line it sends (#1149): that it
 *  went, or that it was dropped with its socket. */
export interface SendHooks {
  onSent?: () => void;
  /**
   * `why`: the reason when Lurker itself decided not to send it (taken back
   * from the queue, #1322); none when it went with its socket.
   */
  onDropped?: (why?: string) => void;
  /**
   * Publishes the sender's own row, where no echo will (#1326). Run when the
   * line goes, so a message held in the send queue is not stored as sent
   * while it waits.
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
}

export interface IrcEvent {
  type: string;
  target?: string;
  // Server-buffer notability (#470). Pass false on Lurker's own status notices
  // so they render but don't mark the server buffer unread; omitted = notable.
  notable?: boolean;
  [key: string]: unknown;
}

// Our own notice to a nick as the server buffer's row (chat.notice_buffer,
// #1174): where it goes, what it says, and the line as it was sent.
export interface MovedNotice {
  target: string;
  text: string;
  sentTo: { target: string; text: string };
  notable: false;
}

// Enriched event with server-stamped fields added by publish().
export interface EnrichedEvent extends IrcEvent {
  userId: number;
  networkId: number;
  time: string;
  id?: number | bigint;
  /** buffers(id) the persisted row landed in — the wire's stable buffer key. */
  bufferId?: number;
  alt?: boolean;
  matched?: boolean;
  matchedRuleId?: number | null;
  // Hide-level ignore verdict, stamped at persist time. Callers that surface a
  // secondary copy of the event (e.g. the closed-buffer NOTICE mirror) read this
  // so they don't leak an ignored sender's text past the ignore filter (#439).
  fromIgnored?: boolean;
}

// "Is this target a nick we could address on the wire?" — NOT merely "is it not
// a channel". Two shapes are buffers without being IRC targets: the `:server:`
// console, and a `=nick` DCC chat.
//
// ⚠⚠ Every caller of this is a place that would otherwise put the target into an
// IRC command: say/action/notice mark a DM peer from it, probePresence feeds it
// to MONITOR, sendTyping puts it in a TAGMSG. Adding a shape here is how a new
// pseudo-target stays off the wire.
export function isDmTargetName(target: string | undefined | null): boolean {
  if (!target) return false;
  return !isChannelTarget(target) && !target.startsWith(':server:') && !isDccChatTarget(target);
}

// Persisted timestamps prefer IRCv3 server-time (#450): irc-framework parses
// the @time= tag into an epoch-ms NUMBER on the raw event; handlers thread it
// through as `time` and this normalizes to canonical ISO-Z. Only that form may
// ever be stored — loadHistoryWindow / listBuffersForNetwork compare the TEXT
// column lexicographically, so a raw number (or an offset-timezone string)
// would corrupt window selection and buffer ordering. Missing/unparseable
// falls back to receive time. Far-FUTURE stamps also fall back (a skewed
// server must not pin MAX(time) buffer ordering); far-past stamps are kept —
// that's legitimate bouncer/ZNC replay. References mostly trust the tag
// as-is; the clamp is a deliberate Lurker deviation and degrades gracefully
// (a wholly-skewed server just gets receive time, i.e. pre-#450 behavior).
const MAX_FUTURE_TIME_SKEW_MS = 2 * 60_000;

// A key exchange from a peer still on RPE2E (repartee, a Lurker before 2.9.0,
// where it was removed). Nothing here answers one, and it is not a CTCP query
// or reply either: dropped before the CTCP limiter, which FiSH's key exchange
// shares, so a peer's REKEY burst can't spend what their /keyx needs.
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
  // Past ±8.64e15 ms toISOString() throws, and every event passes through here.
  // irc-framework can't hand us one (its times come from Date.parse / new Date),
  // but a throw in an IRC handler ends the process, so it isn't worth trusting.
  if (ms === undefined || Math.abs(ms) > MAX_DATE_MS || ms - Date.now() > MAX_FUTURE_TIME_SKEW_MS) {
    return new Date().toISOString();
  }
  return new Date(ms).toISOString();
}

export function batchTypeOf(event: Record<string, unknown>): string | undefined {
  return (event.batch as { type?: string } | undefined)?.type;
}

// A history replay batch: a CHATHISTORY page, asked for by the gap-fill
// (#1283) or pushed at JOIN by a network that replays unasked, or ZNC's
// playback at attach.
export function isHistoryReplayBatch(batchType: string | undefined): boolean {
  return (
    batchType === 'chathistory' ||
    batchType === 'draft/chathistory' ||
    batchType === 'znc.in/playback'
  );
}

// Keep bridge metadata together under tags. A vendor namespace is a domain,
// optionally prefixed with + for client-only tags. Leave transport tags (batch,
// label, etc.) and fields we already interpret out of the stored message.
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
      // `selfKicked` is persisted alongside the kicked nick so a backlog row
      // carries the same shape the live frame did. It records that the kick
      // was of US at the time, which no later nick comparison can recover.
      extras = { kicked: event.kicked, selfKicked: event.selfKicked };
      break;
    case 'invite':
      // The invited nick — `nick` (the standard actor column) holds the
      // inviter. Persisted so the "X invited Y" channel line round-trips (#261).
      extras = { invited: event.invited };
      break;
    case 'nick':
      extras = { newNick: event.newNick };
      break;
    case 'mode':
      extras = { modes: event.modes };
      break;
    case 'chghost':
      // Without this the new mask survives the live fan-out but vanishes from
      // backlog, so the line reads "X changed host to @" after a reload.
      extras = { newIdent: event.newIdent, newHost: event.newHost };
      break;
    case 'join':
      // extended-join account, so the join line still shows it after a reload
      // (#508). Absent on networks without the cap and for logged-out users.
      if (event.account) extras = { account: event.account };
      break;
  }
  // A notice of ours kept in the server buffer (chat.notice_buffer, #1174):
  // the line as sent stays with the row, since the buffer does not say who it
  // was for (sentToOf).
  if (event.type === 'notice' && event.sentTo) extras = { sentTo: event.sentTo };
  // A line sent to a rank of the channel alone (`@#chan`, #1408): which.
  if (event.statusmsg) extras = { ...extras, statusmsg: event.statusmsg };
  if (event.tags) extras = { ...extras, tags: event.tags };
  // A RELAYMSG line (#1700): who spoke and through which bot. Kept whatever
  // chat.message_tags says: this one Lurker shows.
  if (event.relay) extras = { ...extras, relay: event.relay };
  // A line sent to us alone that is shown in a channel (+channel-context,
  // #1614): the channel never saw it.
  if (event.private) extras = { ...extras, private: true };
  // FiSH (#1607): the line was read with the buffer's key, could not be, or
  // came in the clear to a buffer that has one. Kept in the `extra` JSON
  // column, so the mark survives a reload and reaches late-attaching clients.
  if (event.fish) extras = { ...extras, fish: true };
  if (event.fishFailed) extras = { ...extras, fishFailed: true };
  if (event.fishPlain) extras = { ...extras, fishPlain: true };
  return extras;
}

// Canonical nick!ident@hostname string used for client-side hostmask ignore
// matching. Missing parts are left empty rather than starred — the client's
// glob matcher handles either form, and storing the literal observed value
// keeps the data honest. Returns null when there's no nick (server events).
export function buildUserhost(event: Record<string, unknown>): string | null {
  if (!event || !event.nick) return null;
  const ident = (event.ident as string) || '';
  const host = (event.hostname as string) || '';
  if (!ident && !host) return null;
  return `${event.nick}!${ident}@${host}`;
}
