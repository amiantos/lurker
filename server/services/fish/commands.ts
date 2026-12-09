// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The FiSH commands (#1607) as the server runs them: /setkey, /delkey,
// /showkey, /keyx. One place for the three ways one arrives: the `fish` WS
// verb, a raw line from a client that has not learned the verb, and an IRC
// client attached to the bouncer. Keys are the server's to hold, so all but
// the exchange work with the network down.

import { isChannelTarget } from '../../../shared/channels.js';
import { e2eManager } from '../e2e/manager.js';
import { contextKey, isChannelContext } from '../e2e/context.js';
import ircManager from '../ircManager.js';
import fishManager from './manager.js';

/** Says how it went: to every screen, or (`onlyAsker`) to the one that asked. */
export type FishStatus = (text: string, level: 'info' | 'warn', onlyAsker: boolean) => void;

export const FISH_COMMANDS = ['SETKEY', 'DELKEY', 'SHOWKEY', 'KEYX'] as const;

/**
 * The words after one of the commands, as a name and (for setkey) a key.
 * `here` is the buffer it was typed in, the name when none is given; empty
 * where there is no such thing (an IRC client's line).
 */
export function fishCommandArgs(
  command: string,
  words: string[],
  here: string,
): { action: string; name: string; key?: string } | { usage: string } {
  const action = command.toLowerCase();
  const takesKey = action === 'setkey';
  const rest = [...words];
  const key = takesKey ? rest.pop() : undefined;
  const name = rest.length === 1 ? rest[0]! : rest.length === 0 ? here : '';
  if (!name || (takesKey && !key)) {
    const named = here ? '[#chan|nick]' : '<#chan|nick>';
    return { usage: `usage: /${action} ${named}${takesKey ? ' <key>' : ''}` };
  }
  return { action, name, key };
}

export function fishCommand(
  userId: number,
  networkId: number,
  action: string,
  name: string,
  rawKey: unknown,
  say: FishStatus,
): void {
  if (!name || /\s/.test(name)) return;
  const status = (text: string, level: 'info' | 'warn' = 'info', onlyAsker = false) =>
    say(text, level, onlyAsker);
  switch (action) {
    case 'setkey': {
      const key = typeof rawKey === 'string' ? rawKey : '';
      if (
        isChannelContext(name) &&
        e2eManager.isChannelEnabled(userId, networkId, contextKey(name, ''))
      ) {
        status(`${name} has /e2e on. Turn it off first: /e2e off ${name}`, 'warn');
        break;
      }
      const set = fishManager.setKey(userId, networkId, name, key);
      if (!set.ok) status(`FiSH key not set: ${set.reason}.`, 'warn');
      else {
        status(
          `FiSH key set for ${name} (${set.mode.toUpperCase()}). What you send there is encrypted.`,
        );
      }
      break;
    }
    case 'delkey':
      status(
        fishManager.delKey(userId, networkId, name)
          ? `FiSH key removed for ${name}. What you send there is no longer encrypted.`
          : `${name} has no FiSH key.`,
      );
      break;
    case 'showkey': {
      // To the asker alone: a key is not for every open screen.
      const key = fishManager.getKey(userId, networkId, name);
      status(
        key ? `FiSH key for ${name}: ${key.mode}:${key.key}` : `${name} has no FiSH key.`,
        'info',
        true,
      );
      break;
    }
    case 'keyx': {
      if (isChannelTarget(name)) {
        status('A key exchange is with one person: /keyx <nick>', 'warn');
        break;
      }
      const conn = ircManager.writableConnection(userId, networkId);
      if (!conn) {
        status('/keyx: this network isn’t connected', 'warn');
        break;
      }
      conn.raw(`NOTICE ${name} :${fishManager.beginKeyx(userId, networkId, name)}`, 'lurker');
      status(`FiSH key exchange sent to ${name}. Waiting for their client to answer.`);
      break;
    }
  }
}
