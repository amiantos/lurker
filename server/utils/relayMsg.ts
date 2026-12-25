// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// IRCv3 draft/relaymsg (#1700): a bridge bot speaking under a relayed name. The server sends
// the line from a nick holding a reserved separator (`alice/web`; ergo reserves `/`), which no
// real nick can hold, and tags it with the relaying bot.

import type { RelayedBy } from '../../shared/parseRelay.js';

/**
 * Null when the line is not a RELAYMSG. `separators` is the value of the network's
 * `draft/relaymsg` capability; with none named, a `/` in a nick may be a real user's.
 */
export function relayedBy(
  nick: string | null | undefined,
  tags: Record<string, string> | null | undefined,
  separators?: string | null,
): RelayedBy | null {
  const bot = tags?.['draft/relaymsg'] || tags?.relaymsg;
  if (!bot || !nick || !separators) return null;
  const at = [...nick].findIndex((ch) => separators.includes(ch));
  // `/web` and `alice/` name no one.
  const chars = [...nick];
  if (at <= 0 || at === chars.length - 1) return null;
  return { bot, nick: chars.slice(0, at).join(''), source: chars.slice(at + 1).join('') };
}
