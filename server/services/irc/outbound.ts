// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { isChannelTarget } from '../../../shared/channels.js';

// An unanswered outbound CTCP request is forgotten after this, bounding the
// routing map.
export const CTCP_OUTSTANDING_TTL_MS = 60_000;
// Distinct outstanding (nick,type) keys; the oldest is evicted past it.
export const CTCP_OUTSTANDING_MAX_KEYS = 200;

// A send rejection (404/477/531) is shown inline only if the user messaged the
// target within this window. Past it the bounce is taken as a reply to an
// automated TAGMSG (typing) and dropped.
export const SEND_REJECTION_ATTRIBUTION_MS = 15000;

// Least time between two typing notifications to one target (#1301): the
// typing spec's rule, and WeeChat's (irc-typing.c).
export const TYPING_MIN_GAP_MS = 3000;
// How long an idle target's record is kept. The spec drops an `active` after
// 6 s and a `paused` after 30 s, so past this a `done` has no news.
export const TYPING_FORGET_MS = 30_000;
export const TYPING_STATES: ReadonlySet<string> = new Set(['active', 'paused', 'done']);

/** What one target has been told about the user's typing, and what it is owed. */
export interface TypingOut {
  target: string;
  /** The newest state a client reported and no line has carried yet. */
  wanted: string | null;
  /** The target was last told `active` or `paused`: a `done` has news for it. */
  told: boolean;
  /** On the send queue's monotonic clock. */
  sentAt: number;
  gapTimer: ReturnType<typeof setTimeout> | null;
  /** Set when nothing is owed; the record goes when it fires. */
  forgetTimer: ReturnType<typeof setTimeout> | null;
  /** A notification is in the send queue; it carries `wanted` as it goes. */
  queued: boolean;
  /** The state the queued notification was built with; null again when a
   *  message overtook it. */
  sending: string | null;
}

// ERR_NOSUCHNICK (401) names no channel, so the buffer it belongs to comes from
// the last outgoing line that named the nick. A null channel records that the
// last such line was a direct one, and overwrites an earlier channel intent:
// a 401 for a query message must not land in the channel of an earlier KICK.
const NICK_ONLY_COMMANDS = new Set(['WHOIS', 'WHOWAS', 'PRIVMSG', 'NOTICE']);

export function outgoingNickIntents(line: string): Array<{ nick: string; channel: string | null }> {
  const parts = line.trim().split(/ +/);
  const verb = (parts[0] || '').toUpperCase();
  const out: Array<{ nick: string; channel: string | null }> = [];
  const add = (nick: string | undefined, channel: string | null) => {
    if (!nick || isChannelTarget(nick)) return;
    if (channel !== null && !isChannelTarget(channel)) return;
    out.push({ nick, channel });
  };
  if (verb === 'KICK') {
    // KICK <channel>[,<channel>] <user>[,<user>] [:reason]
    for (const channel of (parts[1] || '').split(',')) {
      for (const nick of (parts[2] || '').split(',')) add(nick, channel);
    }
  } else if (verb === 'INVITE') {
    // INVITE <nick> <channel>
    add(parts[1], parts[2] ?? null);
  } else if (verb === 'MODE') {
    // MODE <channel> <modes> [args…]. Every arg is recorded without reading
    // CHANMODES/PREFIX: a mask or limit is inert, since a 401 names a bare nick.
    for (const arg of parts.slice(3)) add(arg, parts[1] ?? null);
  } else if (NICK_ONLY_COMMANDS.has(verb)) {
    for (const nick of (parts[1] || '').split(',')) add(nick, null);
  }
  return out;
}

// The user-mode change in an outgoing `MODE <nick> <modes>` line (#1181), or
// null for a channel MODE or a query (`MODE nick`). A bouncer client's line may
// lead with an IRCv3 tag block. A line with a parameter is an oper's snomask
// (`-i+s +cF`); `s` is dropped from it, since `+s` replayed without its mask
// would set a different one.
export function parseUserModeRequest(line: string): { target: string; modes: string } | null {
  const parsed = /^\s*(?:@\S+\s+)?MODE\s+(\S+)\s+:?([+-]\S*)(\s+\S.*)?$/i.exec(line);
  if (!parsed || isChannelTarget(parsed[1])) return null;
  const modes = parsed[3] ? parsed[2].replace(/s/g, '') : parsed[2];
  return { target: parsed[1], modes };
}

// The shape a stored user_modes value must have to be sent: `+g`, `+gR-i`.
export const USER_MODE_STRING = /^(?:[+-][A-Za-z]+)+$/;

export function userModeEntries(modes: string): Array<['+' | '-', string]> {
  const out: Array<['+' | '-', string]> = [];
  let sign: '+' | '-' = '+';
  for (const ch of modes) {
    if (ch === '+' || ch === '-') sign = ch;
    else if (/[A-Za-z]/.test(ch)) out.push([sign, ch]);
  }
  return out;
}

// Null when no modes are left. A letter's opposite undoes it, but `-i` with
// nothing kept is kept, for a network whose default is +i.
export function mergeUserModes(stored: string | null, change: string): string | null {
  const kept = new Map(userModeEntries(stored ?? '').map(([sign, letter]) => [letter, sign]));
  for (const [sign, letter] of userModeEntries(change)) {
    if (kept.has(letter) && kept.get(letter) !== sign) kept.delete(letter);
    else kept.set(letter, sign);
  }
  let add = '';
  let remove = '';
  for (const [letter, sign] of kept) {
    if (sign === '+') add += letter;
    else remove += letter;
  }
  const merged = (add ? `+${add}` : '') + (remove ? `-${remove}` : '');
  return merged || null;
}
