// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { useIgnoresStore } from '../stores/ignores.js';
import { useRelayBotsStore } from '../stores/relayBots.js';
import { useNetworksStore } from '../stores/networks.js';
import { useRedactionsStore } from '../stores/redactions.js';
import { stripReplyAddress } from '../utils/replyText.js';
import type { QuotedLine, ReplyContext } from '../../../shared/replies.js';

// How a reply reads (its quote and its own text), shared by the timeline and
// the out-of-buffer rows: search, activity, bookmarks (#998).
export function useReplyQuote() {
  const ignores = useIgnoresStore();
  const relayBots = useRelayBotsStore();
  const networks = useNetworksStore();
  const redactions = useRedactionsStore();

  // `parent` is null when the quote is unavailable, which covers a line from
  // someone ignored since it arrived (the server only screens at arrival).
  // `text` drops the leading `alice: ` only when the quote names her (halloy
  // and goguma send it for clients without replies); with no quote, the
  // address is the only sign of who the reply is to.
  //
  // A quoted line from a marked relay bot (#996) shows the person inside its
  // envelope; a reply may address her or the bot. The ignore check runs first
  // and judges the line as the bot's, as the timeline does.
  //
  // Known gap: the parent's text is the server's excerpt (REPLY_EXCERPT_MAX),
  // so a template with literal text after `{message}` cannot match a cut line.
  function shownReply(
    replyTo: ReplyContext,
    line: { type?: string; text?: string | null },
    networkId: number | null | undefined,
    target: string,
  ): { parent: QuotedLine | null; text: string } {
    let parent: QuotedLine | null = replyTo.parent;
    if (
      parent &&
      !parent.self &&
      networkId != null &&
      ignores.isMessageHidden(networkId, { ...parent, target })
    ) {
      parent = null;
    }
    // The answered line was deleted while this reply was on screen (#1013).
    if (parent && !parent.redacted && redactions.get({ id: parent.id })) {
      parent = { ...parent, text: '', redacted: true };
    }
    // A client unaware of relays addresses its reply to this nick (`alice/web: `).
    const sentAs = parent?.nick;
    const relayed = parent ? relayBots.unwrap(networkId, parent) : null;
    if (parent && relayed) {
      parent = {
        ...parent,
        ...(relayed.action ? { type: 'action' } : {}),
        nick: relayed.nick,
        text: relayed.text,
        // Own nick counts only through a user-marked bot: a RELAYMSG name
        // (#1700) is anyone's to take on the far side.
        self: !relayed.bot && networks.isOwnNick(networkId, relayed.nick),
        relayBot: relayed.bot ?? parent.nick,
        relaySource: relayed.source,
      };
    }
    let text = line.text ?? '';
    if (parent && line.type === 'message') {
      const stripped = stripReplyAddress(text, parent.nick);
      text =
        stripped === text && parent.relayBot ? stripReplyAddress(text, parent.relayBot) : stripped;
      if (text === line.text && sentAs && sentAs !== parent.nick) {
        text = stripReplyAddress(text, sentAs);
      }
    }
    return { parent, text };
  }

  return { shownReply };
}
