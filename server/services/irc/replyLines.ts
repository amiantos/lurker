// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { METADATA_NUMERICS } from '../ircMetadata.js';
import { listModeNumerics } from '../replyRouter.js';
import { unixSecondsToIso } from '../../utils/unixTime.js';
import { isChannelTarget } from '../../../shared/channels.js';

// Numerics we suppress from the server buffer. Everything else is rendered
// verbatim by the 'raw' handler — default-show, so a numeric never silently
// vanishes the way it did under the old curated allowlist (#342). This set is
// only (a) numerics another handler already writes to the *same* server buffer
// (echoing the raw line would duplicate it) and (b) high-volume or
// Lurker-initiated floods. It grows only when we add a new server-buffer
// renderer (a deliberate act), and a miss shows a benign duplicate line, never
// a silent drop. A few lines are dropped outside this set, by who asked or
// who they concern and not by number: the 301 for a message to a peer whose
// presence the DM shows, a WHOIS the profile asked for, and the topic a JOIN
// volunteers (see the 'raw' handler). Note: 005 ISUPPORT is intentionally NOT here — the connect
// burst is part of the authentic server log.
const SERVER_BUFFER_DENIED_NUMERICS = new Set<string>([
  // RPL_LISTSTART/RPL_LIST/RPL_LISTEND — /LIST can be thousands of rows; cached
  // off-wire for the chanlist search (see the 'channel list' handlers).
  '321',
  '323',
  '322',
  // RPL_WHOREPLY/RPL_ENDOFWHO/RPL_WHOSPCRPL — Lurker auto-issues WHO on every
  // join; user-typed /who is rendered from the aggregated 'wholist' event.
  '352',
  '315',
  '354',
  // RPL_NAMREPLY/RPL_ENDOFNAMES — the server sends NAMES on every join; the
  // nicklist is the pretty surface (rebuilt from the parsed 'userlist' event),
  // so the raw per-batch lines are a redundant flood in the server buffer.
  '353',
  '366',
  // RPL_MON* and ERR_MONLISTFULL — MONITOR presence, surfaced by the presence
  // rail, not the buffer. A 734 can name a bouncer client's nick, and that
  // client gets it; the 'raw' handler gives Lurker's own nicks a notice.
  '730',
  '731',
  '732',
  '733',
  '734',
  // RPL_MOTDSTART/RPL_MOTD/RPL_ENDOFMOTD/ERR_NOMOTD — shown as a single block by
  // the 'motd' handler.
  '375',
  '372',
  '376',
  '422',
  // ERR_ERRONEUSNICKNAME/ERR_NICKNAMEINUSE — driven by the fallback ladder and
  // surfaced by the 'nick in use' handler.
  '432',
  '433',
  // RPL_UMODEGMSG — someone our caller ID turned away (#206). Said by the
  // 'unknown command' handler as a toast and a system-buffer line.
  '718',
  // IRCv3 metadata, 760–775 (#607): what Lurker reads lands in state, and the
  // rest acknowledges a SUB. A user's own GET/LIST is echoed by onMetadataLine.
  ...METADATA_NUMERICS,
]);

// The mark on a WHOIS the asker shows itself (`profile` on the WS `raw`
// command): the reply router hands it back with each line of the reply.
export const PROFILE_WHOIS = 'profile-whois';
// The same, sent as `WHOIS nick nick`.
export const PROFILE_WHOIS_REMOTE = 'profile-whois-remote';
export function isProfileWhoisTag(tag: string | null): boolean {
  return tag === PROFILE_WHOIS || tag === PROFILE_WHOIS_REMOTE;
}

// The WHOIS numerics irc-framework reads into its 'whois' event
// (commands/handlers/user.js). Any other line of a WHOIS reply is one an ircd
// added, and is passed on as text.
export const WHOIS_MODELLED_NUMERICS = new Set([
  '276',
  '301',
  '307',
  '310',
  '311',
  '312',
  '313',
  '317',
  '318',
  '319',
  '320',
  '330',
  '335',
  '338',
  '344',
  '378',
  '379',
  '569',
  '671',
]);

// Whether irc-framework reads this WHOIS line into its 'whois' event. Two it
// declines when the text is not the shape it expects: a 378 with no
// `user@host ip`, and a 338 with no host and IP (UnrealIRCd's other use).
export function whoisLineModelled(command: string, params: string[]): boolean {
  if (!WHOIS_MODELLED_NUMERICS.has(command)) return false;
  if (command === '378') return /.*@([^ ]+) ([^ ]+).*$/.test(params[params.length - 1] ?? '');
  if (command === '338') {
    const userHost = params[params.length - 3] || '';
    return !!params[params.length - 2] && !!userHost.substring(userHost.indexOf('@') + 1);
  }
  return true;
}

