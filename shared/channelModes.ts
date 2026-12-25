// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A network's channel-mode vocabulary, parsed on the server from ISUPPORT and
// sent to clients as `modeSpec` (#727): the browser never sees 005.
//
// Parsing follows weechat and irssi:
//   - A letter in both PREFIX and CHANMODES is a prefix (some ircds list prefix
//     letters in group A).
//   - MODES caps the param-taking changes per MODE line. A bare `MODES` token
//     means no limit; absent means 3.
//   - `q` is a quiet list mode on solanum and an owner prefix on InspIRCd and
//     Unreal, so no letter's meaning is hardcoded.

export interface PrefixMode {
  mode: string;
  symbol: string;
}

export interface ModeSpec {
  /** CHANMODES group A — list modes: bans, exceptions, invite-exceptions, quiets. */
  list: string;
  /** CHANMODES group B — always take a param (`k`). */
  always: string;
  /** CHANMODES group C — take a param only when set (`l`). */
  onSet: string;
  /** CHANMODES group D — plain flags. */
  flags: string;
  /** Membership modes, highest rank first. */
  prefix: PrefixMode[];
  /** Param-taking changes allowed per MODE line; null = no limit. */
  maxModes: number | null;
  /** Longest topic the server accepts, in bytes; null = not advertised. */
  topicLen: number | null;
  /**
   * STATUSMSG: rank symbols that prefix a channel name to reach that rank and
   * up (`@#chan`). Empty when the network advertises none.
   */
  statusmsg: string;
}

export const DEFAULT_CHANMODES: readonly string[] = ['beI', 'k', 'l', 'imnst'];
export const DEFAULT_PREFIX: readonly PrefixMode[] = [
  { mode: 'q', symbol: '~' },
  { mode: 'a', symbol: '&' },
  { mode: 'o', symbol: '@' },
  { mode: 'h', symbol: '%' },
  { mode: 'v', symbol: '+' },
];
export const DEFAULT_MAX_MODES = 3;

// Used only to pick a stand-in when a gate names a letter the network lacks (hasRankAtLeast).
const CONVENTIONAL_RANK = ['q', 'a', 'o', 'h', 'v'];

