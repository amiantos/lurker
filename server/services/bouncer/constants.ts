// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The caps the bouncer offers its clients, and its limits and timeouts.

import { REDACTION_CAP } from '../../../shared/redaction.js';
import { EXTENDED_MONITOR_CAPS } from './bouncerClientFilter.js';
import { METADATA_CAP } from '../irc/ircMetadata.js';
import { CHANNEL_RENAME_CAP } from '../../../shared/channelRename.js';

export const SERVER_NAME = 'lurker.bouncer';

// Caps we can honestly offer an attaching client, whatever network it binds.
// server-time stamps playback and relayed lines; message-tags passes upstream
// tags through verbatim; echo-message opts the client into receiving its own
// sends back (otherwise we suppress the echo, since the client already rendered
// the message locally); znc.in/self-message is a marker cap — clients that know
// it render `:you PRIVMSG peer` playback/sync lines as *your* outgoing DMs.
export const SUPPORTED_CAPS = [
  'sasl',
  'server-time',
  'message-tags',
  'echo-message',
  'znc.in/self-message',
  // batch groups the BOUNCER NETWORK burst (LISTNETWORKS / initial -notify dump)
  // — advertised so a client can opt into the batched form; without it we send
  // the same lines unwrapped.
  'batch',
  // soju's bouncer-networks: a control connection can enumerate/bind the user's
  // networks; -notify opts into unsolicited BOUNCER NETWORK state pushes.
  'soju.im/bouncer-networks',
  'soju.im/bouncer-networks-notify',
  // draft/chathistory: on-demand scrollback fetch (CHATHISTORY BEFORE/AFTER/…).
  'draft/chathistory',
  // draft/event-playback: joins, parts, quits, nick changes, kicks and mode and
  // topic changes in that history too. Lurker's own store serves them, so it
  // doesn't depend on the network (soju offers it the same way).
  'draft/event-playback',
  // cap-notify: CAP NEW/DEL as the bound network's caps come and go (see
  // updateSupportedCaps). CAP LS 302 turns it on without a REQ.
  'cap-notify',
  // invite-notify: other people's INVITEs. A network that doesn't send them
  // just means fewer, which the spec allows; soju offers it regardless too.
  'invite-notify',
  // draft/read-marker: MARKREAD reads and moves the account's read pointer, the
  // one the web and iOS apps share (handleMarkRead). soju offers it everywhere too.
  'draft/read-marker',
  // draft/pre-away: AWAY before registration, and `AWAY *` for a connection that
  // isn't the user, such as goguma's background sync (handleAway). soju offers it
  // everywhere too.
  'draft/pre-away',
];

// Caps offered only while the bound network has them, because the lines they
// promise come from the network (soju's passthroughDownstreamCaps). Without the
// cap, the client filter keeps those lines away from the client.
// userhost-in-names is ZNC's addition; soju doesn't offer it. extended-monitor is
// offered under both names while the network has either: the filter decides who
// gets its lines (ClientLineFilter.inAudience), so the name needn't match. Not
// offered yet: labeled-response (reply routing, #493).
export const PASSTHROUGH_CAPS = [
  'away-notify',
  'account-notify',
  'account-tag',
  'chghost',
  'extended-join',
  'multi-prefix',
  'userhost-in-names',
  ...EXTENDED_MONITOR_CAPS,
  // draft/metadata-2 (#607): SUB/UNSUB/SUBS answered here from a per-client
  // list merged onto the network's one subscription (handleMetadata), the
  // rest relayed; the network's 761/766 lines go to the clients that asked
  // for that key (wantsMetadataLine).
  METADATA_CAP,
  // draft/message-redaction (#1013): the network's REDACTs reach the clients
  // that asked for them (the filter gates the command on the cap); a client's
  // own REDACT takes the web app's road (handleClientRedact). Offered only
  // while the network has it, since every REDACT a client sees comes from it.
  REDACTION_CAP,
  // draft/channel-rename (#858): a client with it gets the network's RENAME as
  // it came; one without gets the spec's fallback, a PART of the old name and
  // a JOIN of the new (relayChannelRename). Only while the network has it:
  // without it the network sends Lurker that same PART and JOIN, and they
  // relay as they are.
  CHANNEL_RENAME_CAP,
];

// A line that could be metadata: the command, after an optional tag and
// source prefix.
export const METADATA_LINE_RE = /^(?:@\S+ )?(?::\S+ )?(?:METADATA|76\d|77[0-5]) /;

export const CAP_BOUNCER_NETWORKS = 'soju.im/bouncer-networks';
export const CAP_BOUNCER_NETWORKS_NOTIFY = 'soju.im/bouncer-networks-notify';
export const CAP_CHATHISTORY = 'draft/chathistory';
export const CAP_EVENT_PLAYBACK = 'draft/event-playback';
export const CAP_READ_MARKER = 'draft/read-marker';

// Max messages a single CHATHISTORY request may return (advertised as the
// CHATHISTORY ISUPPORT token). Requests over this are rejected, not clamped —
// matching soju, whose clients read the token and stay under it.
export const MAX_CHATHISTORY = 1000;

// The SASL mechanisms we implement. Advertised as a `sasl=…` value only under
// CAP 302 (bare `sasl` otherwise, since pre-302 CAP LS carries no cap values).
export const SASL_MECHANISMS = ['PLAIN'];

/**
 * Build the CAP LS token list, attaching cap values when the client sent 302:
 * ours for sasl, the network's for a pass-through cap that carries one
 * (draft/metadata-2's limits), through `networkValue`.
 */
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

// Upstream wire commands never relayed to attached clients: connection
// plumbing that belongs to Lurker's own registration/keepalive (we answer the
// client's PINGs ourselves and replay our own welcome burst at attach), plus
// SASL/STARTTLS numerics from an upstream re-registration that would confuse a
// client that never negotiated them.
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
// Heartbeat: PING an idle client after this much silence, and reap it when the
// silence outlives the reap threshold (any inbound line counts as activity).
export const HEARTBEAT_INTERVAL_MS = 45_000;
export const HEARTBEAT_PING_AFTER_MS = 90_000;
export const HEARTBEAT_REAP_AFTER_MS = 240_000;
export const MAX_INPUT_BUFFER = 64 * 1024;
// IRCv3 caps the client-only tag section at 4096 bytes including the leading
// `@` and the trailing space; 4094 is the room left for the tag content we relay.
export const MAX_CLIENT_TAG_BYTES = 4094;
// How often to check the TLS cert file for a renewal and hot-swap it. Renewal
// is never time-critical (certs renew well before expiry), so a slow poll is
// fine and far simpler and more robust than fs.watch across symlink renames.
export const CERT_RELOAD_INTERVAL_MS = 6 * 60 * 60 * 1000;
// Ceiling on an accumulated multi-chunk SASL response. A PLAIN payload is tiny
// (username + network + token); this only exists to stop an endless stream of
// 400-char AUTHENTICATE chunks from growing the heap without bound.
export const MAX_SASL_RESPONSE = 8 * 1024;
// Cap DM buffers replayed on attach so a years-old account doesn't spew every
// conversation it ever had; joined channels are always replayed.
export const PLAYBACK_MAX_DM_BUFFERS = 20;
