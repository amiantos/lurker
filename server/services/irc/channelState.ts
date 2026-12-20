// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { MetadataRecord } from '../ircMetadata.js';
import type { ModeChange } from '../../../shared/modes.js';
import { isChannelTarget, CHANNEL_PREFIX_CLASS } from '../../../shared/channels.js';

export interface ChannelMember {
  nick: string;
  modes: string[];
  away: boolean;
  user: string | null;
  host: string | null;
  // Services account, from extended-join / account-notify. Three states:
  // a string = logged in as that account; null = server told us they're logged
  // out (the `*` sentinel); undefined = we never learned (no cap, or they were
  // already here when we joined — NAMES carries no account). Unknown and
  // logged-out both render as nothing today, but keeping them distinct is what
  // lets a future WHOX backfill (#508 follow-up) write a correct merge rule
  // instead of clobbering fresher data — see irssi's nickrec->account guard.
  account?: string | null;
}

export interface ChannelState {
  name: string;
  topic: string | null;
  // Who set the topic and when (ISO), from 333 or a live TOPIC. Null until the
  // server says; 332 clears them because the 333 behind it restates both.
  topicSetBy: string | null;
  topicSetAt: string | null;
  members: Map<string, ChannelMember>;
  modes: Set<string>;
  // Values of the set param modes (`l` → '50'), keyed by letter. NEVER `k`:
  // the key lives encrypted in buffers.key, so channel state (snapshot,
  // channel-modes) never carries it (#727). The MODE row that set it does
  // show it, as every IRC client does to everyone in the channel.
  modeParams: Map<string, string>;
  // IRCv3 metadata set on the channel itself (#607): display-name, avatar.
  metadata: MetadataRecord;
  // Channel creation time (ISO), from 329.
  createdAt: string | null;
}

// irc-framework hands us `{mode, param}`; we add `kind` before publishing (see
// the `mode` handler), so the stored row carries the classification the clients
// can't compute for themselves.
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

// Normalize a services account off the wire into ChannelMember.account's
// tristate. There are TWO logged-out sentinels: `*` on JOIN/ACCOUNT, and `0` on
// a WHOX 354 reply — normalize both here, at the parse boundary, so exactly one
// representation reaches the member map. irc-framework hands us `false` for `*`
// on the events it parses, and omits the key entirely when the cap is off.
export function normalizeAccount(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined; // cap not enabled — we know nothing
  if (raw === false || raw === null) return null; // framework's `*` sentinel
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

// Decide how a channel +k / -k MODE change should update the persisted key.
// Returns null for "leave the stored key alone" — the two cases that must NOT
// touch it are (a) a +k echoed WITHOUT its value (common in the on-join mode
// burst) and (b) a masked +k where the server sends the key as `*` to hide it
// from non-ops. Either would otherwise clobber the real key we stored at join
// time, so the channel would fail to auto-rejoin on the next reconnect. -k
// clears; +k with a real value sets. Pure + exported so the guard is unit-tested.
export function resolveKeyModeChange(
  sign: string,
  param: string | undefined,
): { key: string | null } | null {
  if (sign === '-') return { key: null };
  if (sign === '+' && param && param !== '*') return { key: param };
  return null;
}

// Resolve a published event's channel target to the case we know the channel
// by. IRC channels are case-insensitive, so an event the server relays with a
// different case (DALnet's registered #Christian vs. the #christian you joined)
// must map onto the same buffer instead of forking a new one (#268). Returns
// the input unchanged for non-channel targets and channels we don't track.
export function canonicalChannelTarget(
  target: string | undefined,
  channels: Map<string, { name: string }>,
): string | undefined {
  if (!target || !isChannelTarget(target)) return target;
  const known = channels.get(target.toLowerCase());
  return known ? known.name : target;
}

// Matches a conventional "[#chan] …" channel-context body prefix, also tolerating
// (#chan), <#chan>, {#chan}. Accepts every channel prefix (#724) — it used to be
// restricted to `#` "to match Lurker's routing, which treats only `#` as a
// channel", which is the misclassification that has since been fixed. Widening
// is safe here for the reason the old comment already gave: the captured name is
// validated against the JOINED set before use, so a bracketed `[+nope]` in an
// ordinary notice still resolves to nothing.
const CHANNEL_CONTEXT_PREFIX = new RegExp(
  `^\\s*[[(<{]\\s*([${CHANNEL_PREFIX_CLASS}][^\\])>}\\s]+)\\s*[\\])>}]`,
);

// A nick-addressed NOTICE sometimes belongs in a channel rather than a DM with
// the sender: services announce per-channel info to your nick (Atheme ENTRYMSG,
// ChanServ welcome) either via the IRCv3 +channel-context client tag or a
// conventional "[#chan] …" body prefix. Mirrors weechat's notice_welcome_redirect
// and irssi's notice_channel_context: redirect to the referenced channel, but ONLY
// when it's a channel we're currently JOINED to (so a stray tag/prefix can't
// fabricate a buffer), returning its canonical (joined) casing. Every channel
// prefix qualifies since #724 — membership, not the prefix set, is the gate. The tag wins over
// the body prefix. Returns null when there's no usable, joined-channel context.
export const CHANNEL_CONTEXT_TAGS = ['+channel-context', '+draft/channel-context'];

// The channel a line's +channel-context tag names, joined or not: the ratified
// name, else the draft one. Null with neither, or with no channel named.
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
  // The network's own fold of a name (CASEMAPPING): `#help[en]` and `#help{en}`
  // are one channel under rfc1459.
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
  // The ratified name, then the draft one that older senders still use
  // (#1614). Each on its own: one that is empty, or names a channel we are not
  // in, does not hide the other.
  const tagged =
    joinedChannel(tags?.['+channel-context']) ?? joinedChannel(tags?.['+draft/channel-context']);
  if (tagged) return tagged;
  const match = typeof body === 'string' ? body.match(CHANNEL_CONTEXT_PREFIX) : null;
  return match ? joinedChannel(match[1]) : null;
}
