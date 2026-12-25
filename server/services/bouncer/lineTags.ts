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

// The IRCv3 server-time layout CHATHISTORY `timestamp=` takes: millisecond
// precision, literal Z.
export function isValidServerTime(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(s) && !Number.isNaN(serverTimeMs(s));
}

// NaN if invalid. Date.parse rolls an impossible date over (2023-02-30 reads as
// March 2), so the result has to print back as the same date and time.
export function serverTimeMs(s: string): number {
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) return NaN;
  return new Date(ms).toISOString().slice(0, 19) === s.slice(0, 19) ? ms : NaN;
}

// A CHATHISTORY selector: `*` (LATEST only) or `timestamp=<iso>`. MSGREFTYPES is
// timestamp only, as in soju; `msgid=` is #641.
export type ChatBound = { star: true } | { iso: string };

// soju.im/FILEHOST. Sent bound and unbound (halloy reads it unbound); clients
// match the name case-sensitively. Needs an https PUBLIC_BASE_URL: a client on
// a TLS connection must insist on https, and it is the only origin known
// without an HTTP request. A hosted cell doesn't mount the route,
// and an account with no usable uploader gets none: its uploads would only fail.
export function filehostToken(userId: number): string | null {
  if (isNodeMode()) return null;
  let url: URL;
  try {
    url = new URL(configuredBaseUrl());
  } catch {
    return null;
  }
  // `/api/filehost` is appended, so no credentials, query or fragment.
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
// reported dropped, is remembered.
export const UNSENT_ECHO_TTL_MS = 10 * 60_000;

export function isChannelName(target: string): boolean {
  return isChannelTarget(target);
}

// IRCv3 message-tag value escaping.
export function escapeTagValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\:')
    .replace(/ /g, '\\s')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

// An unknown `\X` is X, and a trailing lone backslash is dropped (message-tags
// spec).
export function unescapeTagValue(value: string): string {
  const escapes: Record<string, string> = { ':': ';', s: ' ', '\\': '\\', r: '\r', n: '\n' };
  return value.replace(/\\(.?)/gs, (_m, c: string) => escapes[c] ?? c);
}

export function clientTagMap(clientTags: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const tag of clientTags.split(';')) {
    const eq = tag.indexOf('=');
    if (eq === -1) tags.set(tag, '');
    else tags.set(tag.slice(0, eq), unescapeTagValue(tag.slice(eq + 1)));
  }
  return tags;
}

export function clientReplyMsgid(clientTags: string): string | undefined {
  const tags = clientTagMap(clientTags);
  return tags.get('+reply') || tags.get('+draft/reply') || undefined;
}

// The network's msgid (#450) or none, never a Lurker id: chathistory wants the
// msgid "as originally sent by the IRC server", and clients can't match a second
// id. A decrypted E2E message gets none: its msgid names the ciphertext line.
export function networkMsgid(message: { msgid?: unknown; e2e?: unknown }): string | undefined {
  if (message.e2e) return undefined;
  return typeof message.msgid === 'string' && message.msgid !== '' ? message.msgid : undefined;
}

// `clientTags` are client-only tags, which need message-tags.
export interface ReplayTags {
  time?: string;
  msgid?: string;
  batchRef?: string;
  clientTags?: Array<[string, string]>;
}

// Both names, as senders write them: clients read one or the other (#1614).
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

// Filtered again: a row's JSON is not trusted to hold only names a tag block
// can carry.
export function storedTags(tags: unknown): Array<[string, string]> {
  if (!tags || typeof tags !== 'object') return [];
  const kept = messageTags(tags as Record<string, string>) ?? {};
  return Object.entries(kept).filter(([, value]) => typeof value === 'string');
}
