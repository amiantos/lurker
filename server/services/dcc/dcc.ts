// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// DCC wire parsing and building. DCC rides CTCP: this handles the body after
// the `DCC` keyword. Secure DCC (#1157) has no spec; KVIrc's SSEND/SCHAT are
// the reference. RESUME and ACCEPT keep their names under TLS.

import fs from 'fs';
import net from 'net';
import zlib from 'zlib';
import { isBlockedIpLiteral } from '../../utils/ipGuard.js';
import { sanitizeDccFilename } from './dccPaths.js';

/** `filename` is raw and unsanitised; path safety is the storage layer's job.
 *  `passive` (port 0): the sender is firewalled and the receiver listens;
 *  `token` correlates the reply. `size` can exceed 4 GiB. */
export interface DccSend {
  kind: 'send';
  filename: string;
  host: string;
  port: number;
  size: number;
  token: number | null;
  passive: boolean;
  /** `SSEND`: the transfer runs over TLS (#1157). */
  secure: boolean;
}

/** The sender's reply to a `DCC RESUME`, confirming it resumes from `position`. */
export interface DccAccept {
  kind: 'accept';
  filename: string;
  port: number;
  position: number;
  token: number | null;
}

/** A receiver asking to resume an offered file from `position`. `port` is the
 *  offer's port, or 0 with the offer's token for a passive offer. */
export interface DccResume {
  kind: 'resume';
  filename: string;
  port: number;
  position: number;
  token: number | null;
}

/** `host`/`port` are where the offerer listens; `passive` (port 0) means the
 *  offerer is firewalled and the receiver listens, correlated by `token`. */
export interface DccChat {
  kind: 'chat';
  protocol: string;
  host: string;
  port: number;
  token: number | null;
  passive: boolean;
  /** `SCHAT`: the chat runs over TLS (#1157). */
  secure: boolean;
}

export type DccParse =
  | DccSend
  | DccAccept
  | DccResume
  | DccChat
  | { kind: 'unsupported'; subtype: string }
  | { kind: 'invalid'; reason: string };

/** Non-negative integer or null. A size may exceed 2^32, so the only ceiling
 *  is the safe-integer range. */
