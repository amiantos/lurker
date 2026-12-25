// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { IrcConnection } from '../services/irc/ircConnection.js';

/**
 * CTCP requests leave through the outbound queue and client.raw as
 * `PRIVMSG <target> :\x01<TYPE> <payload>\x01` (#1149); each goes to
 * `ctcpRequest`, every other line to the original client.raw.
 */
export function stubCtcpRequest(
  conn: IrcConnection,
  ctcpRequest: (target: string, type: string, ...params: string[]) => void,
): void {
  const client = conn.client as unknown as {
    raw(...args: string[]): void;
    rawString(...args: string[]): string;
  };
  const raw = client.raw.bind(client);
  // The framework's ctcpRequest/ctcpResponse call raw with the command's parts;
  // a queued line arrives whole.
  client.raw = (...args: string[]) => {
    const line = args.length === 1 ? args[0] : client.rawString(...args);
    // eslint-disable-next-line no-control-regex
    const m = /^PRIVMSG (\S+) :\u0001(\S+)(?: ([^\u0001]*))?\u0001$/.exec(line);
    if (m) ctcpRequest(m[1], m[2], ...(m[3] === undefined ? [] : [m[3]]));
    else raw(...args);
  };
}
