// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Mode-change classification for the event filters. The server stamps `kind`
// from ISUPPORT PREFIX and CHANMODES at publish time; clients read the stamp.
// A hardcoded q/a/o/h/v set is wrong: on solanum `+q` is a quiet list mode.

/** `prefix` is member status, `list` a mask list (ban, exception, quiet), `chan` a flag or parameter mode. */
export type ModeChangeKind = 'prefix' | 'list' | 'chan';

export interface ModeChange {
  /** The signed token, e.g. `+o` or `-b`. */
  mode: string;
  param?: string;
  /**
   * Stamped by the server. Absent on older rows; missing means "not prefix",
   * so an unclassified row shows and never folds.
   */
  kind?: ModeChangeKind;
}

export function modeLetter(mode: string): string {
  return mode.startsWith('+') || mode.startsWith('-') ? mode.slice(1) : mode;
}

/**
 * Server-side only. The precedence must match the member-vs-channel branch in
 * IrcConnection's `mode` handler, which shares this function. A prefix letter
 * with no param is malformed and is tracked as a channel flag.
 */
export function classifyModeChange(
  change: ModeChange,
  prefixModes: ReadonlySet<string>,
  listModes: ReadonlySet<string>,
): ModeChangeKind {
  const letter = modeLetter(change.mode);
  if (change.param && prefixModes.has(letter)) return 'prefix';
  if (listModes.has(letter)) return 'list';
  return 'chan';
}

/**
 * True when every change grants or revokes member status. One row is drawn per
 * MODE message, so a mixed `+o-b alice *!*@host` shows whole and a ban is never
 * swallowed. Matches weechat's smart_filter (`irc-mode.c`).
 */
export function isChurnMode(modes: readonly ModeChange[] | null | undefined): boolean {
  if (!modes || modes.length === 0) return false;
  // The param test covers a hand-built or hand-edited row.
  return modes.every((m) => !!m && m.kind === 'prefix' && !!m.param);
}

/** `l` under a `chan` stamp is the user limit on every ircd in use. */
export function isLimitChange(change: ModeChange | null | undefined): boolean {
  // Runs in the server's page scan, where a throw on a hand-edited or imported
  // row would fail the whole history request.
  if (!change || change.kind !== 'chan' || typeof change.mode !== 'string') return false;
  return modeLetter(change.mode) === 'l';
}

/**
 * Whether a MODE row folds into a consolidated run (#1586): isChurnMode plus
 * user-limit changes, which a limit bot moves on every join and part. The smart
 * filter hides rows rather than folding them, so it keeps asking isChurnMode.
 */
export function isFoldableMode(modes: readonly ModeChange[] | null | undefined): boolean {
  if (!modes || modes.length === 0) return false;
  return modes.every((m) => (!!m && m.kind === 'prefix' && !!m.param) || isLimitChange(m));
}

/**
 * The nicks a MODE acted on. The smart filter judges these, not the author,
 * which is usually ChanServ or an op bot that never speaks. weechat keys on the
 * target too.
 */
export function modeTargets(modes: readonly ModeChange[] | null | undefined): string[] {
  if (!modes) return [];
  const out: string[] = [];
  for (const m of modes) {
    if (m && m.kind === 'prefix' && m.param) out.push(m.param);
  }
  return out;
}

/**
 * Whether the smart rung hides this MODE row. `spokeRecently` tests a window
 * ending at the event's own timestamp; `ownNickLc` is lowercased, null when
 * unknown. In a +m channel `+v` precedes the target's first line, so voice
 * grants are always hidden, as with weechat's default.
 */
export function smartHidesMode(
  modes: readonly ModeChange[] | null | undefined,
  actorNick: string | null | undefined,
  ownNickLc: string | null,
  spokeRecently: (nick: string) => boolean,
): boolean {
  if (!isChurnMode(modes)) return false;
  if (ownNickLc && actorNick && actorNick.toLowerCase() === ownNickLc) return false;
  const targets = modeTargets(modes);
  if (ownNickLc && targets.some((t) => t.toLowerCase() === ownNickLc)) return false;
  return !targets.some((t) => spokeRecently(t));
}
