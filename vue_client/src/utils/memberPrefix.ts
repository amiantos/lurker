// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { DEFAULT_PREFIX, rankIndex, type PrefixMode } from '../../../shared/channelModes.js';
import { isChannelTarget } from '../../../shared/channels.js';

// A member's glyph, rank and glyph colour from the network's PREFIX, highest rank first
// (#1032). `prefix` is null until ISUPPORT arrives and falls back to q/a/o/h/v → ~/&/@/%/+.
// Display only: rank gates go through hasRankAtLeast.
type Prefix = readonly PrefixMode[] | null | undefined;

const orDefault = (prefix: Prefix): readonly PrefixMode[] => prefix ?? DEFAULT_PREFIX;

// '' when the member holds no prefix mode.
export function prefixOf(modes: readonly string[] | null | undefined, prefix: Prefix): string {
  const list = orDefault(prefix);
  const i = rankIndex(modes, list);
  return i === -1 ? '' : list[i].symbol;
}

// Member list sort key: 0 for the top rank, members with no prefix mode last.
export function prefixRank(modes: readonly string[] | null | undefined, prefix: Prefix): number {
  const list = orDefault(prefix);
  const i = rankIndex(modes, list);
  return i === -1 ? list.length : i;
}

// Colour tier by the letter's conventional role, not by symbol or position: on Libera's
// (ov)@+ the top rank is op, not owner.
const TIER_BY_LETTER: Record<string, string> = {
  q: 'owner',
  a: 'admin',
  o: 'op',
  h: 'halfop',
  v: 'voice',
};

// A letter outside q/a/o/h/v takes the tier of the nearest known letter that outranks it,
// or owner when none does: on (Yqaohv)!~&@%+ a `Y` is coloured as an owner.
export function prefixClass(modes: readonly string[] | null | undefined, prefix: Prefix): string {
  const list = orDefault(prefix);
  const i = rankIndex(modes, list);
  if (i === -1) return '';
  for (let j = i; j >= 0; j--) {
    const tier = TIER_BY_LETTER[list[j].mode];
    if (tier) return `mode-${tier}`;
  }
  return 'mode-owner';
}

// Splits a WHOIS channel token (`@#chan`, `@%#chan`). `&`, `+` and `!` are channel types as
// well as symbols, so take the longest symbol run that still leaves a channel name:
// `&ops` is a channel, and `!#chan` is `#chan` under a `!` rank.
export function splitChannelToken(token: string, prefix: Prefix): { prefix: string; name: string } {
  const symbols = new Set(orDefault(prefix).map((p) => p.symbol));
  let run = 0;
  while (run < token.length && symbols.has(token[run])) run++;
  for (let i = run; i > 0; i--) {
    if (isChannelTarget(token.slice(i))) return { prefix: token.slice(0, i), name: token.slice(i) };
  }
  return { prefix: '', name: token };
}

const AUDIENCE_BY_LETTER: Record<string, string> = {
  q: 'owners',
  a: 'admins',
  o: 'ops',
  h: 'halfops',
  v: 'voiced users',
};

// Who a line sent to `@#chan` reached (STATUSMSG, #1408). A symbol outside PREFIX, or a
// letter outside q/a/o/h/v, is named by the symbol itself.
export function statusAudience(symbol: string, prefix: Prefix): string {
  const list = orDefault(prefix);
  const i = list.findIndex((p) => p.symbol === symbol);
  const who = (i === -1 ? undefined : AUDIENCE_BY_LETTER[list[i].mode]) ?? symbol;
  return i === 0 ? `sent only to ${who}` : `sent only to ${who} and above`;
}

// null when `target` is not a STATUSMSG target here. `symbols` must be the network's
// STATUSMSG as the server reads it, so client and server pick the same buffer.
export function statusmsgChannel(target: string, symbols: string): string | null {
  if (!target || !symbols.includes(target[0])) return null;
  const rest = target.slice(1);
  return isChannelTarget(rest) ? rest : null;
}
