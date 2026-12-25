// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Rewriting the network's lines for a client: targets, renames, NAMES, the
// network list.

import { foldTargetFor } from '../../db/buffers.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { parseLine } from './bouncerClientFilter.js';
import { SERVER_NAME, RELAY_DROP } from './constants.js';

// Rewrite the target-nick param of a server numeric (`[@tags ]:prefix NNN nick …`).
// The replayed burst is stored as it came off the wire, so a leading tag block
// is stepped over (#892).
export function rewriteNumericTarget(line: string, nick: string): string {
  // [\s\S], not `.`: a trailing CR would stop `.` short of `$` and skip the rewrite.
  const m = /^((?:@\S+ )?:\S+ \S+ )\S+([\s\S]*)$/.exec(line);
  if (!m) return line;
  return `${m[1]}${nick}${m[2]}`;
}

// Cheap pre-parse tests. IRC commands are case-insensitive on the wire.
export const SELF_NICK_HINT = / nick /i;
export const RENAME_HINT = / rename /i;

// Null when `line` is not a RENAME (draft/channel-rename). The reason is
// optional: the spec requires one, ergo leaves it off. 'ignored' is a RENAME
// the connection did not act on, which must not be relayed to a client.
export function channelRename(
  line: string,
): { from: string; to: string; reason: string } | 'ignored' | null {
  const msg = parseLine(line);
  if (!msg || msg.command !== 'RENAME') return null;
  const [from, to, reason = ''] = msg.params;
  // Mirrors IrcConnection.onRenameLine. A RENAME inside a batch is history.
  if (msg.tags.some((tag) => tag === 'batch' || tag.startsWith('batch='))) return 'ignored';
  if (!isChannelTarget(from) || !isChannelTarget(to) || /[\s,]/.test(to)) return 'ignored';
  return { from, to, reason };
}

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

/** Null drops the line: connection plumbing Lurker handles itself. */
export function filterRelayLine(line: string): string | null {
  // irc-framework's raw event line keeps its trailing CR.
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

// The `@tags :prefix ` a server line starts with, either part optional.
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

// Used when the network's ISUPPORT PREFIX is not known yet (attached while
// upstream is still registering).
export const DEFAULT_PREFIXES: Array<{ mode: string; symbol: string }> = [
  { mode: 'q', symbol: '~' },
  { mode: 'a', symbol: '&' },
  { mode: 'o', symbol: '@' },
  { mode: 'h', symbol: '%' },
  { mode: 'v', symbol: '+' },
];

/** Every prefix symbol a member's modes earn, highest rank first (`@+` for +ov). */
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

/** `text` cut to `budget` bytes, marked when it was cut. */
export function clampToBudget(text: string, budget: number): string {
  if (Buffer.byteLength(text) <= budget) return text;
  const marker = '…';
  // The cut runs over code points so it cannot split a surrogate pair.
  const room = budget - Buffer.byteLength(marker);
  if (room <= 0) return '';
  let out = '';
  for (const ch of text) {
    if (Buffer.byteLength(out) + Buffer.byteLength(ch) > room) break;
    out += ch;
  }
  return `${out}${marker}`;
}

// Network names are unbounded and may be multi-byte, so a bare join can pass
// the 512-byte wire cap. Counted in bytes, not code units; the rest is `+N more`.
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
  // Backstop for a single over-long name. Trims a whole code point at a time so
  // it cannot leave half an emoji (#1038).
  while (Buffer.byteLength(out) > budget && out.length > head.length + 1) {
    out = out.slice(0, out.codePointAt(out.length - 2)! > 0xffff ? -2 : -1);
  }
  return out;
}
