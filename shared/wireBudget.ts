// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Bytes of message text that fit one IRC line as the network relays it (#1043). The
// network prepends `:nick!user@host PRIVMSG target :` and the whole line is capped at
// 512 bytes. Shared by the server's splitter and the composer's estimate.

export const IRC_LINE_BYTES = 512;

// While the own host is unknown: DEFAULT_HOSTLEN is assumed when the network
// advertises no HOSTLEN, and MAX_HOSTLEN caps an advertised one.
export const DEFAULT_HOSTLEN = 63;
export const MAX_HOSTLEN = 255;

// irc-framework's fixed budgets, for an estimate with no connection or a server from
// before #1043.
export const LEGACY_TEXT_BUDGET = 350;
export const LEGACY_ACTION_BUDGET = LEGACY_TEXT_BUDGET - ('ACTION'.length + 3);

// Floor for a split piece, so an absurd advertised HOSTLEN cannot leave no room.
export const MIN_TEXT_BUDGET = 64;

// `\x01ACTION ` plus the closing `\x01`, paid by each split piece of a /me.
export const ACTION_WRAPPER_BYTES = 9;

const encoder = new TextEncoder();
function byteLen(s: string): number {
  return encoder.encode(s).byteLength;
}

/** Bytes of text one PRIVMSG/NOTICE to `target` can carry. `userhostBytes` is the
 *  byte length of user@host. Tags have their own budget and do not count. */
export function textBudget(opts: {
  nick: string;
  userhostBytes: number;
  command: string;
  target: string;
  action?: boolean;
}): number {
  // The 2 is CRLF.
  const head = byteLen(`:${opts.nick}! ${opts.command} ${opts.target} :`) + opts.userhostBytes + 2;
  const wrapper = opts.action ? ACTION_WRAPPER_BYTES : 0;
  return Math.max(MIN_TEXT_BUDGET, IRC_LINE_BYTES - head - wrapper);
}