function positiveInt(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * `options` is irc-framework's `network.options`: CHANMODES split on commas,
 * PREFIX as `{symbol, mode}` pairs (the raw string when malformed), and any
 * other token as its raw value, `true` when it had no `=value`.
 */
export function parseModeSpec(options: Record<string, unknown> | null | undefined): ModeSpec {
  const opts = options ?? {};

  const rawPrefix = opts.PREFIX;
  const prefix: PrefixMode[] = Array.isArray(rawPrefix)
    ? rawPrefix
        .filter(
          (p): p is PrefixMode =>
            !!p &&
            typeof p.mode === 'string' &&
            p.mode.length === 1 &&
            typeof p.symbol === 'string',
        )
        .map((p) => ({ mode: p.mode, symbol: p.symbol }))
    : DEFAULT_PREFIX.map((p) => ({ ...p }));
  const prefixLetters = new Set(prefix.map((p) => p.mode));

  const rawChanmodes = opts.CHANMODES;
  const groups: string[] = Array.isArray(rawChanmodes)
    ? rawChanmodes.map((g) => (typeof g === 'string' ? g : ''))
    : typeof rawChanmodes === 'string'
      ? rawChanmodes.split(',')
      : [...DEFAULT_CHANMODES];
  // Each letter lands in the first group that claims it, and never in two.
  const seen = new Set(prefixLetters);
  const group = (i: number): string => {
    let out = '';
    for (const letter of groups[i] ?? '') {
      if (seen.has(letter)) continue;
      seen.add(letter);
      out += letter;
    }
    return out;
  };

  const rawModes = opts.MODES;
  return {
    list: group(0),
    always: group(1),
    onSet: group(2),
    flags: group(3),
    prefix,
    maxModes: rawModes === true ? null : (positiveInt(rawModes) ?? DEFAULT_MAX_MODES),
    topicLen: positiveInt(opts.TOPICLEN),
    statusmsg: Array.isArray(opts.STATUSMSG)
      ? opts.STATUSMSG.filter((s) => typeof s === 'string' && s.length === 1).join('')
      : typeof opts.STATUSMSG === 'string'
        ? opts.STATUSMSG
        : '',
  };
}

export function modeTakesParam(spec: ModeSpec, letter: string, sign: '+' | '-'): boolean {
  if (spec.prefix.some((p) => p.mode === letter)) return true;
  if (spec.list.includes(letter) || spec.always.includes(letter)) return true;
  if (spec.onSet.includes(letter)) return sign === '+';
  return false;
}

/**
 * Index of a member's highest mode in PREFIX order: 0 for the top rank, -1
 * for none. `modes` is not guaranteed sorted.
 */
export function rankIndex(
  modes: readonly string[] | null | undefined,
  prefix: readonly PrefixMode[],
): number {
  if (!modes?.length) return -1;
  return prefix.findIndex((p) => modes.includes(p.mode));
}

/** Letters PREFIX doesn't know sort last, keeping their order. */
export function sortByRank(modes: readonly string[], prefix: readonly PrefixMode[]): string[] {
  const order = new Map(prefix.map((p, i) => [p.mode, i]));
  return modes.toSorted(
    (a, b) => (order.get(a) ?? prefix.length) - (order.get(b) ?? prefix.length),
  );
}

/**
 * When PREFIX has no `letter`, the gate rounds up the conventional ladder to
 * the next letter it does have, so no control is offered that the server
 * would refuse.
 */
export function hasRankAtLeast(
  modes: readonly string[] | null | undefined,
  prefix: readonly PrefixMode[],
  letter: string,
): boolean {
  const held = rankIndex(modes, prefix);
  if (held === -1) return false;
  let threshold = prefix.findIndex((p) => p.mode === letter);
  if (threshold === -1) {
    const start = CONVENTIONAL_RANK.indexOf(letter);
    for (let i = start - 1; i >= 0 && threshold === -1; i--) {
      threshold = prefix.findIndex((p) => p.mode === CONVENTIONAL_RANK[i]);
    }
  }
  return threshold !== -1 && held <= threshold;
}

/** `param` is required exactly when modeTakesParam says so. */
export interface OutgoingModeChange {
  sign: '+' | '-';
  letter: string;
  param?: string;
}

// RFC 1459's 512 bytes less CRLF, less headroom for the `:nick!user@host `
// prefix the server adds when it relays the line.
const MODE_LINE_BUDGET = 400;

const encoder = new TextEncoder();

function byteLength(s: string): number {
  return encoder.encode(s).length;
}

/**
 * Only changes that carry a param count against `maxModes` (irssi's
 * channel_set_mode). Each line restates its sign.
 */
export function batchModeLines(
  target: string,
  changes: readonly OutgoingModeChange[],
  maxModes: number | null,
): string[] {
  const lines: string[] = [];
  let letters = '';
  let params: string[] = [];
  let lastSign = '';
  let paramCount = 0;

  const render = (l: string, p: readonly string[]) =>
    `MODE ${target} ${l}${p.length ? ' ' + p.join(' ') : ''}`;
  const flush = () => {
    if (letters) lines.push(render(letters, params));
    letters = '';
    params = [];
    lastSign = '';
    paramCount = 0;
  };

  for (const c of changes) {
    const hasParam = c.param != null && c.param !== '';
    if (hasParam && maxModes != null && paramCount >= maxModes) flush();
    let piece = (c.sign === lastSign ? '' : c.sign) + c.letter;
    const nextParams = hasParam ? [...params, c.param!] : params;
    if (letters && byteLength(render(letters + piece, nextParams)) > MODE_LINE_BUDGET) {
      flush();
      piece = c.sign + c.letter;
    }
    letters += piece;
    lastSign = c.sign;
    if (hasParam) {
      params.push(c.param!);
      paramCount++;
    }
  }
  flush();
  return lines;
}
