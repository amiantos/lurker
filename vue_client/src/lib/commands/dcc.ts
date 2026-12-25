// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Parser for the /dcc command (#270). The transfer verbs are user-wide; chat
// and send are per-network, so the caller refuses them from the system buffer.

import { isSinglePeerTarget } from '../../../../shared/channels.js';

export type DccCommand =
  | { kind: 'list' }
  | { kind: 'files' }
  | { kind: 'accept'; id: number }
  | { kind: 'reject'; id: number }
  | { kind: 'cancel'; id: number }
  | { kind: 'download'; id: number }
  | { kind: 'delete'; id: number }
  /** A queued XDCC pack that ended without its file, asked for again (#1085). */
  | { kind: 'retry'; id: number }
  /** One transfer by id, or null for every finished one. */
  | { kind: 'clear'; id: number | null }
  /** `file` is a name, or an id as /dcc files shows it; null to pick one.
   *  `secure` (#1157) sends over TLS, KVIrc's SSEND. */
  | { kind: 'send'; nick: string; passive: boolean; secure: boolean; file: string | null }
  /** `secure` (#1157) chats over TLS, KVIrc's SCHAT. */
  | { kind: 'chat'; nick: string; passive: boolean; secure: boolean }
  | { kind: 'chatClose'; nick: string }
  | { kind: 'error'; message: string };

const ACCEPT = new Set(['accept', 'ok', 'yes', 'get']);
const REJECT = new Set(['reject', 'deny', 'no']);
const CANCEL = new Set(['cancel', 'abort', 'stop']);
const LIST = new Set(['list', 'ls']);
const FILES = new Set(['files']);
// Not `get`: irssi's `/dcc get` accepts an offer, and it does here too.
const DOWNLOAD = new Set(['download', 'save']);
const DELETE = new Set(['delete', 'rm']);
const RETRY = new Set(['retry']);
const BY_ID: ReadonlyArray<
  [ReadonlySet<string>, 'accept' | 'reject' | 'cancel' | 'download' | 'delete' | 'retry']
> = [
  [ACCEPT, 'accept'],
  [REJECT, 'reject'],
  [CANCEL, 'cancel'],
  [DOWNLOAD, 'download'],
  [DELETE, 'delete'],
  [RETRY, 'retry'],
];

const USAGE =
  'usage: /dcc [list] · /dcc files · /dcc accept|reject|cancel|download|delete|retry <id> · ' +
  '/dcc clear [<id>] · ' +
  '/dcc send [-passive] [-secure] <nick> [<file>] · ' +
  '/dcc chat [-passive] [-secure] <nick> · ' +
  '/dcc close chat <nick>';

// A leading `=` is a DCC-chat buffer name, not a peer. A channel, list or
// STATUSMSG target is refused: the offer would go to the whole channel.
function parseNick(raw: string | undefined): string | null {
  const n = (raw || '').trim();
  if (!n || n.startsWith('=') || !isSinglePeerTarget(n)) return null;
  return n;
}

function parseId(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function parseDccCommand(argLine: string): DccCommand {
  const trimmed = (argLine || '').trim();
  if (!trimmed) return { kind: 'list' };

  const parts = trimmed.split(/\s+/);
  const verb = parts[0].toLowerCase();

  if (LIST.has(verb)) return { kind: 'list' };
  if (FILES.has(verb)) return { kind: 'files' };
  if (verb === 'clear') {
    if (!parts[1]) return { kind: 'clear', id: null };
    const id = parseId(parts[1]);
    return id != null
      ? { kind: 'clear', id }
      : { kind: 'error', message: 'usage: /dcc clear [<id>]' };
  }

  // irssi's syntax: DCC CHAT [-passive] <nick>, DCC CLOSE <type> <nick>. Close
  // is type-first only, so `/dcc close chat bob` never reads "chat" as a nick.
  // `-passive` is opt-in: WeeChat and HexDroid dial port 0 on a passive offer.
  if (verb === 'chat') {
    const flags = parts
      .slice(1)
      .filter((p) => p.startsWith('-'))
      .map((f) => f.toLowerCase());
    const rest = parts.slice(1).filter((p) => !p.startsWith('-'));
    const unknown = flags.find((f) => f !== '-passive' && f !== '-secure');
    if (unknown) {
      return {
        kind: 'error',
        message: `unknown option "${unknown}". usage: /dcc chat [-passive] [-secure] <nick>`,
      };
    }
    // Read literally, `/dcc chat close bob` offers a chat to a peer named "close".
    if (rest.length > 1) {
      return {
        kind: 'error',
        message:
          rest[0].toLowerCase() === 'close'
            ? 'to end a chat: /dcc close chat <nick>'
            : 'usage: /dcc chat [-passive] [-secure] <nick>',
      };
    }
    const nick = parseNick(rest[0]);
    if (!nick) return { kind: 'error', message: 'usage: /dcc chat [-passive] [-secure] <nick>' };
    return {
      kind: 'chat',
      nick,
      passive: flags.includes('-passive'),
      secure: flags.includes('-secure'),
    };
  }
  // irssi's `DCC SEND [-passive] <nick> <file>`, with the file optional. The
  // file is the rest of the line, so a name with spaces needs no quotes.
  if (verb === 'send') {
    const usage = 'usage: /dcc send [-passive] [-secure] <nick> [<file>]';
    let rest = trimmed.slice(parts[0].length).trim();
    let passive = false;
    let secure = false;
    while (rest.startsWith('-')) {
      const flag = rest.split(/\s+/, 1)[0];
      const lower = flag.toLowerCase();
      if (lower === '-passive') passive = true;
      else if (lower === '-secure') secure = true;
      else return { kind: 'error', message: `unknown option "${flag}". ${usage}` };
      rest = rest.slice(flag.length).trim();
    }
    const nickRaw = rest.split(/\s+/, 1)[0];
    const nick = parseNick(nickRaw);
    if (!nick) return { kind: 'error', message: usage };
    const file = rest.slice(nickRaw.length).trim();
    return { kind: 'send', nick, passive, secure, file: file || null };
  }
  if (verb === 'close') {
    const type = (parts[1] || '').toLowerCase();
    if (type === 'chat') {
      const nick = parseNick(parts[2]);
      return nick && !parts[3]
        ? { kind: 'chatClose', nick }
        : { kind: 'error', message: 'usage: /dcc close chat <nick>' };
    }
    // irssi's file-transfer types.
    if (type === 'send' || type === 'get') {
      return {
        kind: 'error',
        message: 'file transfers close by id: /dcc list, then /dcc cancel <id>',
      };
    }
    return { kind: 'error', message: 'usage: /dcc close chat <nick>' };
  }

  const kind = BY_ID.find(([words]) => words.has(verb))?.[1];
  if (kind) {
    const id = parseId(parts[1]);
    if (id == null) return { kind: 'error', message: `usage: /dcc ${kind} <id>` };
    return { kind, id };
  }

  return { kind: 'error', message: `unknown subcommand "${parts[0]}". ${USAGE}` };
}
