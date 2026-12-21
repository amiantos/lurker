// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Rewriting the network's lines for a client: targets, renames, NAMES, the
// network list.

import { foldTargetFor } from '../../db/buffers.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { parseLine } from '../bouncerClientFilter.js';
import { SERVER_NAME, RELAY_DROP } from './constants.js';

// Rewrite the target-nick param of a server numeric (`[@tags ]:prefix NNN nick …`).
// Used to point the replayed registration burst at whatever nick the attaching
// client asked for, ZNC-style, before we NICK it over to the live one. The burst
// is stored as it came off the wire, so a leading tag block is stepped over
// rather than read as an unprefixed line (#892).
export function rewriteNumericTarget(line: string, nick: string): string {
  // [\s\S] instead of `.` so a stray trailing CR can't stop the tail group
  // short of `$` and silently skip the rewrite.
  const m = /^((?:@\S+ )?:\S+ \S+ )\S+([\s\S]*)$/.exec(line);
  if (!m) return line;
  return `${m[1]}${nick}${m[2]}`;
}

// A relayed line that may be a NICK, for a look before parsing. The command is
// case-insensitive on the wire, as every IRC command is.
export const SELF_NICK_HINT = / nick /i;
// The same look-before-parsing for a channel rename.
export const RENAME_HINT = / rename /i;

// The old name, the new one and the reason when `line` is a server's RENAME
// (draft/channel-rename), else null. The reason is optional: the spec has the
// server always send one, empty when there is none, and ergo leaves it off.
// 'ignored' for a RENAME the connection did not act on, which no client is
// sent: passed through, it would read as a rename that happened.
export function channelRename(
  line: string,
): { from: string; to: string; reason: string } | 'ignored' | null {
  const msg = parseLine(line);
  if (!msg || msg.command !== 'RENAME') return null;
  const [from, to, reason = ''] = msg.params;
  // The connection's own tests (IrcConnection.onRenameLine): a line it did not
  // act on is not a rename to tell a client about. One inside a batch is
  // history, not news.
  if (msg.tags.some((tag) => tag === 'batch' || tag.startsWith('batch='))) return 'ignored';
  if (!isChannelTarget(from) || !isChannelTarget(to) || /[\s,]/.test(to)) return 'ignored';
  return { from, to, reason };
}

// The new nick when `line` is a NICK from `self` — the nick a client knows
// itself by, compared under the network's casemapping — else null.
export function selfNickChange(
  line: string,
  self: string | null,
  networkId: number,
): string | null {
  if (!self) return null;
  const m = /^(?:@\S+ )?:([^!@\s]+)\S* NICK :?(\S+)/i.exec(line);
  if (!m || foldTargetFor(networkId, m[1]) !== foldTargetFor(networkId, self)) return null;
  return m[2];
}

/**
 * Filter one raw upstream line before it is relayed: drop the connection
 * plumbing Lurker handles itself. What each client may then receive is up to
 * its ClientLineFilter. Returns null to drop the line.
 */
export function filterRelayLine(line: string): string | null {
  // irc-framework's raw event line keeps its trailing CR — strip it so the
  // relayed copy doesn't carry a stray control char into our own CRLF framing.
  line = line.replace(/[\r\n]+$/, '');
  let afterPrefix = line;
  if (afterPrefix.startsWith('@')) {
    const sp = afterPrefix.indexOf(' ');
    if (sp === -1) return null;
    afterPrefix = afterPrefix.slice(sp + 1);
  }
  if (afterPrefix.startsWith(':')) {
    const sp = afterPrefix.indexOf(' ');
    if (sp === -1) return null;
    afterPrefix = afterPrefix.slice(sp + 1);
  }
  const command = (afterPrefix.split(' ', 1)[0] || '').toUpperCase();
  if (RELAY_DROP.has(command)) return null;
  return line;
}

// The `@tags :prefix ` a server line starts with, either part optional, so the
// rest of a relayed line can be rewritten.
export function lineHead(line: string): string {
  let head = '';
  let rest = line;
  for (const sigil of ['@', ':']) {
    if (!rest.startsWith(sigil)) continue;
    const sp = rest.indexOf(' ');
    if (sp === -1) return head;
    head += rest.slice(0, sp + 1);
    rest = rest.slice(sp + 1);
  }
  return head;
}

