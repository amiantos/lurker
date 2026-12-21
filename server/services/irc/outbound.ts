// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { isChannelTarget } from '../../../shared/channels.js';

// Forget an outbound CTCP request we never got a reply to after a minute, so the
// routing map can't grow unbounded.
export const CTCP_OUTSTANDING_TTL_MS = 60_000;
// Cap distinct outstanding (nick,type) keys; evict the oldest when exceeded.
export const CTCP_OUTSTANDING_MAX_KEYS = 200;

// How recently the user must have sent a real message to a target for a send
// rejection (404/477/531) to be attributed to that message and surfaced inline.
// Beyond this window the bounce is treated as an automated TAGMSG/typing reply
// and swallowed. Generous — IRC error numerics come back in well under a second.
export const SEND_REJECTION_ATTRIBUTION_MS = 15000;

// The least time between two typing notifications to one target (#1301). The
// typing spec's rule ("any typing notification is not sent within 3 seconds of
// another one for a given target"), and WeeChat's (irc-typing.c).
export const TYPING_MIN_GAP_MS = 3000;
// How long a target's record is kept with nothing owed and nothing said. Past
// it nobody still shows us typing (the spec drops an `active` after 6 s and a
// `paused` after 30 s), so a `done` would have no news and the gap is long over.
export const TYPING_FORGET_MS = 30_000;
export const TYPING_STATES: ReadonlySet<string> = new Set(['active', 'paused', 'done']);

/** What we have told one target about our typing, and what we still owe it. */
export interface TypingOut {
  target: string;
  /** The newest state a client reported and no line has carried yet. */
  wanted: string | null;
  /** The target was last told `active` or `paused`: a `done` has news for it. */
  told: boolean;
  /** When the last notification went, on the send queue's (monotonic) clock. */
  sentAt: number;
  /** Waiting out the gap. */
  gapTimer: ReturnType<typeof setTimeout> | null;
  /** Nothing owed: the record goes when this fires. */
  forgetTimer: ReturnType<typeof setTimeout> | null;
  /** A notification is in the send queue; it carries `wanted` as it goes. */
  queued: boolean;
  /** The state that queued notification was made with, once it has been
   *  made; null again when a message of ours overtook it. */
  sending: string | null;
}

// ERR_NOSUCHNICK (401) is the failure you actually hit first — you kick or
// invite a nick that has since left the network, or you fat-finger it — and it
// is the one numeric in this family that names NO channel, so commandResultError
// can't place it. The only thing that knows which buffer it belongs to is the
// command we just sent, and we sent it: every slash command and member-menu
// action goes out through IrcConnection.raw(), so unlike the client the server
// can read the outgoing line and remember what it aimed at.
//
// What gets remembered is INTENT, not just "a channel command happened": the
// last thing we did that names this nick, and whether it had a channel. That
// distinction is the whole design, because a nick's 401 is ambiguous the moment
// you do two different things with it. Kick fartboy in #chan, then open a query
// and message them: both bounce 401, and only the first belongs in the channel.
// Recording the query send as a channel-less intent — and consuming an intent
// when it is used — is what keeps the second one out of #chan.
//
// A `null` channel therefore is not "nothing to record". It is a positive
// statement that the user's last move on this nick was a direct one, and it has
// to overwrite whatever a channel command left behind.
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
    // KICK <channel>[,<channel>] <user>[,<user>] [:reason] — the reason is
    // never read, so a word in it that happens to be a nick is not a target.
    for (const channel of (parts[1] || '').split(',')) {
      for (const nick of (parts[2] || '').split(',')) add(nick, channel);
    }
  } else if (verb === 'INVITE') {
    // INVITE <nick> <channel> — the operand order is the other way round.
    add(parts[1], parts[2] ?? null);
  } else if (verb === 'MODE') {
    // MODE <channel> <modes> [args…]. Which args are nicks depends on the mode
    // string read against CHANMODES/PREFIX, and we deliberately don't work that
    // out: recording a ban mask or a limit as though it were a nick is inert,
    // because it can only ever match a 401 that names that exact string, and a
    // 401 names a bare nick.
    for (const arg of parts.slice(3)) add(arg, parts[1] ?? null);
  } else if (NICK_ONLY_COMMANDS.has(verb)) {
    // Named the nick with no channel in sight — the superseding case above.
    for (const nick of (parts[1] || '').split(',')) add(nick, null);
  }
  return out;
}

// The user-mode change in an outgoing `MODE <nick> <modes>` line (#1181), past
// an IRCv3 tag block a bouncer client may have put in front of it, or null for
// anything else: a channel MODE or a query (`MODE nick`). A line with a
// parameter is an oper's snomask (`-i+s +cF`), the one user mode that takes
// one; `s` is left out of it, since `+s` replayed without its mask would set a
// different one, and the rest of the line still counts.
export function parseUserModeRequest(line: string): { target: string; modes: string } | null {
  const parsed = /^\s*(?:@\S+\s+)?MODE\s+(\S+)\s+:?([+-]\S*)(\s+\S.*)?$/i.exec(line);
  if (!parsed || isChannelTarget(parsed[1])) return null;
  const modes = parsed[3] ? parsed[2].replace(/s/g, '') : parsed[2];
  return { target: parsed[1], modes };
}

// What a stored user_modes value must look like to be sent: `+g`, `+gR-i`.
export const USER_MODE_STRING = /^(?:[+-][A-Za-z]+)+$/;

// Each `[sign, letter]` in a mode string, in order.
export function userModeEntries(modes: string): Array<['+' | '-', string]> {
  const out: Array<['+' | '-', string]> = [];
  let sign: '+' | '-' = '+';
  for (const ch of modes) {
    if (ch === '+' || ch === '-') sign = ch;
    else if (/[A-Za-z]/.test(ch)) out.push([sign, ch]);
  }
  return out;
}

// Fold a user-mode change into the kept modes, as `+gR-i`, or null when none
// are left. A letter's opposite undoes it, so `-g` after `+g` leaves nothing,
// and `-i` with nothing kept is kept, for a network whose default is +i.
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
