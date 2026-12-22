// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Times, tags and msgids on the lines sent to a client.

import { messageTags } from '../irc/events.js';
import { findUserById } from '../../db/users.js';
import { isNodeMode } from '../../utils/edition.js';
import { configuredBaseUrl } from '../../utils/publicOrigin.js';
import { resolveUploader } from '../uploadProviders/resolve.js';
import { isChannelTarget } from '../../../shared/channels.js';

export function toIrcTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

// IRCv3 server-time layout used by CHATHISTORY `timestamp=` selectors:
// exactly `YYYY-MM-DDThh:mm:ss.sssZ` (millisecond precision, literal Z).
export function isValidServerTime(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(s) && !Number.isNaN(serverTimeMs(s));
}

// The time a `YYYY-MM-DDThh:mm:ss…Z` string names, or NaN. Date.parse rolls an
// impossible date over (2023-02-30 reads as March 2), so the result has to print
// back as the same date and time.
export function serverTimeMs(s: string): number {
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) return NaN;
  return new Date(ms).toISOString().slice(0, 19) === s.slice(0, 19) ? ms : NaN;
}

// A CHATHISTORY selector: `*` (LATEST only) or `timestamp=<iso>`. We advertise
// MSGREFTYPES=timestamp only, as soju does (its msgid support is a TODO). History
// lines carry the network's msgid (networkMsgid), but not every message has one,
// and resolving `msgid=` is #641. Timestamp works off any line's @time.
export type ChatBound = { star: true } | { iso: string };

// soju.im/FILEHOST: where this account's IRC clients upload a file
// (routes/filehost.ts), or null when there's nowhere to send them. goguma and
// gamja read it on a bound connection and halloy on an unbound one, so both
// bursts carry it, spelled exactly: goguma and halloy match it case-sensitively.
// It needs an https PUBLIC_BASE_URL, which a client on a TLS connection must
// insist on, and which is the only origin the bouncer can know without an HTTP
// request to read one from. Not on a hosted cell, which doesn't mount the route,
// nor for an account with no usable uploader, whose uploads would only fail.
export function filehostToken(userId: number): string | null {
  if (isNodeMode()) return null;
  let url: URL;
  try {
    url = new URL(configuredBaseUrl());
  } catch {
    return null;
  }
  // An https origin, maybe with a path, and nothing a path can't follow.
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    return null;
  }
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  const user = findUserById(userId);
  if (!user) return null;
  try {
    resolveUploader({ userId, isAdmin: user.role === 'admin', requestedId: null });
  } catch {
    return null;
  }
  return `soju.im/FILEHOST=${base}/api/filehost`;
}

// How long an echo registered for a line that never went out, and was never
// reported dropped, is remembered (see registerEcho).
export const UNSENT_ECHO_TTL_MS = 10 * 60_000;

export function isChannelName(target: string): boolean {
  return isChannelTarget(target);
}

// IRCv3 message-tag value escaping (space→\s, ;→\:, \→\\, CR→\r, LF→\n). Used
// to encode a network's `key=value;…` attribute list for BOUNCER NETWORK.
export function escapeTagValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\:')
    .replace(/ /g, '\\s')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

// The inverse, for a value a client sent: `\X` for any other X is X, and a
// trailing lone backslash is dropped (message-tags spec).
export function unescapeTagValue(value: string): string {
  const escapes: Record<string, string> = { ':': ';', s: ' ', '\\': '\\', r: '\r', n: '\n' };
  return value.replace(/\\(.?)/gs, (_m, c: string) => escapes[c] ?? c);
}

// A client's `+`-tags (ParsedClientLine.clientTags) by name, values unescaped.
export function clientTagMap(clientTags: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const tag of clientTags.split(';')) {
    const eq = tag.indexOf('=');
    if (eq === -1) tags.set(tag, '');
    else tags.set(tag.slice(0, eq), unescapeTagValue(tag.slice(eq + 1)));
  }
  return tags;
}

// The msgid a client's `+reply` (or `+draft/reply`) names, the ratified name first.
export function clientReplyMsgid(clientTags: string): string | undefined {
  const tags = clientTagMap(clientTags);
  return tags.get('+reply') || tags.get('+draft/reply') || undefined;
}

// The msgid a line built from a stored message carries: the network's own
// (#450), the one a client saw on that message live, or none. The chathistory
// spec wants the msgid "as originally sent by the IRC server", and soju and ZNC
// replay the network's or none. A Lurker id would be a second id for the same
// message, which clients can't match. A decrypted E2E message gets none: its
// msgid names the ciphertext line, which a client already got live under it.
export function networkMsgid(message: { msgid?: unknown; e2e?: unknown }): string | undefined {
  if (message.e2e) return undefined;
  return typeof message.msgid === 'string' && message.msgid !== '' ? message.msgid : undefined;
}

// The tag block for a replayed line (formatTags). `clientTags` are client-only
// tags (`+reply`, `+draft/react`), which need message-tags.
export interface ReplayTags {
  time?: string;
  msgid?: string;
  batchRef?: string;
  clientTags?: Array<[string, string]>;
}

// A reply's tags as a line replayed from history carries them (#991): both
// names, as halloy and goguma send them and Lurker reads them — `+reply` is the
// ratified one, `+draft/reply` what older clients still read.
// Both names of the tag, as senders write it while clients read one or the
// other (#1614).
export function channelContextTags(channel: string): Array<[string, string]> {
  return [
    ['+channel-context', channel],
    ['+draft/channel-context', channel],
  ];
}

export function replyTags(msgid: string): Array<[string, string]> {
  return [
    ['+draft/reply', msgid],
    ['+reply', msgid],
  ];
}

// The vendor and relay tags kept with a line (chat.message_tags), as tag
// pairs. Through the filter that kept them: a row's JSON is not trusted to
// hold only names a tag block can carry.
export function storedTags(tags: unknown): Array<[string, string]> {
  if (!tags || typeof tags !== 'object') return [];
  const kept = messageTags(tags as Record<string, string>) ?? {};
  return Object.entries(kept).filter(([, value]) => typeof value === 'string');
}
