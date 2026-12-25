// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { METADATA_NUMERICS } from './ircMetadata.js';
import { listModeNumerics } from './replyRouter.js';
import { unixSecondsToIso } from '../../utils/unixTime.js';
import { isChannelTarget } from '../../../shared/channels.js';

// Numerics kept out of the server buffer; the 'raw' handler shows every other
// one verbatim (#342). Only numerics another handler already writes there, and
// high-volume or Lurker-initiated floods. 005 ISUPPORT is shown. The 'raw'
// handler also drops a few lines by who asked or whom they concern, not by
// number: a 301 for a DM peer, a profile's WHOIS, the topic a JOIN volunteers.
const SERVER_BUFFER_DENIED_NUMERICS = new Set<string>([
  // RPL_LISTSTART/RPL_LIST/RPL_LISTEND: cached for the chanlist search.
  '321',
  '323',
  '322',
  // RPL_WHOREPLY/RPL_ENDOFWHO/RPL_WHOSPCRPL: WHO is auto-issued on every join;
  // a typed /who is rendered from the 'wholist' event.
  '352',
  '315',
  '354',
  // RPL_NAMREPLY/RPL_ENDOFNAMES: sent on every join; the nicklist shows it.
  '353',
  '366',
  // RPL_MON* and ERR_MONLISTFULL: MONITOR presence. A 734 can name a bouncer
  // client's nick, and that client gets it; the 'raw' handler gives Lurker's
  // own nicks a notice.
  '730',
  '731',
  '732',
  '733',
  '734',
  // RPL_MOTDSTART/RPL_MOTD/RPL_ENDOFMOTD/ERR_NOMOTD: shown as one block by the
  // 'motd' handler.
  '375',
  '372',
  '376',
  '422',
  // ERR_ERRONEUSNICKNAME/ERR_NICKNAMEINUSE: the 'nick in use' handler.
  '432',
  '433',
  // RPL_UMODEGMSG: someone caller ID turned away (#206); the 'unknown command'
  // handler reports it.
  '718',
  // IRCv3 metadata, 760–775 (#607). A user's own GET/LIST is echoed by
  // onMetadataLine.
  ...METADATA_NUMERICS,
]);

// Reply-router tag for a WHOIS the asker shows itself (`profile` on the WS
// `raw` command).
export const PROFILE_WHOIS = 'profile-whois';
// The same, sent as `WHOIS nick nick`.
export const PROFILE_WHOIS_REMOTE = 'profile-whois-remote';
export function isProfileWhoisTag(tag: string | null): boolean {
  return tag === PROFILE_WHOIS || tag === PROFILE_WHOIS_REMOTE;
}

// The WHOIS numerics irc-framework reads into its 'whois' event
// (commands/handlers/user.js). Any other WHOIS line is passed on as text.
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

// irc-framework declines two of them when the shape is off: a 378 with no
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

export function isServerBufferDeniedNumeric(command: string): boolean {
  return SERVER_BUFFER_DENIED_NUMERICS.has(command);
}

// A /who line for the server buffer from one 'wholist' user; null for a
// malformed entry.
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

// Join rejections by numeric (#260). irc-framework reports 405/471/473/474/475
// as tagged 'irc error' events; 476/477 arrive via 'unknown command'.
const JOIN_REJECTION_MESSAGES: Record<string, string> = {
  '405': 'You have joined too many channels.', // ERR_TOOMANYCHANNELS
  '471': 'This channel is full.', // ERR_CHANNELISFULL (+l)
  '473': 'This channel is invite-only.', // ERR_INVITEONLYCHAN (+i)
  '474': 'You are banned from this channel.', // ERR_BANNEDFROMCHAN (+b)
  '475': 'This channel requires a key (password).', // ERR_BADCHANNELKEY (+k)
  '476': 'Bad channel mask.', // ERR_BADCHANMASK
  '477': 'This channel requires a registered nickname.', // ERR_NEEDREGGEDNICK
};

// Join rejections that waiting does not resolve: these cancel an auto-rejoin.
export const PERMANENT_JOIN_REJECTION_TAGS = new Set([
  'invite_only_channel', // 473 (+i)
  'banned_from_channel', // 474 (+b): retrying reads as ban evasion to ops
  'bad_channel_key', // 475 (+k)
]);

export const PERMANENT_JOIN_REJECTION_REASONS: Record<string, string> = {
  invite_only_channel: 'it is invite-only (+i)',
  banned_from_channel: 'you are banned from it (+b)',
  bad_channel_key: 'the saved channel key is wrong (+k)',
};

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

// A refused PRIVMSG/NOTICE is shown inline in the buffer it was sent to (#283).
// irc-framework's tags for ERR_CANNOTSENDTOCHAN (404) and ERR_CANNOTSENDTOUSER
// (531); the value is which kind of buffer that is.
const SEND_REJECTION_TAGS: Record<string, 'channel' | 'nick'> = {
  cannot_send_to_channel: 'channel',
  cannot_send_to_user: 'nick',
};