// True for numerics another handler already surfaces (or that would flood), so
// the 'raw' handler skips them. See SERVER_BUFFER_DENIED_NUMERICS.
export function isServerBufferDeniedNumeric(command: string): boolean {
  return SERVER_BUFFER_DENIED_NUMERICS.has(command);
}

// Format one user from a parsed 'wholist' event into a /who line for the server
// buffer. The event carries parsed fields, not the raw 352 wire line (which we
// denylist to avoid the auto-WHO flood), so we reconstruct a readable line
// here. Returns null for a malformed entry.
export function formatWhoReplyLine(u: Record<string, unknown> | null | undefined): string | null {
  if (!u || !u.nick) return null;
  const nick = String(u.nick);
  const ident = u.ident ? String(u.ident) : '';
  const host = u.hostname ? String(u.hostname) : '';
  const mask =
    ident && host ? ` (${ident}@${host})` : host ? ` (${host})` : ident ? ` (${ident})` : '';
  const server = u.server ? ` ${String(u.server)}` : '';
  const flags = u.away ? ' away' : '';
  const real = u.real_name ? ` — ${String(u.real_name)}` : '';
  const chan = u.channel ? `${String(u.channel)} ` : '';
  return `${chan}${nick}${mask}${server}${flags}${real}`.trim();
}

// Friendly, user-facing messages for channel-join rejections, keyed by the raw
// IRC numeric. irc-framework models 405/471/473/474/475 as 'irc error' events
// (use joinRejectionMessageByTag for those); 476/477 it doesn't map at all and
// they arrive via the 'unknown command' event. Both paths funnel into the same
// client `join-error` toast so the failure shows up on the channel the user
// tried to join (#260).
const JOIN_REJECTION_MESSAGES: Record<string, string> = {
  '405': 'You have joined too many channels.', // ERR_TOOMANYCHANNELS
  '471': 'This channel is full.', // ERR_CHANNELISFULL (+l)
  '473': 'This channel is invite-only.', // ERR_INVITEONLYCHAN (+i)
  '474': 'You are banned from this channel.', // ERR_BANNEDFROMCHAN (+b)
  '475': 'This channel requires a key (password).', // ERR_BADCHANNELKEY (+k)
  '476': 'Bad channel mask.', // ERR_BADCHANMASK
  '477': 'This channel requires a registered nickname.', // ERR_NEEDREGGEDNICK
};

// The subset of join rejections that say something durable about US and this
// channel, rather than about the moment. These are the ones worth cancelling
// an auto-rejoin over — see stopAutojoining for why the others are excluded
// and why acting on one rejection is safe.
export const PERMANENT_JOIN_REJECTION_TAGS = new Set([
  'invite_only_channel', // 473 (+i) — we are not on the invex
  'banned_from_channel', // 474 (+b) — and retrying reads as ban evasion to ops
  'bad_channel_key', // 475 (+k) — the key we hold is wrong; it will stay wrong
]);

// Why each is durable enough to act on, in one line: for 473 the invex is the
// thing that would let us in and we are not on it; for 474 the ban is; for 475
// the stored key is, and MODE -k is what clears it. None of the three resolves
// by waiting, which is exactly what an auto-rejoin does.
export const PERMANENT_JOIN_REJECTION_REASONS: Record<string, string> = {
  invite_only_channel: 'it is invite-only (+i)',
  banned_from_channel: 'you are banned from it (+b)',
  bad_channel_key: 'the saved channel key is wrong (+k)',
};

// irc-framework's 'irc error' event reports a short string tag instead of the
// numeric; map the channel-join rejection tags onto the same messages.
const JOIN_REJECTION_TAGS: Record<string, string> = {
  too_many_channels: JOIN_REJECTION_MESSAGES['405'],
  channel_is_full: JOIN_REJECTION_MESSAGES['471'],
  invite_only_channel: JOIN_REJECTION_MESSAGES['473'],
  banned_from_channel: JOIN_REJECTION_MESSAGES['474'],
  bad_channel_key: JOIN_REJECTION_MESSAGES['475'],
};

export function joinRejectionMessage(numeric: string): string | null {
  return JOIN_REJECTION_MESSAGES[numeric] || null;
}

export function joinRejectionMessageByTag(tag: string): string | null {
  return JOIN_REJECTION_TAGS[tag] || null;
}

