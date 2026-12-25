// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { registerVerb } from '../verbRegistry.js';
import { listNetworksForUser } from '../../db/networks.js';
import ircManager from '../irc/ircManager.js';

interface VerbContext {
  userId: number;
  scope: string;
}

registerVerb({
  name: 'list_networks',
  description:
    'List the IRC networks configured for the caller, with live connection state and current nick.',
  scope: 'read',
  input: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  handler(ctx: VerbContext, _input: Record<string, unknown>) {
    return listNetworksForUser(ctx.userId).map((net) => {
      const conn = ircManager.getConnection(ctx.userId, net.id);
      return {
        id: net.id,
        name: net.name,
        connected: conn?.state === 'connected',
        // irc-framework won't store a digit-leading nick, so its user.nick goes
        // stale once a collision SAVEs the client to its UID.
        nick: conn?.currentNick || net.nick,
      };
    });
  },
});