function parseUint(s: string): number | null {
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Decodes a DCC address field, or null if malformed: the classic IPv4 as a
 * uint32 in network byte order, a dotted quad, or an IPv6 literal.
 */
export function decodeDccAddress(addr: string): string | null {
  const s = addr.trim();
  if (s === '') return null;
  // net.isIPv6, not a character class: that let `:::` and `f:f:f` reach the dialler.
  if (s.includes(':')) return net.isIPv6(s) ? s : null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    return s.split('.').every((o) => Number(o) <= 255) ? s : null;
  }
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return null;
    return `${(n >>> 24) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
  }
  return null;
}

/** Parses the body of a CTCP DCC request, everything after the `DCC` keyword. */
export function parseDcc(args: string): DccParse {
  const body = args.trim();
  if (body === '') return { kind: 'invalid', reason: 'empty DCC body' };
  const sp = body.indexOf(' ');
  const subtype = (sp === -1 ? body : body.slice(0, sp)).toUpperCase();
  const rest = sp === -1 ? '' : body.slice(sp + 1).trim();
  if (subtype === 'ACCEPT') return parseDccResumeLike('accept', rest);
  if (subtype === 'RESUME') return parseDccResumeLike('resume', rest);
  // KVIrc's prefix letters, in any order: `S` for TLS, `T` for turbo. A turbo
  // transfer has no ACKs, so it stays unsupported in every spelling.
  const m = /^([ST]{0,2})(SEND|CHAT)$/.exec(subtype);
  if (m && !m[1].includes('T')) {
    const secure = m[1].includes('S');
    return m[2] === 'SEND' ? parseDccSend(rest, secure) : parseDccChat(rest, secure);
  }
  return { kind: 'unsupported', subtype };
}

// `DCC CHAT <protocol> <ip> <port> [token]`. `protocol` is not checked: irssi,
// HexChat, HexDroid and repartee ignore it, and only WeeChat validates it.
// Fields past the token are ignored, as irssi does.
function parseDccChat(rest: string, secure: boolean): DccParse {
  if (rest === '') return { kind: 'invalid', reason: 'missing DCC CHAT parameters' };
  const fields = rest.split(/\s+/).filter(Boolean);
  if (fields.length < 3) {
    return { kind: 'invalid', reason: 'expected <protocol> <ip> <port> [token]' };
  }
  const [protocol, hostStr, portStr, tokenStr] = fields;
  const host = decodeDccAddress(hostStr);
  if (host === null) return { kind: 'invalid', reason: `bad address: ${hostStr}` };
  const port = parseUint(portStr);
  if (port === null || port > 65535) return { kind: 'invalid', reason: `bad port: ${portStr}` };
  let token: number | null = null;
  if (tokenStr !== undefined) {
    token = parseUint(tokenStr);
    if (token === null) return { kind: 'invalid', reason: `bad token: ${tokenStr}` };
  }
  // Port 0 is passive only with a token to correlate the reply. Without one the
  // offer is malformed and must never be dialled (HexChat: dcc.c:2500-2504).
  if (port === 0 && token === null) {
    return { kind: 'invalid', reason: 'passive DCC CHAT offer carries no token' };
  }
  return { kind: 'chat', protocol, host, port, token, passive: port === 0, secure };
}

// `DCC ACCEPT <filename> <port> <position> [token]`; `DCC RESUME` has the same
// fields. The port is the original offer's.
function parseDccResumeLike(kind: 'accept' | 'resume', rest: string): DccParse {
  if (rest === '') {
    return { kind: 'invalid', reason: `missing DCC ${kind.toUpperCase()} parameters` };
  }
  return parseNamed(rest, 2, 3, (filename, fields) => {
    const [portStr, posStr, tokenStr] = fields;
    const port = parseUint(portStr);
    if (port === null || port > 65535) return { kind: 'invalid', reason: `bad port: ${portStr}` };
    const position = parseUint(posStr);
    if (position === null) return { kind: 'invalid', reason: `bad position: ${posStr}` };
    let token: number | null = null;
    if (tokenStr !== undefined) {
      token = parseUint(tokenStr);
      if (token === null) return { kind: 'invalid', reason: `bad token: ${tokenStr}` };
    }
    return { kind, filename, port, position, token };
  });
}

/**
 * Splits `<file> <fields…>`. A quoted name carries spaces; unquoted, the name
 * is the first token. irssi and halloy never quote a passive reply, so when
 * that read fails the fields are taken from the right, longest set first.
 */
function parseNamed(
  rest: string,
  min: number,
  max: number,
  read: (filename: string, fields: string[], fromRight: boolean) => DccParse,
): DccParse {
  if (rest.startsWith('"')) {
    const end = rest.indexOf('"', 1);
    if (end === -1) return { kind: 'invalid', reason: 'unterminated quoted filename' };
    const filename = rest.slice(1, end);
    if (filename === '') return { kind: 'invalid', reason: 'empty filename' };
    const fields = rest
      .slice(end + 1)
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (fields.length < min || fields.length > max) {
      return { kind: 'invalid', reason: `expected ${min}-${max} fields after the filename` };
    }
    return read(filename, fields, false);
  }
  // ASCII spaces only: the separator is a space, and a name can hold other
  // whitespace (a U+00A0 irssi sends as is) that must stay in it.
  const words = rest.split(/ +/).filter(Boolean);
  if (words.length < 1 + min) {
    return { kind: 'invalid', reason: `expected ${min}-${max} fields after the filename` };
  }
  let first: DccParse | null = null;
  if (words.length - 1 <= max) {
    first = read(words[0], words.slice(1), false);
    if (first.kind !== 'invalid') return first;
  }
  for (let n = max; n >= min; n--) {
    if (words.length - n < 2) continue; // one word of name is the read above
    const parsed = read(words.slice(0, -n).join(' '), words.slice(-n), true);
    if (parsed.kind !== 'invalid') return parsed;
  }
  return first ?? { kind: 'invalid', reason: `expected ${min}-${max} fields after the filename` };
}

function parseDccSend(rest: string, secure: boolean): DccParse {
  if (rest === '') return { kind: 'invalid', reason: 'missing DCC SEND parameters' };
  return parseNamed(rest, 3, 4, (filename, fields, fromRight) => {
    const [hostStr, portStr, sizeStr, tokenStr] = fields;
    const host = decodeDccAddress(hostStr);
    if (host === null) return { kind: 'invalid', reason: `bad address: ${hostStr}` };
    // Read from the right, a number in the name lands in the address field
    // (`track 12 …` reads 12 as 0.0.0.12). No peer is in 0.0.0.0/8.
    if (fromRight && host.startsWith('0.')) {
      return { kind: 'invalid', reason: `bad address: ${hostStr}` };
    }
    const port = parseUint(portStr);
    if (port === null || port > 65535) return { kind: 'invalid', reason: `bad port: ${portStr}` };
    const size = parseUint(sizeStr);
    if (size === null) return { kind: 'invalid', reason: `bad size: ${sizeStr}` };
    let token: number | null = null;
    if (tokenStr !== undefined) {
      token = parseUint(tokenStr);
      if (token === null) return { kind: 'invalid', reason: `bad token: ${tokenStr}` };
    }
    // Port 0 without a token cannot be answered. HexDroid drops it too.
    if (port === 0 && token === null) {
      return { kind: 'invalid', reason: 'passive DCC SEND offer carries no token' };
    }
    return { kind: 'send', filename, host, port, size, token, passive: port === 0, secure };
  });
}

// Builders return the CTCP body after `DCC`; the caller frames it.
// An active CHAT offer is exactly five tokens, `DCC` included: HexChat reads a sixth on a
// non-zero port as the third leg of a passive handshake and answers malformed.
// The protocol token is lowercase `chat`, as most clients and znc's bouncedcc send.

/** IPv4 as a decimal uint32 in network byte order, an IPv6 literal verbatim,
 *  null otherwise. irssi and HexChat misread a dotted quad; repartee refuses it. */
export function encodeDccAddress(host: string): string | null {
  const h = host.trim();
  // net.isIPv6 rejects `1.2.3.4:5`, a host:port pasted into LURKER_DCC_EXTERNAL_HOST.
  if (h.includes(':')) return net.isIPv6(h) ? h : null;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return null;
  const o = m.slice(1).map((x) => Number(x));
  if (o.some((x) => x > 255)) return null;
  const n = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
  return String(n);
}

/** A file's name in an outgoing offer (#1086): whitespace becomes `_` because
 *  Quassel and znc's bouncedcc split a quoted name on spaces, and irssi and
 *  halloy answer a passive offer with the name unquoted; WeeChat and KVIrc send
 *  `_` by default too. No `"` either, for receivers that do quote. */
export function dccWireFilename(name: string): string {
  return sanitizeDccFilename(name).replace(/"/g, "'").replace(/\s/g, '_');
}

/** KVIrc's `S` prefix marks a transfer over TLS (#1157). */
function dccVerb(verb: 'SEND' | 'CHAT', secure: boolean): string {
  return secure ? `S${verb}` : verb;
}

/** `file` is already in its wire form (dccWireFilename). */
export function buildDccSend(
  file: string,
  host: string,
  port: number,
  size: number,
  secure = false,
): string | null {
  const addr = encodeDccAddress(host);
  if (addr === null) return null;
  return `${dccVerb('SEND', secure)} ${file} ${addr} ${port} ${size}`;
}

/** Passive offer: the receiver listens and replies with a SEND carrying its
 *  address, port and the token. The address is a placeholder it ignores. */
export function buildDccSendPassive(
  file: string,
  size: number,
  token: number,
  secure = false,
): string {
  return `${dccVerb('SEND', secure)} ${file} ${encodeDccAddress(PASSIVE_DCC_FAKE_HOST)} 0 ${size} ${token}`;
}

/** A peer's filename echoed as written, quoted when it has a space: irssi,
 *  halloy and HexDroid find their offer by exact name. An ASCII space only,
 *  the one parseNamed splits on. */
function echoDccFilename(name: string): string {
  return name.includes(' ') ? `"${name}"` : name;
}

/** The answer to a peer's passive `DCC SEND` (#1145), echoing its name, size
 *  and token: irssi drops the send on a wrong token, HexDroid checks the size,
 *  HexChat refuses size 0. An `SSEND` is answered with `SSEND`, as KVIrc reads. */
export function buildDccSendReply(
  file: string,
  host: string,
  port: number,
  size: number,
  token: number,
  secure = false,
): string | null {
  const addr = encodeDccAddress(host);
  if (addr === null) return null;
  return `${dccVerb('SEND', secure)} ${echoDccFilename(file)} ${addr} ${port} ${size} ${token}`;
}

/** `port` is the offer's (0 for passive), with its token for a passive offer:
 *  irssi matches by port then token, HexChat and KVIrc by token. */
export function buildDccResume(
  file: string,
  port: number,
  position: number,
  token: number | null,
): string {
  const head = `RESUME ${echoDccFilename(file)} ${port} ${position}`;
  return token === null ? head : `${head} ${token}`;
}

/** The port is the RESUME's own, not 0: WeeChat matches the ACCEPT against the
 *  port it listens on. An active ACCEPT carries no token, which WeeChat would
 *  read as passive. */
export function buildDccAccept(
  file: string,
  port: number,
  position: number,
  token: number | null,
): string {
  return token === null
    ? `ACCEPT ${file} ${port} ${position}`
    : `ACCEPT ${file} ${port} ${position} ${token}`;
}

/** The file named by irssi's `DCC REJECT SEND <file>` CTCP reply to a declined
 *  offer, or null for anything else. */
export function parseDccRejectSend(body: string): string | null {
  const m = /^REJECT\s+SEND\s+(.+)$/i.exec(body.trim());
  if (!m) return null;
  const file = m[1].trim();
  return file.startsWith('"') && file.endsWith('"') && file.length > 1 ? file.slice(1, -1) : file;
}

/** The second token stays `chat` for `SCHAT` too, as in KVIrc's own offer (#1157). */
export function buildDccChat(host: string, port: number, secure = false): string | null {
  const addr = encodeDccAddress(host);
  if (addr === null) return null;
  return `${dccVerb('CHAT', secure)} chat ${addr} ${port}`;
}

/** Passive offer: the peer listens and replies. */
export function buildDccChatPassive(host: string, token: number, secure = false): string | null {
  const addr = encodeDccAddress(host);
  if (addr === null) return null;
  return `${dccVerb('CHAT', secure)} chat ${addr} 0 ${token}`;
}

/** The reply to a peer's passive `DCC CHAT`. An `SCHAT` is answered with
 *  `SCHAT`: KVIrc takes TLS from the reply's verb, so a plain `CHAT` would have
 *  it dial the TLS listener in the clear. */
export function buildDccChatReverse(
  host: string,
  port: number,
  token: number,
  secure = false,
): string | null {
  const addr = encodeDccAddress(host);
  if (addr === null) return null;
  return `${dccVerb('CHAT', secure)} chat ${addr} ${port} ${token}`;
}

/**
 * The placeholder address in a passive offer. The peer ignores it, but some
 * receivers reject an unroutable one; 1.1.1.1 is what irssi and repartee send.
 */
export const PASSIVE_DCC_FAKE_HOST = '1.1.1.1';

/**
 * Accepts both action dialects: bare `\x01ACTION waves\x01` (mIRC, WeeChat,
 * HexChat) and irssi's ircII form behind a `CTCP_MESSAGE ` or `CTCP_REPLY `
 * prefix; only the bare form is sent. A non-ACTION CTCP is unwrapped to its
 * payload, matching WeeChat.
 */
export function parseDccChatLine(line: string): { text: string; action: boolean } {
  let body = line;
  for (const prefix of ['CTCP_MESSAGE ', 'CTCP_REPLY ']) {
    if (body.startsWith(prefix)) {
      body = body.slice(prefix.length);
      break;
    }
  }
  if (body.length >= 2 && body.startsWith('\u0001') && body.endsWith('\u0001')) {
    const inner = body.slice(1, -1);
    if (/^ACTION(\s|$)/i.test(inner)) {
      return { text: inner.slice(6).replace(/^\s/, ''), action: true };
    }
    return { text: inner, action: false };
  }
  return { text: body, action: false };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

export function formatDccOfferLine(nick: string, offer: DccSend): string {
  const mode = offer.passive ? ' (passive)' : '';
  const verb = offer.secure ? 'DCC SSEND (secure)' : 'DCC SEND';
  return `${nick} offered "${offer.filename}" (${formatBytes(offer.size)}) via ${verb}${mode}`;
}

/**
 * The address comes from the peer's offer and is dialled directly, so internal
 * ranges are refused (SSRF). The LURKER_DCC_ALLOW_PRIVATE_HOSTS opt-in is the
 * caller's check (dccConfig), not this function's.
 */
export function isBlockedDccHost(host: string): boolean {
  return isBlockedIpLiteral(host);
}

// CRC32 (IEEE 802.3), the variant release filenames embed. Native zlib.crc32
// keeps a multi-GB transfer off a byte-by-byte JS loop.

/** Seed with 0; composes across chunks. */
export function crc32Update(crc: number, buf: Buffer): number {
  return zlib.crc32(buf, crc) >>> 0;
}

/** Streamed so a large file never sits in memory. Used after a resume, whose
 *  running CRC covers only the appended bytes (#1082). */
export async function crc32OfFile(filePath: string): Promise<number> {
  let crc = 0;
  for await (const chunk of fs.createReadStream(filePath)) crc = crc32Update(crc, chunk as Buffer);
  return crc;
}

export function crc32Hex(crc: number): string {
  return (crc >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

/**
 * The CRC32 a release filename embeds, e.g.
 * `[HorribleSubs] Show - 01 [1080p][A1B2C3D4].mkv`, as uppercase hex, or null.
 */
export function parseCrcFromFilename(name: string): string | null {
  // Anchored to the end so a release-group or resolution tag is not read as a CRC.
  const m = /[[(]([0-9A-Fa-f]{8})[\])](?:\.[^\])]*)?$/.exec(name);
  return m ? m[1].toUpperCase() : null;
}