// Send rejections (an outgoing PRIVMSG/NOTICE the server refused) differ from
// join rejections: the user is sitting in the buffer they sent to, having
// already seen the message optimistically echoed (ircManager.send). So we
// surface these as an inline error line in that buffer — not a "Couldn't join"
// toast and not the easy-to-miss server buffer (#283). irc-framework models
// ERR_CANNOTSENDTOCHAN (404) and ERR_CANNOTSENDTOUSER (531) as 'irc error'
// events with these tags; the value says which buffer the failure belongs in.
const SEND_REJECTION_TAGS: Record<string, 'channel' | 'nick'> = {
  cannot_send_to_channel: 'channel',
  cannot_send_to_user: 'nick',
};

export function sendRejectionTargetKind(tag: string): 'channel' | 'nick' | null {
  return SEND_REJECTION_TAGS[tag] || null;
}

// Command-result errors: a numeric that reports why a channel COMMAND failed —
// a kick, an invite, a mode change, a topic set. A third bucket alongside the
// two already here, and the one that had nowhere to go: join rejections (#260)
// belong on a channel with no buffer yet, send rejections (#283) belong where
// the refused message was typed, and these belong in the channel the command
// was run in. Until now they fell through to the generic server-buffer line, so
// the user sat in #channel, ran /kick, saw nothing happen, and the reason was
// buried somewhere they weren't looking (#434).
//
// Indexes are into the RAW wire params, params[0] being our own nick. We read
// the line ourselves rather than take irc-framework's parsed 'irc error' event
// because its generic map is not reliable here, verified against 4.x:
//   - ERR_USERNOTINCHANNEL (441) is off by one against its own 443 mapping. It
//     reports OUR nick as `nick` and the target NICK as `channel`, so routing on
//     event.channel would publish into a buffer named after a user.
//   - ERR_USERONCHANNEL (443) carries no `reason` at all.
//   - ERR_KEYSET (467) and ERR_BANLISTFULL (478) it doesn't model, so they never
//     reach an 'irc error' event in the first place.
// The 'raw' handler sees every line with its params intact, which makes one
// table cover all of them.
//
// The message is ours rather than the server's trailing text, for the same
// reason JOIN_REJECTION_MESSAGES exists: several of these numerics send a
// sentence FRAGMENT meant to be prefixed by a param ("is already on channel"),
// which reads as nonsense on its own. Each entry reads whatever else it needs
// out of the params itself and returns null to decline, since what those params
// mean differs per numeric. The server's own line is still logged verbatim to
// the server buffer by the 'raw' handler, so nothing is lost by not quoting it.
type WireParams = readonly (string | undefined)[];
const nonEmpty = (v: string | undefined): v is string => typeof v === 'string' && v.length > 0;
// A single letter, so a server that omits the list-mode param and leaves the
// trailing reason in its place can't be interpolated into the sentence.
const isModeChar = (v: string | undefined): v is string =>
  typeof v === 'string' && /^[a-zA-Z]$/.test(v);

const COMMAND_RESULT_ERRORS: Record<
  string,
  { channel: number; message: (params: WireParams) => string | null }
> = {
  // ERR_CHANOPRIVSNEEDED — <client> <channel> :You're not channel operator
  '482': { channel: 1, message: () => "You're not a channel operator." },
  // ERR_USERNOTINCHANNEL — <client> <nick> <channel> :They aren't on that channel
  '441': {
    channel: 2,
    message: (p) => (nonEmpty(p[1]) ? `${p[1]} isn't on this channel.` : null),
  },
  // ERR_USERONCHANNEL — <client> <nick> <channel> :is already on channel
  '443': {
    channel: 2,
    message: (p) => (nonEmpty(p[1]) ? `${p[1]} is already on this channel.` : null),
  },
  // ERR_KEYSET — <client> <channel> :Channel key already set
  '467': { channel: 1, message: () => 'The channel key is already set.' },
  // ERR_BANLISTFULL — <client> <channel> <char> :Channel list is full. The char
  // is the list that filled up, and it is not always +b: hitting the
  // invite-exception (+I) or quiet (+q) limit gets the same numeric, so naming
  // bans unconditionally would tell the user about the wrong list.
  '478': {
    channel: 1,
    message: (p) =>
      isModeChar(p[2]) ? `The channel's +${p[2]} list is full.` : 'That channel list is full.',
  },
};

