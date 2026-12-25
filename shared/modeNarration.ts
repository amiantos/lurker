// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Turns a MODE row into a sentence ending in its mode: `gave voice to alice
// (+v)` (#1586). Only a single-change message is narrated; several changes fall
// back to a compact mode string, as in gamja.

import { modeLetter, type ModeChange } from './modes.js';

export type ModeSegment =
  | { t: 'text'; text: string }
  /** Only emitted for a `prefix` change: a real member, never a mask. */
  | { t: 'nick'; nick: string }
  /** A ban mask, a limit, a raw mode string. Never rendered as a nick. */
  | { t: 'arg'; text: string };

function token(sign: string, letter: string): ModeSegment[] {
  return [
    { t: 'text', text: ' (' },
    { t: 'arg', text: `${sign}${letter}` },
    { t: 'text', text: ')' },
  ];
}

const PREFIX_NAMES: Record<string, string> = {
  q: 'owner',
  a: 'admin',
  o: 'op',
  h: 'half-op',
  v: 'voice',
};

/**
 * PREFIX_NAMES is phrasing only: whether a letter is a prefix mode comes from
 * ISUPPORT, on `kind`. An unlisted letter is named by its token.
 */
function prefixSegments(sign: string, letter: string, param: string): ModeSegment[] {
  const known = PREFIX_NAMES[letter];
  const name = known ?? `+${letter}`;
  return [
    { t: 'text', text: sign === '+' ? ` gave ${name} to ` : ` took ${name} from ` },
    { t: 'nick', nick: param },
    // The fallback already names the letter, so it takes no token.
    ...(known ? token(sign, letter) : []),
  ];
}

function listSegments(sign: string, letter: string, param: string): ModeSegment[] {
  const add = sign === '+';
  const phrase: Record<string, [string, string]> = {
    b: [' banned ', ' unbanned '],
    q: [' quieted ', ' unquieted '],
    e: [' added a ban exemption for ', ' removed the ban exemption for '],
    I: [' added an invite exception for ', ' removed the invite exception for '],
  };
  const known = phrase[letter];
  if (known) {
    return [
      { t: 'text', text: add ? known[0] : known[1] },
      { t: 'arg', text: param },
      ...token(sign, letter),
    ];
  }
  return [
    { t: 'text', text: add ? ' added ' : ' removed ' },
    { t: 'arg', text: param },
    { t: 'text', text: add ? ` to the +${letter} list` : ` from the +${letter} list` },
  ];
}

function chanSegments(sign: string, letter: string, param?: string): ModeSegment[] {
  const add = sign === '+';
  const text = (t: string): ModeSegment[] => [{ t: 'text', text: t }, ...token(sign, letter)];

  // The channel key is never printed: it would land in scrollback and in the
  // database (#476).
  if (letter === 'k') return text(add ? ' set a channel key' : ' removed the channel key');
  if (letter === 'l') {
    if (!add) return text(' removed the user limit');
    return param
      ? [
          { t: 'text', text: ' set the user limit to ' },
          { t: 'arg', text: param },
          ...token(sign, letter),
        ]
      : text(' set a user limit');
  }
  if (letter === 't') return text(add ? ' locked the topic' : ' unlocked the topic');
  // +n blocks messages from outside the channel. gamja has this pair inverted.
  if (letter === 'n') return text(add ? ' blocked outside messages' : ' allowed outside messages');
  if (letter === 'i') return text(add ? ' made the channel invite-only' : ' removed invite-only');
  if (letter === 'm') return text(add ? ' made the channel moderated' : ' removed moderation');
  if (letter === 's') return text(add ? ' made the channel secret' : ' removed secret');
  if (letter === 'p') return text(add ? ' made the channel private' : ' removed private');

  // An unknown letter is named in the text, so it takes no token.
  if (param && add) {
    return [
      { t: 'text', text: ` set +${letter} to ` },
      { t: 'arg', text: param },
    ];
  }
  return [{ t: 'text', text: add ? ` set +${letter}` : ` unset +${letter}` }];
}

/** What stands in a mode string where the channel key was. */
const KEY_WITHHELD = '*';

/**
 * A compact mode string, rebuilt from the parsed list: the row's raw `text`
 * includes a `+k` key (#476).
 */
function rawSegments(modes: readonly ModeChange[]): ModeSegment[] {
  // The form an operator would type (#1431): `+o-b alice *!*@host`.
  let letters = '';
  let sign = '';
  const params: ModeSegment[] = [];
  let shown = 0;
  for (const m of modes) {
    const s = m.mode.startsWith('-') ? '-' : '+';
    if (s !== sign) letters += s;
    sign = s;
    const letter = modeLetter(m.mode);
    letters += letter;
    if (!m.param) continue;
    // The key keeps its place as `*`, or the params after it would sit under
    // the wrong letters: `+kl hunter2 50` as `+kl 50` reads as a key of 50.
    if (letter === 'k') {
      params.push({ t: 'arg', text: KEY_WITHHELD });
      continue;
    }
    shown += 1;
    // A member stays a nick here too: only the stamp says `+q alice` is one.
    params.push(m.kind === 'prefix' ? { t: 'nick', nick: m.param } : { t: 'arg', text: m.param });
  }
  // With no other param there is nothing to line up, and `+k` alone says it.
  const list = shown > 0 ? params : [];
  return [
    { t: 'text', text: ' set ' },
    { t: 'arg', text: letters },
    ...list.flatMap((p): ModeSegment[] => [{ t: 'text', text: ' ' }, p]),
  ];
}

/**
 * Drops every parameter when a `k` is among the letters (#476): finding which
 * one is the key needs CHANMODES, and a row with no parsed list has none.
 * Mode rows written before `modes` was persisted take this path.
 */
function withoutKeyParam(text: string): string {
  const modeToken = text.split(/\s+/)[0] ?? '';
  return modeToken.includes('k') ? modeToken : text;
}

/**
 * The segments that follow the actor's nick. Every list starts with a space.
 * `rawText` is used only when there is no parsed list. `words` false
 * (`chat.mode_words`, #1656) writes a single change as `set +v alice`.
 */
export function describeMode(
  modes: readonly ModeChange[] | null | undefined,
  rawText?: string | null,
  words = true,
): ModeSegment[] {
  const list = (modes ?? []).filter((m) => m && m.mode);

  if (list.length === 0) {
    const text = withoutKeyParam((rawText ?? '').trim());
    if (!text) return [{ t: 'text', text: ' changed the channel modes' }];
    return [
      { t: 'text', text: ' set ' },
      { t: 'arg', text },
    ];
  }

  if (list.length > 1 || !words) return rawSegments(list);

  const only = list[0];
  const sign = only.mode.startsWith('-') ? '-' : '+';
  const letter = modeLetter(only.mode);

  // Without `kind`, `+q alice` could grant owner or quiet a mask: an unstamped
  // row falls back to the mode string.
  if (only.kind === 'prefix' && only.param) return prefixSegments(sign, letter, only.param);
  if (only.kind === 'list' && only.param) return listSegments(sign, letter, only.param);
  if (only.kind === 'chan') return chanSegments(sign, letter, only.param);
  return rawSegments(list);
}
