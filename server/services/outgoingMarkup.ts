// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Typed markup on a send (#1610) turned into IRC formatting codes server-side.
// Only a send that asks (`markup` on the verb) is read: the same verbs carry
// text from MCP callers and from apps that rewrite spoilers themselves.

import ircManager from './irc/ircManager.js';
import { isServicesNick } from '../utils/servicesNick.js';
import { channelReadings } from '../../shared/channels.js';
import { markupLevelOf, markupLiterals, outgoingMarkup } from '../../shared/formatMarkup.js';

export const MARKUP_INPUT = {
  type: 'string',
  enum: ['spoiler', 'markdown', 'all'],
  description:
    'Optional. Read typed markup in the text and send it as IRC formatting: "spoiler" reads ||hidden||; "markdown" also reads *italic* **bold** __underline__ ~~strike~~ `mono`; "all" also reads $b $i $u $s $m $r and $c colour tokens. Omitted, the text is sent exactly as given.',
} as const;

export function markedUp(
  userId: number,
  networkId: number,
  target: string,
  text: string,
  markup: unknown,
): string {
  const level = markupLevelOf(markup);
  if (!level) return text;
  // Text to a service is usually a password and must arrive as typed. A
  // service is also addressed as `nick@server` (`Q@CServe.quakenet.org`), a
  // bouncer's modules as `*status`; one such recipient in a list is enough.
  for (const one of target.split(',')) {
    if (channelReadings(one).length) continue;
    if (isServicesNick(one.split('@', 1)[0]) || one.startsWith('*')) return text;
  }
  const channels = channelReadings(target);
  if (level === 'spoiler') return outgoingMarkup(text, level);
  // Nicks are not markup (`_bob_: hi`). A STATUSMSG target (`@#chan`) is the channel.
  const conn = ircManager.getConnection(userId, networkId);
  const nicks = channels.length
    ? channels
        .flatMap((name) => [...(conn?.channelState(name)?.members.values() ?? [])])
        .map((m) => m.nick)
    : [target];
  return outgoingMarkup(text, level, markupLiterals(nicks));
}