// Resolve a raw numeric into the channel it concerns and the line to show
// there, or null if it isn't one of these / the params don't hold up. Callers
// still have to check we're actually JOINED to the channel before publishing:
// a command aimed at a channel you're not in has no buffer to land in, and
// fabricating one would be worse than the server buffer.
export function commandResultError(
  numeric: string,
  params: WireParams,
): { channel: string; text: string } | null {
  const spec = COMMAND_RESULT_ERRORS[numeric];
  if (!spec) return null;
  const channel = params[spec.channel];
  // Guards the 441-shaped case above from the other direction too: if a server
  // ever ships these params in a different order, a non-channel value here
  // fails the test and the line stays in the server buffer.
  if (typeof channel !== 'string' || !isChannelTarget(channel)) return null;
  const text = spec.message(params);
  return text ? { channel, text } : null;
}

// The reply to a TOPIC query as the line to show in its channel, or null for
// any other numeric. Callers check we're in the channel, as above.
//   331 <client> <channel> :No topic is set
//   332 <client> <channel> :<topic>
//   333 <client> <channel> <setter> <ts>, or <channel> <ts> alone on some
//       servers (weechat irc-protocol.c:5275 reads both)
// The setter is a nick or a whole nick!user@host; the nick is what we say.
export function topicReplyLine(
  numeric: string,
  params: WireParams,
  stamp: (at: Date) => string,
): { channel: string; text: string } | null {
  if (numeric !== '331' && numeric !== '332' && numeric !== '333') return null;
  const channel = params[1];
  if (typeof channel !== 'string' || !isChannelTarget(channel)) return null;
  if (numeric === '331') return { channel, text: `No topic is set for ${channel}.` };
  if (numeric === '332') {
    const topic = params[2];
    if (typeof topic !== 'string') return null;
    return topic
      ? { channel, text: `Topic for ${channel}: ${topic}` }
      : { channel, text: `No topic is set for ${channel}.` };
  }
  const rest = params.slice(2).filter((p): p is string => typeof p === 'string' && p !== '');
  const ts = rest.length && /^\d+$/.test(rest[rest.length - 1]) ? rest[rest.length - 1] : null;
  const setter = (ts === null ? rest[0] : rest.length > 1 ? rest[0] : undefined)?.split('!')[0];
  const iso = unixSecondsToIso(ts ?? undefined);
  if (!setter && !iso) return null;
  const parts = [setter ? `Set by ${setter}` : 'Set', iso ? stamp(new Date(iso)) : ''];
  return { channel, text: parts.filter(Boolean).join(' · ') };
}

// A line of a channel's ban, exception, invite-exception or quiet list as the
// line to show in that channel, or null for any other numeric (#315). Callers
// check we're in the channel and that the user asked, as for a topic.
//   367 <client> <channel> <mask> [<setter> [<ts>]]            end 368
//   348 <client> <channel> <mask> [<setter> [<ts>]]            end 349
//   346 <client> <channel> <mask> [<setter> [<ts>]]            end 347
//   728 <client> <channel> <letter> <mask> [<setter> [<ts>]]   end 729
// The shapes modeList.ts reads for the channel modal; a 367 can come with the
// mask alone. Which numerics are a list's is the router's table
// (listModeNumerics): a list it cannot track has no asker, and is not said.
// An end's text is what to say when the list had nothing in it.
const MODE_LIST_WORDS: Record<string, { one: string; none: string }> = {
  b: { one: 'Ban', none: 'No bans are set' },
  e: { one: 'Ban exception', none: 'No ban exceptions are set' },
  I: { one: 'Invite exception', none: 'No invite exceptions are set' },
  q: { one: 'Quiet', none: 'No quiets are set' },
};

export function modeListReplyLine(
  numeric: string,
  params: WireParams,
  stamp: (at: Date) => string,
): { channel: string; end: boolean; text: string } | null {
  for (const [letter, words] of Object.entries(MODE_LIST_WORDS)) {
    const numerics = listModeNumerics(letter);
    if (!numerics || (numeric !== numerics.item && numeric !== numerics.end)) continue;
    const channel = params[1];
    if (typeof channel !== 'string' || !isChannelTarget(channel)) return null;
    if (numeric === numerics.end) {
      return { channel, end: true, text: `${words.none} on ${channel}.` };
    }
    const at = numeric === '728' ? 3 : 2;
    const mask = params[at];
    if (typeof mask !== 'string' || !mask) return null;
    const setter = params[at + 1];
    const iso = unixSecondsToIso(params[at + 2]);
    const parts = [
      `${words.one}: ${mask}`,
      typeof setter === 'string' && setter ? `set by ${setter.split('!')[0]}` : '',
      iso ? stamp(new Date(iso)) : '',
    ];
    return { channel, end: false, text: parts.filter(Boolean).join(' · ') };
  }
  return null;
}

