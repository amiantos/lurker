// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The channel modal's mode form (#727). The draft holds only the rows the user
// touched; Save diffs it against the live state, so another op's change made
// while the modal is open is never re-sent or reverted.

import type { ModeSpec, OutgoingModeChange } from '../../../shared/channelModes.js';

/** Letters that mean the same on every ircd. Anything else shows as `+X`. */
const MODE_NAMES: Record<string, string> = {
  n: 'No outside messages',
  t: 'Only operators set the topic',
  i: 'Invite only',
  m: 'Moderated',
  s: 'Secret',
  p: 'Private',
  k: 'Key',
  l: 'User limit',
};

/** Tab labels for the list modes the server can fetch. */
export const LIST_NAMES: Record<string, string> = {
  b: 'Bans',
  e: 'Exceptions',
  I: 'Invites',
  q: 'Quiets',
};

export function modeName(letter: string): string | null {
  return Object.hasOwn(MODE_NAMES, letter) ? MODE_NAMES[letter] : null;
}

export type RowKind = 'flag' | 'param' | 'key';

export interface ModeRow {
  letter: string;
  kind: RowKind;
  name: string | null;
}

/** Flag and param modes only, the named ones first. List modes have their own tabs. */
export function modeRows(spec: ModeSpec): ModeRow[] {
  const rows: ModeRow[] = [];
  for (const letter of spec.flags) rows.push({ letter, kind: 'flag', name: modeName(letter) });
  for (const letter of spec.always + spec.onSet) {
    rows.push({ letter, kind: letter === 'k' ? 'key' : 'param', name: modeName(letter) });
  }
  return rows.toSorted((a, b) => namedFirst(a) - namedFirst(b));
}

function namedFirst(row: ModeRow): number {
  return row.name ? 0 : 1;
}

/** For the key, '' or the current key keeps it. */
export interface DraftRow {
  on: boolean;
  value: string;
}

export interface LiveModes {
  /** Every set letter, e.g. 'ntkl'. */
  modes: string;
  /** Values of set param modes. The server never sends the key; the modal
   *  fills in the one used to join, so an untouched key field reads as "keep". */
  params: Record<string, string>;
}

export function liveRow(live: LiveModes, letter: string): DraftRow {
  return { on: live.modes.includes(letter), value: live.params[letter] ?? '' };
}

/** Rows absent from the draft are left alone. */
export function modeChanges(
  spec: ModeSpec,
  live: LiveModes,
  draft: Record<string, DraftRow>,
): { changes: OutgoingModeChange[] } | { error: string } {
  const changes: OutgoingModeChange[] = [];
  const kindOf = new Map(modeRows(spec).map((r) => [r.letter, r.kind]));
  for (const [letter, want] of Object.entries(draft)) {
    const kind = kindOf.get(letter);
    if (!kind) continue;
    const was = liveRow(live, letter);
    const value = want.value.trim();
    if (kind === 'flag') {
      if (want.on !== was.on) changes.push({ sign: want.on ? '+' : '-', letter });
      continue;
    }
    if (!want.on) {
      if (!was.on) continue;
      // A B-group mode names its value to unset it (`*` when unknown); the
      // server fills in -k's.
      const needsParam = spec.always.includes(letter) && kind !== 'key';
      changes.push(
        needsParam ? { sign: '-', letter, param: was.value || '*' } : { sign: '-', letter },
      );
      continue;
    }
    // Validated only here: a value being turned off need not be valid.
    if (/\s/.test(value)) return { error: `+${letter} can't contain spaces` };
    if (kind === 'key') {
      if (!value) {
        if (!was.on) return { error: 'Enter a key' };
        continue;
      }
      if (was.on && value === was.value) continue;
      // Several ircds answer a bare +k over an existing key with 467, so the old
      // one comes off first.
      if (was.on) changes.push({ sign: '-', letter });
      changes.push({ sign: '+', letter, param: value });
      continue;
    }
    if (!value) return { error: `Enter a value for +${letter}` };
    if (!was.on || value !== was.value) changes.push({ sign: '+', letter, param: value });
  }
  return { changes };
}

/** The server counts a topic's length in bytes, not characters. */
export function topicBytes(topic: string): number {
  return new TextEncoder().encode(topic).length;
}
