// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { registerVerb } from '../verbRegistry.js';
import ircManager from '../irc/ircManager.js';
import { singleLine } from './args.js';

interface VerbContext {
  userId: number;
  scope: string;
}

registerVerb({
  name: 'disconnect_network',
  description:
    'Disconnect a network (sends QUIT with the optional `reason` and tears down the connection). ' +
    'The network stays configured, and stays down across a server restart, until ' +
    'connect_network brings it back. Always returns { ok: true }, including for a network ' +
    'that was already offline.',
  scope: 'read-write',
  input: {
    type: 'object',
    properties: {
      networkId: { type: 'integer' },
      reason: { type: 'string', description: 'Optional QUIT message.' },
    },
    required: ['networkId'],
    additionalProperties: false,
  },
  handler(ctx: VerbContext, input: Record<string, unknown>) {
    const networkId = Number(input.networkId);
    // Reaches irc-framework's client.quit(), which writes the line verbatim.
    const parsed = singleLine(input.reason, { malformed: 'reason-must-be-single-line' });
    if ('error' in parsed) return { ok: false, error: parsed.error };
    ircManager.stopNetwork(ctx.userId, networkId, parsed.value);
    return { ok: true };
  },
});
