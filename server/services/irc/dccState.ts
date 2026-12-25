// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import net from 'net';
import type { DccSend } from '../dcc/dcc.js';
import type { DccListenHandle } from '../dcc/dccListener.js';

// Matches the listener's default, so both halves of a passive chat offer time
// out together.
export const PASSIVE_DCC_TIMEOUT_MS = 120_000;

// Fails an unreachable peer before the OS SYN timeout (~1-2 minutes).
export const DCC_CHAT_CONNECT_TIMEOUT_MS = 15_000;
// Runs from when the offer went out.
export const DCC_CHAT_LISTEN_WAIT_MS = 120_000;

// A stale unsolicited offer costs only a failed dial, but must not stay
// acceptable forever.
export const INBOUND_DCC_CHAT_OFFER_TTL_MS = 10 * 60_000;

// Matches the rate limiter's backoff: one warning per period, not per dropped
// offer.
export const DCC_FLOOD_WARN_GAP_MS = 5 * 60_000;

// irssi's dcc_timeout (dcc.c:576). Expiring ends the offer, not the file
// (#1086).
export const DCC_SEND_OFFER_TTL_MS = 5 * 60_000;
// Wait for a passive offer's sender to connect after the answer (#1145). The
// port is held out of a small range meanwhile.
export const PASSIVE_DCC_RECEIVE_WAIT_MS = 2 * 60_000;
// Senders wait for an answer: KVIrc and HexDroid 120 s, HexChat 180 s, irssi
// and halloy 5 min. A late answer reaches irssi and HexDroid as a new offer
// (dcc-get.c:513, IrcViewModel.kt:7506), so past the longest none is sent.
export const PASSIVE_DCC_OFFER_MAX_AGE_MS = 5 * 60_000;
// A bot's time to answer an XDCC request (#1085). Any answer ends the wait.
// xget waits 25 s, xdcc-dl 120 s.
export const XDCC_NO_REPLY_MS = 2 * 60_000;
// A bot's time to send its offer after answering. A busy bot's queue can run
// for hours; failing the request frees the queue behind it and ends the
// auto-accept.
export const XDCC_ACKED_TTL_MS = 12 * 3_600_000;

// How long an unanswered passive offer is remembered, so a late answer to it
// is recognised (endedPassiveSends).
export const ENDED_PASSIVE_SEND_MEMORY_MS = 60 * 60_000;

// A RESUME out to a sender, awaiting its ACCEPT. `timer` runs from when the
// RESUME went out; null while it waits in the queue.
export interface PendingResume {
  transferId: number;
  nick: string;
  offer: DccSend;
  destPath: string;
  startOffset: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface DccSendOffer {
  transferId: number;
  nick: string;
  filePath: string;
  name: string;
  /** The name as the offer carried it (dccWireFilename). */
  wireName: string;
  size: number;
  /** Set for a passive offer: the token the receiver's reply carries. */
  token: number | null;
  /** An SSEND (#1157): the socket, dialled or accepted, is wrapped in TLS. */
  secure: boolean;
  /** An active offer's listener once bound; `port` is 0 until then, and for a
   *  passive offer. */
  listener: DccListenHandle | null;
  port: number;
  /** Where the peer asked to resume from (DCC RESUME), 0 for the whole file. */
  resumeAt: number;
  /** A passive offer's dial to the receiver's reply, while it connects. */
  dial: net.Socket | null;
  timer: ReturnType<typeof setTimeout> | null;
}