// Default IRC prefix ladder, used when the network's ISUPPORT PREFIX isn't
// available (attached while upstream is still registering).
export const DEFAULT_PREFIXES: Array<{ mode: string; symbol: string }> = [
  { mode: 'q', symbol: '~' },
  { mode: 'a', symbol: '&' },
  { mode: 'o', symbol: '@' },
  { mode: 'h', symbol: '%' },
  { mode: 'v', symbol: '+' },
];

/**
 * Every prefix symbol a member's modes earn, highest rank first (`@+` for +ov).
 * The client filter cuts it to the highest one for a client without
 * multi-prefix.
 */
export function memberPrefixSymbols(
  memberModes: string[],
  prefixes: Array<{ mode: string; symbol: string }> = DEFAULT_PREFIXES,
): string {
  return prefixes
    .filter((p) => memberModes.includes(p.mode))
    .map((p) => p.symbol)
    .join('');
}

/** Chunk a NAMES membership list into 353 lines under the 512-byte wire cap. */
export function buildNamesLines(nick: string, channel: string, names: string[]): string[] {
  const base = `:${SERVER_NAME} 353 ${nick} = ${channel} :`;
  const budget = Math.max(64, 480 - base.length);
  const lines: string[] = [];
  let chunk: string[] = [];
  let len = 0;
  for (const name of names) {
    const add = chunk.length === 0 ? name.length : name.length + 1;
    if (len + add > budget && chunk.length > 0) {
      lines.push(base + chunk.join(' '));
      chunk = [];
      len = 0;
    }
    chunk.push(name);
    len += chunk.length === 1 ? name.length : add;
  }
  if (chunk.length > 0) lines.push(base + chunk.join(' '));
  lines.push(`:${SERVER_NAME} 366 ${nick} ${channel} :End of /NAMES list.`);
  return lines;
}

/**
 * Join network names onto `head`, dropping the tail as `+N more` so the result
 * fits `budget` bytes.
 *
 * Network names are unbounded TEXT (no length cap on create, unlike API token
 * names) and an account may hold any number of them, so a bare join can push
 * these lines past the 512-byte wire cap — where clients truncate or drop them,
 * defeating the point of listing the networks at all. Same hazard buildNamesLines
 * chunks NAMES to avoid; one line suffices here because this is advice, not data.
 * Counted in bytes, not code units: names can be multi-byte and the wire cap is
 * bytes. The trailing trim is the backstop for a single pathological name.
 */
/** `text` cut to `budget` bytes, marked when it was cut. */
export function clampToBudget(text: string, budget: number): string {
  if (Buffer.byteLength(text) <= budget) return text;
  const marker = '…';
  // The marker is 3 bytes of the budget, not one character of it, and the cut
  // runs over code points so it can't split a surrogate pair (an emoji in a
  // server's ban reason) into a lone half.
  const room = budget - Buffer.byteLength(marker);
  if (room <= 0) return '';
  let out = '';
  for (const ch of text) {
    if (Buffer.byteLength(out) + Buffer.byteLength(ch) > room) break;
    out += ch;
  }
  return `${out}${marker}`;
}

export function withNetworkList(head: string, names: string[], budget: number): string {
  let out = head;
  let shown = 0;
  for (const name of names) {
    const piece = shown === 0 ? name : `, ${name}`;
    const hidden = names.length - shown - 1;
    const tail = hidden > 0 ? `, +${hidden} more` : '';
    if (shown > 0 && Buffer.byteLength(out + piece + tail) > budget) break;
    out += piece;
    shown += 1;
  }
  if (names.length > shown) out += `, +${names.length - shown} more`;
  // A whole code point at a time, so the trim can't leave half an emoji (#1038).
  while (Buffer.byteLength(out) > budget && out.length > head.length + 1) {
    out = out.slice(0, out.codePointAt(out.length - 2)! > 0xffff ? -2 : -1);
  }
  return out;
}