// True for numerics commandResultError owns, keyed by the tag irc-framework
// reports on its 'irc error' event. The routing itself happens on the raw line;
// this exists so the same error doesn't ALSO get written to the server buffer as
// a tag line. That line was always a duplicate of the raw one the 'raw' handler
// logs — routed or not — so suppressing it is not conditional on the routing
// having found a buffer.
const COMMAND_RESULT_ERROR_TAGS = new Set<string>([
  'chanop_privs_needed', // 482
  'user_not_in_channel', // 441
  'user_on_channel', // 443
]);

export function isCommandResultErrorTag(tag: string): boolean {
  return COMMAND_RESULT_ERROR_TAGS.has(tag);
}

// ERR_NEEDREGGEDNICK (477) is overloaded: a server sends it both to refuse a
// JOIN (the channel requires a registered nick, +R) and to refuse a PRIVMSG to
// a channel you are already in (you must identify to speak). irc-framework
// doesn't model 477 at all, so both arrive via the 'unknown command' event with
// no way to tell them apart from the numeric alone. The reliable signal is
// whether we're currently in the channel — if we are, it cannot be a join
// failure, so it's a speak rejection and belongs inline in that channel rather
// than as a misleading "Couldn't join" toast (#283).
export function isOverloadedSpeakRejection(numeric: string, joinedToChannel: boolean): boolean {
  return numeric === '477' && joinedToChannel;
}

// User-facing line for a refused outgoing message. The buffer it lands in makes
// the target obvious, so we lead with the server's own reason (which usually
// names the requirement, e.g. "you need to be identified to a registered
// account to speak") and fall back to a generic hint when the server omits one.
export function sendRejectionText(reason: string | null | undefined): string {
  const r = (reason || '').trim();
  return r
    ? `Message not delivered — ${r}`
    : 'Message not delivered — the server rejected it (you may need to register or identify your nick).';
}

// Why a DM was refused by a user mode (#206), in the words sendRejectionText
// wraps — undefined for a numeric that isn't one. 716 and 494 send a sentence
// fragment ("is in +g mode and must manually allow you…"), so theirs is ours;
// 486 is a whole sentence on solanum and bahamut alike, so it stays the
// server's (and null falls back to the register-or-identify default).
export function dmRefusalReason(
  command: string,
  target: string,
  reason: string | null,
): string | null | undefined {
  switch (command) {
    case '716': // ERR_TARGUMODEG: they have caller ID on (+g, or +G)
      return `${target} has caller ID on and hasn't accepted you.`;
    case '494': // ERR_OWNMODE: we're +g, and they can't be added to answer us
      return `you have caller ID on and your accept list is full, so ${target} couldn't be added to answer you.`;
    case '486': // ERR_NONONREG: they're +R and we aren't identified
      return reason;
    default:
      return undefined;
  }
}

// Who an RPL_UMODEGMSG (718) says tried to message us. solanum, ratbox and
// InspIRCd send `<me> <nick> <user@host> :…`; hybrid packs the two as
// `<me> <nick[user@host]> :…` (doc/features/modeg.txt in solanum).
export function parseCallerIdNotice(
  params: string[],
): { nick: string; userhost: string | null } | null {
  if (params.length >= 4 && params[1]) return { nick: params[1], userhost: params[2] || null };
  // Greedy to the LAST bracket pair: a nick may hold brackets itself (foo[m]).
  const packed = /^(\S+)\[([^[\]\s]+)\]$/.exec(params[1] ?? '');
  if (packed) return { nick: packed[1], userhost: packed[2] };
  return params[1] ? { nick: params[1], userhost: null } : null;
}

// Render an unhandled server numeric into a single server-buffer line. Only
// 3-digit numerics are surfaced (the catch-all should stay quiet on stray
// command words); the first param is always the recipient nick and is dropped,
// and the remaining params — where the human-readable content lives — are
// joined. Returns null for non-numerics and empty bodies.
export function formatUnknownNumeric(
  msg: { command?: string; params?: string[] } | null | undefined,
): string | null {
  if (!msg) return null;
  const command = (msg.command || '').toString();
  if (!/^\d{3}$/.test(command)) return null;
  const params = msg.params || [];
  const body = params
    .slice(1)
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
    .join(' ')
    .trim();
  return body || null;
}
