// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// IRCv3 `+draft/mentions` (ircv3-specifications#621), a PROTOTYPE: the sender
// says who a line is meant to ping. The tag's presence is the statement — an
// empty one says "nobody", a missing one says nothing (a client without
// support), and the reader falls back to looking for its nick in the text.
//
// Group mentions (`$everyone`, `$here`, `$ops`) are Lurker's proposed addition,
// built on the `$` prefix the draft reserves: a reader of the draft as written
// ignores them, so they cost it nothing.

export const MENTIONS_TAG = '+draft/mentions';
// The name CLIENTTAGDENY knows it by (no `+`).
export const MENTIONS_TAG_NAME = 'draft/mentions';

export const GROUP_MENTIONS = ['everyone', 'here', 'ops'] as const;
export type GroupMention = (typeof GROUP_MENTIONS)[number];

// What each group means, for the composer's picker.
export const GROUP_MENTION_HINTS: Record<GroupMention, string> = {
  everyone: 'Everyone in the channel',
  here: 'Everyone not marked away',
  ops: 'The channel operators',
};

// A sane ceiling on one line's list: a tag block is 4094 bytes at most, and a
// line that names more people than this wants `$everyone`.
export const MAX_MENTIONS = 30;

export interface Mentions {
  nicks: string[];
  groups: GroupMention[];
}

function isGroup(name: string): name is GroupMention {
  return (GROUP_MENTIONS as readonly string[]).includes(name);
}

// A tag's value, read as the draft says: `@` and what follows it is reserved
// and comes off; a `$` entry is reserved and ignored — unless it is one of the
// groups above. Nicks keep the case they were sent in; a repeat counts once.
export function parseMentions(value: string | undefined | null): Mentions {
  const nicks: string[] = [];
  const groups: GroupMention[] = [];
  const seen = new Set<string>();
  for (const raw of (value || '').split(',')) {
    const entry = raw.split('@')[0].trim();
    if (!entry) continue;
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (entry.startsWith('$')) {
      const group = key.slice(1);
      if (isGroup(group)) groups.push(group);
      continue;
    }
    nicks.push(entry);
  }
  return { nicks, groups };
}

// The list as it is stored with a row and sent to clients: nicks as written,
// groups as `$name`. The same strings a tag's value is joined from.
export function mentionList(m: Mentions): string[] {
  return [...m.nicks, ...m.groups.map((g) => `$${g}`)];
}

// A list from a client (the composer's), made safe to put in a tag: strings
// only, nothing a nick can't hold, only the groups we know, capped.
export function cleanMentionList(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const joined = list
    .filter((e): e is string => typeof e === 'string')
    // eslint-disable-next-line no-control-regex
    .filter((e) => !/[\s,;@\\\u0000-\u001f]/.test(e))
    .join(',');
  return mentionList(parseMentions(joined)).slice(0, MAX_MENTIONS);
}

// The group in a stored entry (`$ops` → 'ops'), or null for a nick.
export function groupOf(entry: string): GroupMention | null {
  if (!entry.startsWith('$')) return null;
  const name = entry.slice(1).toLowerCase();
  return isGroup(name) ? name : null;
}
