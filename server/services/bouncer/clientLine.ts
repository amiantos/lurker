// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Reading what a client sends: its lines, and the login it authenticates with.

import { MAX_CLIENT_TAG_BYTES } from './constants.js';

export interface ParsedClientLine {
  command: string;
  params: string[];
  // Client-only (`+`-prefixed) tags as sent, joined by `;` with no leading `@`.
  // Server-authoritative tags (time, account, msgid, label, batch) are dropped,
  // as in soju's copyClientTags.
  clientTags?: string;
}

export function parseClientLine(raw: string): ParsedClientLine | null {
  // eslint-disable-next-line no-control-regex
  let line = raw.replace(/[\r\n\u0000]/g, '');
  let clientTags: string | undefined;
  if (line.startsWith('@')) {
    const sp = line.indexOf(' ');
    if (sp === -1) return null;
    const kept = line
      .slice(1, sp)
      .split(';')
      .filter((t) => t.startsWith('+') && t.length > 1);
    // IRCv3 caps the client-tag section at 4096 bytes. The network drops an oversized
    // line and with it the upstream socket every session on the account
    // shares, so over the limit the line goes out tagless.
    const joined = kept.join(';');
    if (kept.length > 0 && joined.length <= MAX_CLIENT_TAG_BYTES) clientTags = joined;
    line = line.slice(sp + 1);
  }
  line = line.replace(/^ +/, '');
  if (line.startsWith(':')) {
    const sp = line.indexOf(' ');
    if (sp === -1) return null;
    line = line.slice(sp + 1).replace(/^ +/, '');
  }
  if (!line) return null;
  let trailing: string | null = null;
  let head = line;
  if (line.startsWith(':')) return null;
  const ti = line.indexOf(' :');
  if (ti !== -1) {
    trailing = line.slice(ti + 2);
    head = line.slice(0, ti);
  }
  const parts = head.split(' ').filter(Boolean);
  if (parts.length === 0) return null;
  const command = parts.shift()!.toUpperCase();
  const params = parts;
  if (trailing !== null) params.push(trailing);
  return { command, params, clientTags };
}

export function rebuildLine({ command, params, clientTags }: ParsedClientLine): string {
  const prefix = clientTags ? `@${clientTags} ` : '';
  if (params.length === 0) return prefix + command;
  const head = params.slice(0, -1);
  const last = params[params.length - 1];
  const needsTrailing = last === '' || last.includes(' ') || last.startsWith(':');
  return prefix + [command, ...head, needsTrailing ? `:${last}` : last].join(' ');
}

export interface ParsedLogin {
  username: string;
  network: string | null;
  client: string | null;
}

// `username[/network][@client]`, as soju's unmarshalUsername: `/` and `@` may
// come in either order, and the first separator ends the username. `@client`
// is parsed for parity and unused.
export function unmarshalLogin(raw: string): ParsedLogin {
  let username = raw;
  let network: string | null = null;
  let client: string | null = null;
  const i = raw.search(/[/@]/);
  const j = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('@'));
  if (i >= 0) username = raw.slice(0, i);
  if (j >= 0) {
    if (raw[j] === '@') client = raw.slice(j + 1) || null;
    else network = raw.slice(j + 1) || null;
  }
  if (i >= 0 && j >= 0 && i < j) {
    if (raw[i] === '@') client = raw.slice(i + 1, j) || null;
    else network = raw.slice(i + 1, j) || null;
  }
  return { username, network, client };
}

export interface BouncerCredentials {
  username: string;
  secret: string;
  network: string | null;
}

// PASS carries `user[/network][@client]:secret` (ZNC shape); when PASS is just
// the secret, the login (and optional `/network`) rides the USER field instead.
export function parseBouncerCredentials(
  pass: string,
  userField: string | null,
): BouncerCredentials | null {
  let loginPart = '';
  let secret = pass;
  const colon = pass.indexOf(':');
  if (colon !== -1) {
    loginPart = pass.slice(0, colon);
    secret = pass.slice(colon + 1);
  }
  if (!loginPart) loginPart = userField || '';
  const parsed = unmarshalLogin(loginPart);
  let network = parsed.network;
  // The network may ride the USER field while the login came from PASS.
  if (!network && userField) network = unmarshalLogin(userField).network;
  if (!parsed.username || !secret) return null;
  return { username: parsed.username, secret, network };
}