export function sendRejectionTargetKind(tag: string): 'channel' | 'nick' | null {
  return SEND_REJECTION_TAGS[tag] || null;
}

// Why a channel command (kick, invite, mode, topic) failed, shown in the
// channel it was run in (#434). Indexes are into the raw wire params, params[0]
// being the client's own nick.
// Read from the raw line because irc-framework 4.x's 'irc error' event reports
// the target nick as the channel on 441, carries no reason on 443, and does not
// model 467/478.
// The text is not the server's: several of these send a sentence fragment.
type WireParams = readonly (string | undefined)[];
const nonEmpty = (v: string | undefined): v is string => typeof v === 'string' && v.length > 0;
// A single letter: a server that omits the list-mode param leaves the trailing
// reason in its place.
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
  // is the list that filled, and +I and +q limits send the same numeric.
  '478': {
    channel: 1,
    message: (p) =>
      isModeChar(p[2]) ? `The channel's +${p[2]} list is full.` : 'That channel list is full.',
  },
};

// Null for any other numeric or malformed params. Callers check the channel is
// joined before publishing, so no buffer is created for it.
export function commandResultError(
  numeric: string,
  params: WireParams,
): { channel: string; text: string } | null {
  const spec = COMMAND_RESULT_ERRORS[numeric];
  if (!spec) return null;
  const channel = params[spec.channel];
  // A server with a different param order leaves the line in the server buffer.
  if (typeof channel !== 'string' || !isChannelTarget(channel)) return null;
  const text = spec.message(params);
  return text ? { channel, text } : null;
}

// A TOPIC reply as its channel line; null for any other numeric.
//   331 <client> <channel> :No topic is set
//   332 <client> <channel> :<topic>
//   333 <client> <channel> <setter> <ts>, or <channel> <ts> alone on some
//       servers (weechat irc-protocol.c:5275 reads both)
// The setter is a nick or a whole nick!user@host.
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

// A ban, exception, invite-exception or quiet list line as its channel line;
// null for any other numeric (#315).
//   367 <client> <channel> <mask> [<setter> [<ts>]]            end 368
//   348 <client> <channel> <mask> [<setter> [<ts>]]            end 349
//   346 <client> <channel> <mask> [<setter> [<ts>]]            end 347
//   728 <client> <channel> <letter> <mask> [<setter> [<ts>]]   end 729
// An end's text is for a list that had nothing in it.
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

// irc-framework's 'irc error' tags for numerics commandResultError handles from
// the raw line; the tag line would duplicate it in the server buffer.
const COMMAND_RESULT_ERROR_TAGS = new Set<string>([
  'chanop_privs_needed', // 482
  'user_not_in_channel', // 441
  'user_on_channel', // 443
]);

export function isCommandResultErrorTag(tag: string): boolean {
  return COMMAND_RESULT_ERROR_TAGS.has(tag);
}

// ERR_NEEDREGGEDNICK (477) refuses both a JOIN (+R) and a PRIVMSG to a channel
// already joined. In a joined channel it can only be the latter (#283).
export function isOverloadedSpeakRejection(numeric: string, joinedToChannel: boolean): boolean {
  return numeric === '477' && joinedToChannel;
}

export function sendRejectionText(reason: string | null | undefined): string {
  const r = (reason || '').trim();
  return r
    ? `Message not delivered — ${r}`
    : 'Message not delivered — the server rejected it (you may need to register or identify your nick).';
}

// Why a user mode refused a DM (#206); undefined for any other numeric. 716
// and 494 send a sentence fragment, so the text is replaced; 486 is a whole
// sentence on solanum and bahamut, so the server's stays (null if it sent none).
export function dmRefusalReason(
  command: string,
  target: string,
  reason: string | null,
): string | null | undefined {
  switch (command) {
    case '716': // ERR_TARGUMODEG: they have caller ID on (+g, or +G)
      return `${target} has caller ID on and hasn't accepted you.`;
    case '494': // ERR_OWNMODE: the sender is +g, and they can't be added to answer
      return `you have caller ID on and your accept list is full, so ${target} couldn't be added to answer you.`;
    case '486': // ERR_NONONREG: they're +R and the sender isn't identified
      return reason;
    default:
      return undefined;
  }
}

// The sender an RPL_UMODEGMSG (718) names. solanum, ratbox and InspIRCd send
// `<me> <nick> <user@host> :…`; hybrid packs the two as
// `<me> <nick[user@host]> :…` (doc/features/modeg.txt in solanum).
export function parseCallerIdNotice(
  params: string[],
): { nick: string; userhost: string | null } | null {
  if (params.length >= 4 && params[1]) return { nick: params[1], userhost: params[2] || null };
  // Greedy to the last bracket pair: a nick may hold brackets itself (foo[m]).
  const packed = /^(\S+)\[([^[\]\s]+)\]$/.exec(params[1] ?? '');
  if (packed) return { nick: packed[1], userhost: packed[2] };
  return params[1] ? { nick: params[1], userhost: null } : null;
}

// An unhandled numeric as a server-buffer line: the params after the recipient
// nick. Null for a non-numeric or an empty body.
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
