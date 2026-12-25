// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

/**
 * Leading `-all`/`-one` scope flag of /away and /back, as in irssi and WeeChat (#994).
 * `all` is undefined without a flag, so the server's away.all_networks setting decides.
 */
export function parseAwayFlag(argLine: string): { all: boolean | undefined; rest: string } {
  const m = /^-(all|one)(?:\s+|$)/i.exec(argLine.trimStart());
  if (!m) return { all: undefined, rest: argLine };
  return { all: m[1].toLowerCase() === 'all', rest: argLine.trimStart().slice(m[0].length) };
}
