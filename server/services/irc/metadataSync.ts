// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { envInt as reconnectEnvInt } from '../../utils/envInt.js';

// Keys bouncer clients may add to the socket's subscription beyond Lurker's own.
export const MAX_EXTRA_METADATA_KEYS = 64;
// How long after a peer's JOIN their metadata is asked for (#1246). A run of
// JOINs is one query whatever this is (the second finds them in a channel of
// ours already); the wait is for a join-and-part — a bot's probe, a
// mis-click — to go unasked, and a nick regained on identify to be asked by
// its final name. Tests shorten it.
export function peerJoinSyncDelaySec(): number {
  return reconnectEnvInt('LURKER_METADATA_JOIN_SYNC_MS', 1000) / 1000;
}

// How long changed metadata records wait before their rows are written
// (#1246): a channel's SYNC at connect is hundreds of lines over many ticks,
// and one transaction. Tests shorten it.
export function metadataFlushDelayMs(): number {
  return reconnectEnvInt('LURKER_METADATA_FLUSH_MS', 1000);
}

export interface PendingMetadataSync {
  timer: ReturnType<typeof setTimeout>;
  peerJoin: boolean;
}

// A peer-join sync from the ask to its end: the nick as last known (a rename
// moves it) and the keys set since the ask.
export interface PeerSync {
  nick: string;
  seen: Set<string>;
}

// A `*ALL` or channel SYNC from the ask to its end (#1246): the nicks it
// speaks for — the members as the line went out — and the keys set on each
// since. A whole reply confirms every record in scope: keys it didn't name
// are gone. Without it a kept record never hears what a peer unset while we
// were away.
export interface MetadataSweep {
  scope: Set<string>;
  seen: Map<string, Set<string>>;
}

// Bytes of keys on one SUB line: room for `METADATA * SUB `, CRLF and one more
// long key under the 512-byte line limit.
const MAX_SUB_LINE_KEY_BYTES = 400;

// `METADATA * SUB k1 k2 …`, as many lines as the keys need.
export function subLines(keys: string[]): string[] {
  const lines: string[] = [];
  let current = '';
  for (const key of keys) {
    const next = current ? `${current} ${key}` : key;
    if (current && Buffer.byteLength(next) > MAX_SUB_LINE_KEY_BYTES) {
      lines.push(`METADATA * SUB ${current}`);
      current = key;
    } else {
      current = next;
    }
  }
  if (current) lines.push(`METADATA * SUB ${current}`);
  return lines;
}
