// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { MetadataRecord } from './ircMetadata.js';
import type { ModeChange } from '../../../shared/modes.js';
import { isChannelTarget, CHANNEL_PREFIX_CLASS } from '../../../shared/channels.js';

export interface ChannelMember {
  nick: string;
  modes: string[];
  away: boolean;
  user: string | null;
  host: string | null;
  // Services account: string = logged in, null = logged out (`*`), undefined =
  // unknown (no cap, or seen only in NAMES). Kept distinct so a WHOX backfill
  // can fill unknowns without clobbering fresher data (#508).
  account?: string | null;
}

export interface ChannelState {
  name: string;
  topic: string | null;
  // From 333 or a live TOPIC; topicSetAt is ISO. 332 clears both because the
  // 333 behind it restates them.
  topicSetBy: string | null;
  topicSetAt: string | null;
  members: Map<string, ChannelMember>;
  modes: Set<string>;
  // Values of the set param modes (`l` → '50'), keyed by letter. Never holds
  // `k`: the key lives encrypted in buffers.key (#727).
  modeParams: Map<string, string>;
  // IRCv3 metadata set on the channel itself (#607).
  metadata: MetadataRecord;
  // ISO, from 329.
  createdAt: string | null;
}

// irc-framework's `{mode, param}` plus `kind`, which clients cannot compute.
export type ModeEntry = ModeChange;

export function memberSnapshot(m: ChannelMember): ChannelMember {
  return {
    nick: m.nick,
    modes: m.modes,
    away: !!m.away,
    user: m.user || null,
    host: m.host || null,
    account: m.account,
  };
}

// Logged-out has two wire sentinels: `*` on JOIN/ACCOUNT and `0` on a WHOX 354.
// irc-framework gives `false` for `*` and omits the key when the cap is off.
export function normalizeAccount(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === false || raw === null) return null;
  const s = String(raw).trim();
  if (!s || s === '*' || s === '0') return null;
  return s;
}

export function sameModeParams(
  a: ReadonlyMap<string, string>,
  b: ReadonlyMap<string, string>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [letter, value] of a) if (b.get(letter) !== value) return false;
  return true;
}

// Null means leave the stored key alone: a +k with no value (on-join mode
// burst) or masked as `*` (hidden from non-ops) would otherwise clobber the
// real key and break auto-rejoin.
export function resolveKeyModeChange(
  sign: string,
  param: string | undefined,
): { key: string | null } | null {
  if (sign === '-') return { key: null };
  if (sign === '+' && param && param !== '*') return { key: param };
  return null;
}

// Maps a channel target onto the casing the channel is tracked under, so a
// server relaying a different case (DALnet's registered #Christian) does not
// fork a second buffer (#268).
export function canonicalChannelTarget(
  target: string | undefined,
  channels: Map<string, { name: string }>,
): string | undefined {
  if (!target || !isChannelTarget(target)) return target;
  const known = channels.get(target.toLowerCase());
  return known ? known.name : target;
}

// A "[#chan] …" body prefix, also (#chan), <#chan>, {#chan}, with any channel
// prefix (#724). The captured name is checked against the joined set before use.
const CHANNEL_CONTEXT_PREFIX = new RegExp(
  `^\\s*[[(<{]\\s*([${CHANNEL_PREFIX_CLASS}][^\\])>}\\s]+)\\s*[\\])>}]`,
);

// Services send per-channel notices to a nick (Atheme ENTRYMSG, ChanServ
// welcome) with a +channel-context tag or "[#chan] …" body prefix. They redirect
// only to a joined channel, so a stray one cannot fabricate a buffer; tag wins.
export const CHANNEL_CONTEXT_TAGS = ['+channel-context', '+draft/channel-context'];

// The channel the tag names, joined or not; the ratified tag wins over the draft.
export function channelContextTag(tags: Record<string, string> | undefined): string | null {
  for (const tag of CHANNEL_CONTEXT_TAGS) {
    const name = tags?.[tag];
    if (name && isChannelTarget(name)) return name;
  }
  return null;
}

export function resolveChannelContext(
  tags: Record<string, string> | undefined,
  body: string | undefined,
  channels: Map<string, { name: string }>,
  // The network's CASEMAPPING fold: `#help[en]` and `#help{en}` are one channel
  // under rfc1459.
  fold: (name: string) => string,
): string | null {
  const joinedChannel = (name: string | undefined): string | null => {
    if (!name || !isChannelTarget(name)) return null;
    const folded = fold(name);
    for (const known of channels.values()) {
      if (fold(known.name) === folded) return known.name;
    }
    return null;
  };
  // Each tag is resolved on its own: an empty or unjoined ratified tag does
  // not hide the draft one (#1614).
  const tagged =
    joinedChannel(tags?.['+channel-context']) ?? joinedChannel(tags?.['+draft/channel-context']);
  if (tagged) return tagged;
  const match = typeof body === 'string' ? body.match(CHANNEL_CONTEXT_PREFIX) : null;
  return match ? joinedChannel(match[1]) : null;
}
