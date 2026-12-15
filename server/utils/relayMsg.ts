// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// IRCv3 draft/relaymsg (#1700): a bridge bot speaking under a relayed name.
// The server sends the line from a nick that holds one of its reserved
// separators (`alice/web`, ergo's default is `/`), which no real nick can, and
// tags it with the bot that relayed it. Nothing to mark and no envelope to
// parse: the network itself says who spoke, and through whom.

import type { RelayedBy } from '../../shared/parseRelay.js';

// `bot` is the `draft/relaymsg` tag's value, `nick` the relayed nick up to its
// first separator, `source` what follows it.

/**
 * A line's relayed speaker, or null when it isn't a RELAYMSG: no tag, or a nick
 * without a separator (a server that tags something else). `separators` is the
 * value of the network's `draft/relaymsg` capability; `/` when it gave none.
 */
export function relayedBy(
  nick: string | null | undefined,
  tags: Record<string, string> | null | undefined,
  separators?: string | null,
): RelayedBy | null {
  const bot = tags?.['draft/relaymsg'] || tags?.relaymsg;
  if (!bot || !nick) return null;
  const reserved = separators || '/';
  const at = [...nick].findIndex((ch) => reserved.includes(ch));
  // A separator with a name on each side of it: `/web` and `alice/` name no one.
  const chars = [...nick];
  if (at <= 0 || at === chars.length - 1) return null;
  return { bot, nick: chars.slice(0, at).join(''), source: chars.slice(at + 1).join('') };
}
