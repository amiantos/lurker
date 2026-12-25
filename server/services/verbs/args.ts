// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Argument checks for the verb handlers that JSON Schema cannot express.
// conn.raw() strips CR/LF/NUL, which would turn `#x\r\nfoo` into a successful
// operation on `#xfoo`; rejecting up front returns an error instead.

/** One IRC parameter: non-empty after trimming, no interior whitespace or NUL. */
export function singleToken(
  value: unknown,
  { empty, malformed }: { empty: string; malformed: string },
): { value: string } | { error: string } {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return { error: empty };
  // conn.raw() strips NUL like CR/LF, so `#a\0b` would become #ab.
  if (/[\s\0]/.test(s)) return { error: malformed };
  return { value: s };
}

export function channelArg(value: unknown): { value: string } | { error: string } {
  return singleToken(value, { empty: 'empty-channel', malformed: 'channel-must-be-single-token' });
}

/** Free text that may contain spaces but must stay one line. irc-framework's
 *  client.join/part/quit/raw write the line verbatim, so a CRLF here would
 *  inject a second IRC command. */
export function singleLine(
  value: unknown,
  { malformed }: { malformed: string },
): { value: string | undefined } | { error: string } {
  if (value == null) return { value: undefined };
  const s = typeof value === 'string' ? value : '';
  if (/[\r\n\0]/.test(s)) return { error: malformed };
  const trimmed = s.trim();
  return { value: trimmed ? trimmed : undefined };
}
