// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Typed markup on a send (#1610): `||spoiler||`, markdown and `$` tokens turned
// into IRC formatting codes here, on the server, so every client gets them by
// asking and none has to carry the parser (shared/formatMarkup.ts).
//
// ⚠ Only a send that ASKS is read (`markup` on the verb). The same verbs carry
// text from MCP callers and from app builds that rewrite spoilers themselves;
// reading those unasked would rewrite text nobody typed as markup, and hide a
// literal `||` a client had already escaped.

import ircManager from './irc/ircManager.js';
import { isServicesNick } from '../utils/servicesNick.js';
import { channelReadings } from '../../shared/channels.js';
import { markupLevelOf, markupLiterals, outgoingMarkup } from '../../shared/formatMarkup.js';

/** The `markup` property the send verbs share. */
export const MARKUP_INPUT = {
  type: 'string',
  enum: ['spoiler', 'markdown', 'all'],
  description:
    'Optional. Read typed markup in the text and send it as IRC formatting: "spoiler" reads ||hidden||; "markdown" also reads *italic* **bold** __underline__ ~~strike~~ `mono`; "all" also reads $b $i $u $s $m $r and $c colour tokens. Omitted, the text is sent exactly as given.',
} as const;

/** `text` as it should go on the wire for a send that asked for `markup`. */
export function markedUp(
  userId: number,
  networkId: number,
  target: string,
  text: string,
  markup: unknown,
): string {
  const level = markupLevelOf(markup);
  if (!level) return text;
  // ⚠ Never rewrite what goes to NickServ and its kind: the body is usually a
  // password, and `identify *Hunter_2*` must arrive as typed. A service is
  // also addressed as `nick@server` (`Q@CServe.quakenet.org`), and a bouncer's
  // own modules as `*status`.
  // ⚠ Any recipient of a list (`NickServ,bob`) is enough.
  for (const one of target.split(',')) {
    if (channelReadings(one).length) continue;
    if (isServicesNick(one.split('@', 1)[0]) || one.startsWith('*')) return text;
  }
  const channels = channelReadings(target);
  if (level === 'spoiler') return outgoingMarkup(text, level);
  // The nicks a message here may name are not markup: `_bob_: hi`. A
  // STATUSMSG target (`@#chan`) is the channel, to some of it.
  const conn = ircManager.getConnection(userId, networkId);
  const nicks = channels.length
    ? channels
        .flatMap((name) => [...(conn?.channelState(name)?.members.values() ?? [])])
        .map((m) => m.nick)
    : [target];
  return outgoingMarkup(text, level, markupLiterals(nicks));
}
