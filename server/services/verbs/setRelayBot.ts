// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { registerVerb } from '../verbRegistry.js';
import ircManager from '../irc/ircManager.js';
import { fanOutToUser } from '../ws/wsHub.js';
import { capText } from '../../utils/capText.js';
import { RELAY_SOURCE_MAX } from '../../../shared/parseRelay.js';

interface VerbContext {
  userId: number;
  scope: string;
}

registerVerb({
  name: 'set_relay_bot',
  description:
    'Mark or unmark a nick as a relay/bridge bot on a network (#277). When marked, the client re-attributes the bot\'s messages to the speaker embedded in its envelope (e.g. "[Discord] <alice> hi" is shown as alice). Set marked=false to clear the mark. An optional pattern overrides the built-in formats with a custom template using {source}, {nick}, and {message} placeholders. An optional source is a fixed label shown on the bot\'s relayed lines when its envelope carries no {source}.',
  scope: 'read-write',
  input: {
    type: 'object',
    properties: {
      networkId: { type: 'integer' },
      nick: { type: 'string' },
      marked: { type: 'boolean', description: 'true to mark as a relay bot, false to clear.' },
      pattern: {
        type: 'string',
        description:
          'Optional custom envelope template. Empty string uses the built-in defaults; omit it to keep the stored one. Must contain {nick} and {message}; {source} is optional.',
        maxLength: 512,
      },
      source: {
        type: 'string',
        description:
          'Optional fixed source label (e.g. "WEB") for a bot whose envelope names none. Empty string clears it; omit it to keep the stored one.',
        maxLength: RELAY_SOURCE_MAX,
      },
    },
    required: ['networkId', 'nick', 'marked'],
    additionalProperties: false,
  },
  handler(ctx: VerbContext, input: Record<string, unknown>) {
    const networkId = Number(input.networkId);
    const nick = typeof input.nick === 'string' ? input.nick.trim() : '';
    if (!nick) {
      throw Object.assign(new Error('nick is empty or whitespace'), { code: 'invalid_input' });
    }
    const marked = input.marked === true;
    // Absent (undefined) keeps the stored value; an empty string clears it.
    const pattern = typeof input.pattern === 'string' ? capText(input.pattern, 512) : undefined;
    const source =
      typeof input.source === 'string' ? capText(input.source, RELAY_SOURCE_MAX) : undefined;
    const saved = ircManager.setRelayBot(ctx.userId, networkId, nick, marked, pattern, source);
    const result = {
      networkId,
      // The NOCASE primary key keeps the first-inserted casing, so echo the
      // stored nick; clearing leaves no row to read.
      nick: saved ? saved.nick : nick,
      marked: !!saved,
      pattern: saved ? saved.pattern : '',
      source: saved ? saved.source : '',
    };
    fanOutToUser(ctx.userId, { kind: 'relay-bot-updated', ...result });
    return result;
  },
});
