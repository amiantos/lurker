// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Who a draft pings (`+draft/mentions`, shared/mentions.ts), a PROTOTYPE.
//
// The composer is a textarea, so a mention is not a token in the text: it is a
// name the user armed (by completing it, or by turning its pill on) that still
// stands in the draft as a word. Delete the word and the mention goes with it;
// turn the pill off and the word stays, pinging nobody. A reply's author is a
// mention with no word needed, until its pill is turned off.

import { GROUP_MENTIONS, groupOf, type GroupMention } from '../../../shared/mentions.js';

// A run of characters a nick can hold (RFC 2812's specials, plus letters and
// digits of any script), optionally led by the `@` people type from habit.
const WORD = /@?[\p{L}\p{N}_[\]\\`^{|}-]+/gu;

export interface MentionState {
  // Folded names (`$group` for a group) the user means to ping.
  armed: string[];
  // Folded names turned off: only a reply's author needs remembering, since
  // nothing else pings without being armed.
  muted: string[];
}

export function emptyMentionState(): MentionState {
  return { armed: [], muted: [] };
}

export interface MentionWord {
  // What to send: the nick as the channel knows it, or `$group`.
  name: string;
  // Its folded key in MentionState.
  key: string;
  start: number;
  end: number;
}

export interface MentionPill {
  name: string;
  key: string;
  label: string;
  on: boolean;
  group: GroupMention | null;
  // The author of the line being replied to.
  reply: boolean;
}

// The words of `text` that name someone here: a member (by `memberNick`, which
// answers with the nick as the channel spells it) or, written `@name`, a group.
export function mentionWords(
  text: string,
  memberNick: (word: string) => string | null,
  fold: (name: string) => string,
): MentionWord[] {
  const out: MentionWord[] = [];
  // A command's own words are not prose, but `/me` is: leave it to the caller
  // to pass only what will be said.
  for (const m of text.matchAll(WORD)) {
    const raw = m[0];
    const at = raw.startsWith('@');
    const word = at ? raw.slice(1) : raw;
    const start = m.index ?? 0;
    const end = start + raw.length;
    if (at && (GROUP_MENTIONS as readonly string[]).includes(word.toLowerCase())) {
      const name = `$${word.toLowerCase()}`;
      out.push({ name, key: name, start, end });
      continue;
    }
    const nick = memberNick(word);
    if (nick) out.push({ name: nick, key: fold(nick), start, end });
  }
  return out;
}

function isOn(state: MentionState, key: string, replyKey: string | null): boolean {
  if (state.armed.includes(key)) return true;
  return key === replyKey && !state.muted.includes(key);
}

// One pill per name the draft could ping: the reply's author first, then each
// name in the text, in order. A group shows only once armed — `@here` typed by
// hand is just a word until it is picked from the menu.
export function mentionPills(
  words: MentionWord[],
  state: MentionState,
  reply: { nick: string; key: string } | null,
): MentionPill[] {
  const pills: MentionPill[] = [];
  const seen = new Set<string>();
  const add = (name: string, key: string, isReply: boolean) => {
    if (seen.has(key)) return;
    const group = groupOf(name);
    const on = isOn(state, key, reply?.key ?? null);
    if (group && !on) return;
    seen.add(key);
    pills.push({ name, key, label: group ? `@${group}` : name, on, group, reply: isReply });
  };
  if (reply) add(reply.nick, reply.key, true);
  for (const w of words) add(w.name, w.key, false);
  return pills;
}

// What the send carries.
export function mentionsToSend(pills: MentionPill[]): string[] {
  return pills.filter((p) => p.on).map((p) => p.name);
}

export function toggleMention(state: MentionState, key: string, on: boolean): MentionState {
  const armed = state.armed.filter((k) => k !== key);
  const muted = state.muted.filter((k) => k !== key);
  if (on) armed.push(key);
  else muted.push(key);
  return { armed, muted };
}

export function armMention(state: MentionState, key: string): MentionState {
  return state.armed.includes(key) ? state : toggleMention(state, key, true);
}

// Forget names that have left the draft, so a nick completed, deleted and
// later typed by hand is not still armed. A muted reply author is kept: it has
// no word to lose.
export function pruneMentions(state: MentionState, words: MentionWord[]): MentionState {
  const present = new Set(words.map((w) => w.key));
  const armed = state.armed.filter((k) => present.has(k));
  return armed.length === state.armed.length ? state : { ...state, armed };
}

// The draft cut into runs for the overlay behind the textarea: each armed
// word as a marked run, the text between them as it is.
export function mentionRuns(
  text: string,
  words: MentionWord[],
  pills: MentionPill[],
): Array<{ text: string; on: boolean }> {
  const on = new Set(pills.filter((p) => p.on).map((p) => p.key));
  const runs: Array<{ text: string; on: boolean }> = [];
  let at = 0;
  for (const w of words) {
    if (!on.has(w.key)) continue;
    if (w.start > at) runs.push({ text: text.slice(at, w.start), on: false });
    runs.push({ text: text.slice(w.start, w.end), on: true });
    at = w.end;
  }
  if (at < text.length) runs.push({ text: text.slice(at), on: false });
  return runs;
}
