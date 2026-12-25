// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The caps the bouncer offers its clients, and its limits and timeouts.

import { REDACTION_CAP } from '../../../shared/redaction.js';
import { EXTENDED_MONITOR_CAPS } from './bouncerClientFilter.js';
import { METADATA_CAP } from '../irc/ircMetadata.js';
import { CHANNEL_RENAME_CAP } from '../../../shared/channelRename.js';

export const SERVER_NAME = 'lurker.bouncer';

// Caps offered whatever network the client binds. Without echo-message the
// echo of a client's own send is suppressed. znc.in/self-message is a marker:
// clients that know it render `:you PRIVMSG peer` lines as their own DMs.
export const SUPPORTED_CAPS = [
  'sasl',
  'server-time',
  'message-tags',
  'echo-message',
  'znc.in/self-message',
  // Without it the BOUNCER NETWORK burst goes out unwrapped.
  'batch',
  'soju.im/bouncer-networks',
  'soju.im/bouncer-networks-notify',
  'draft/chathistory',
  // Served from Lurker's own store, whatever the network has (as soju).
  'draft/event-playback',
  // CAP LS 302 turns it on without a REQ.
  'cap-notify',
  // A network that doesn't send other people's INVITEs just means fewer,
  // which the spec allows (as soju).
  'invite-notify',
  // MARKREAD moves the account's read pointer, shared with the web and iOS apps.
  'draft/read-marker',
  // AWAY before registration, and `AWAY *` for a connection that isn't the
  // user, such as goguma's background sync.
  'draft/pre-away',
];

// Offered only while the bound network has them, since their lines come from
// it (soju's passthroughDownstreamCaps). userhost-in-names is ZNC's addition.
// extended-monitor is offered under both names while the network has either.
// Not offered: labeled-response (#493).
export const PASSTHROUGH_CAPS = [
  'away-notify',
  'account-notify',
  'account-tag',
  'chghost',
  'extended-join',
  'multi-prefix',
  'userhost-in-names',
  ...EXTENDED_MONITOR_CAPS,
  // SUB/UNSUB/SUBS are answered from a per-client list merged onto the
  // network's one subscription; the rest is relayed (#607).
  METADATA_CAP,
  REDACTION_CAP,
  // A client without it gets the spec's fallback, a PART of the old name and
  // a JOIN of the new (#858).
  CHANNEL_RENAME_CAP,
];

// A line that could be metadata, after optional tags and source.
export const METADATA_LINE_RE = /^(?:@\S+ )?(?::\S+ )?(?:METADATA|76\d|77[0-5]) /;

export const CAP_BOUNCER_NETWORKS = 'soju.im/bouncer-networks';
export const CAP_BOUNCER_NETWORKS_NOTIFY = 'soju.im/bouncer-networks-notify';
export const CAP_CHATHISTORY = 'draft/chathistory';
export const CAP_EVENT_PLAYBACK = 'draft/event-playback';
export const CAP_READ_MARKER = 'draft/read-marker';

// Advertised as the CHATHISTORY ISUPPORT token. Requests over it are rejected,
// not clamped, as in soju.
export const MAX_CHATHISTORY = 1000;

// Advertised as `sasl=…` only under CAP 302: an older CAP LS carries no values.
export const SASL_MECHANISMS = ['PLAIN'];

/** `networkValue` gives the network's value for a pass-through cap (draft/metadata-2's limits). */
export function capLsList(
  caps: Iterable<string>,
  version: number,
  networkValue: (cap: string) => string | undefined = () => undefined,
): string {
  return [...caps]
    .map((c) => {
      if (version < 302) return c;
      if (c === 'sasl') return `sasl=${SASL_MECHANISMS.join(',')}`;
      const value = networkValue(c);
      return value ? `${c}=${value}` : c;
    })
    .join(' ');
}

// Upstream commands never relayed to clients: Lurker's own registration and
// keepalive, and SASL/STARTTLS numerics from an upstream re-registration the
// client never negotiated.
export const RELAY_DROP = new Set([
  'PING',
  'PONG',
  'CAP',
  'AUTHENTICATE',
  'ERROR',
  '001',
  '002',
  '003',
  '004',
  '005',
  '670',
  '691',
  '900',
  '901',
  '902',
  '903',
  '904',
  '905',
  '906',
  '907',
  '908',
]);

export const REGISTRATION_TIMEOUT_MS = 60_000;
// An idle client is PINGed, then reaped; any inbound line counts as activity.
export const HEARTBEAT_INTERVAL_MS = 45_000;
export const HEARTBEAT_PING_AFTER_MS = 90_000;
export const HEARTBEAT_REAP_AFTER_MS = 240_000;
export const MAX_INPUT_BUFFER = 64 * 1024;
// IRCv3 caps the client-only tag section at 4096 bytes including the leading
// `@` and the trailing space.
export const MAX_CLIENT_TAG_BYTES = 4094;
// Polled, since fs.watch is unreliable across symlink renames.
export const CERT_RELOAD_INTERVAL_MS = 6 * 60 * 60 * 1000;
// Stops an endless stream of AUTHENTICATE chunks from growing the heap.
export const MAX_SASL_RESPONSE = 8 * 1024;
// DM buffers replayed on attach; joined channels are always replayed.
export const PLAYBACK_MAX_DM_BUFFERS = 20;
