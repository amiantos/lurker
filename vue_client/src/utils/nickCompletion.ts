// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { isChannelTarget } from '../../../shared/channels.js';

// Candidates for Tab completion and the @ NickPicker: recent speakers, then
// members alphabetically, own nick last (#1496; as WeeChat, HexChat, Quassel).
// Speakers are filtered by membership whenever the buffer is a channel, even
// with an empty member list: before NAMES arrives they may have left (#1292).

interface MemberObject {
  nick?: string;
  user?: string | null;
  host?: string | null;
}

type Member = string | MemberObject;

interface SpeakerEntry {
  nick: string;
  lastTime: number;
}

interface BufferForCompletion {
  target?: string;
  members?: Member[];
  speakers?: Record<string, SpeakerEntry>;
}

export interface NickCandidate {
  nick: string;
  recent: boolean;
  // The display name the match was made on (#607). The nick is what gets inserted.
  displayName?: string;
}

// A display name matches by the start of any word: `root` finds "Brad Root".
function matches(lower: string, nick: string, displayName: string | null): boolean {
  if (nick.toLowerCase().startsWith(lower)) return true;
  if (!displayName) return false;
  const name = displayName.toLowerCase();
  if (name.startsWith(lower)) return true;
  return name.split(/\s+/).some((word) => word.startsWith(lower));
}

export function buildNickCandidates(
  buf: BufferForCompletion | null | undefined,
  selfNick: string | null | undefined,
  prefix: string | null | undefined,
  isIgnored?: ((nick: string, userhost: string | null) => boolean) | null,
  displayNameOf?: ((nick: string) => string | null) | null,
  // The network's case fold, used only to recognise the own nick: under
  // rfc1459 `foo[m]` and `foo{m}` are one nick.
  fold?: ((name: string) => string) | null,
): NickCandidate[] {
  if (!buf) return [];
  const lower = (prefix || '').toLowerCase();
  const seen = new Set<string>();
  const foldName = fold ?? ((name: string) => name.toLowerCase());
  const selfKey = selfNick ? foldName(selfNick) : null;
  const isSelf = (nick: string) => selfKey !== null && foldName(nick) === selfKey;
  const nameOf = (nick: string) => displayNameOf?.(nick) ?? null;

  const memberNames = (buf.members || [])
    .map((m) => (typeof m === 'string' ? m : m.nick))
    .filter((n): n is string => !!n);
  const memberLcSet = new Set(memberNames.map((n) => n.toLowerCase()));
  const filterSpeakersByMembership = isChannelTarget(buf.target);
  const memberByLc = new Map<string, Member>();
  for (const m of buf.members || []) {
    const nick = typeof m === 'string' ? m : m?.nick;
    if (nick) memberByLc.set(nick.toLowerCase(), m);
  }

  function memberUserhost(nick: string): string | null {
    const m = memberByLc.get(nick.toLowerCase());
    if (!m || typeof m !== 'object' || !m.user || !m.host) return null;
    return `${nick}!${m.user}@${m.host}`;
  }

  const out: NickCandidate[] = [];

  const speakers = Object.values(buf.speakers || {}).toSorted((a, b) => b.lastTime - a.lastTime);
  for (const s of speakers) {
    const lc = s.nick.toLowerCase();
    if (seen.has(lc) || isSelf(s.nick)) continue;
    const name = nameOf(s.nick);
    if (!matches(lower, s.nick, name)) continue;
    if (filterSpeakersByMembership && !memberLcSet.has(lc)) continue;
    if (isIgnored && isIgnored(s.nick, memberUserhost(s.nick))) continue;
    seen.add(lc);
    out.push({ nick: s.nick, recent: true, ...(name ? { displayName: name } : {}) });
  }

  const sortedMembers = memberNames.toSorted((a, b) => a.localeCompare(b));
  for (const n of sortedMembers) {
    const lc = n.toLowerCase();
    if (seen.has(lc) || isSelf(n)) continue;
    const name = nameOf(n);
    if (!matches(lower, n, name)) continue;
    if (isIgnored && isIgnored(n, memberUserhost(n))) continue;
    seen.add(lc);
    out.push({ nick: n, recent: false, ...(name ? { displayName: name } : {}) });
  }

  // Own nick: in a channel only while a member; always in a DM, which has no
  // member list; never in a server buffer.
  const self =
    memberNames.find(isSelf) ??
    (selfNick && !filterSpeakersByMembership && !buf.target?.startsWith(':') ? selfNick : null);
  if (self) {
    const name = nameOf(self);
    if (matches(lower, self, name)) {
      out.push({ nick: self, recent: false, ...(name ? { displayName: name } : {}) });
    }
  }

  return out;
}
