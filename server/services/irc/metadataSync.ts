// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { envInt as reconnectEnvInt } from '../../utils/envInt.js';

// Keys bouncer clients may add to the socket's subscription beyond Lurker's own.
export const MAX_EXTRA_METADATA_KEYS = 64;
// Delay between a peer's JOIN and the metadata query (#1246), so a
// join-and-part goes unasked and a nick regained on identify is asked by its
// final name.
export function peerJoinSyncDelaySec(): number {
  return reconnectEnvInt('LURKER_METADATA_JOIN_SYNC_MS', 1000) / 1000;
}

// Delay before changed metadata records are written (#1246), so a connect-time
// SYNC of hundreds of lines is one transaction.
export function metadataFlushDelayMs(): number {
  return reconnectEnvInt('LURKER_METADATA_FLUSH_MS', 1000);
}

export interface PendingMetadataSync {
  timer: ReturnType<typeof setTimeout>;
  peerJoin: boolean;
}

// A peer-join sync in flight: the nick as last known (a rename moves it) and
// the keys set since the ask.
export interface PeerSync {
  nick: string;
  seen: Set<string>;
}

// A `*ALL` or channel SYNC in flight (#1246): the members when the line went
// out and the keys set on each since. A whole reply confirms the scope: a kept
// key it didn't name was unset while disconnected.
export interface MetadataSweep {
  scope: Set<string>;
  seen: Map<string, Set<string>>;
}

// Bytes of keys on one SUB line: room for `METADATA * SUB `, CRLF and one more
// long key under the 512-byte line limit.
const MAX_SUB_LINE_KEY_BYTES = 400;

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
