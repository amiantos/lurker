// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import net from 'net';
import type { DccSend } from '../dcc/dcc.js';
import type { DccListenHandle } from '../dcc/dccListener.js';

// How long a passive DCC chat offer waits for the peer to reply with a port
// before we stop expecting one. Matches the listener's own default so the two
// halves of an offer time out together.
export const PASSIVE_DCC_TIMEOUT_MS = 120_000;

// Bound the dial to a peer's advertised address so an unreachable one fails
// promptly instead of hanging until the OS SYN timeout (~1-2 minutes).
export const DCC_CHAT_CONNECT_TIMEOUT_MS = 15_000;
// How long an offered chat's listener waits for the peer, from when the offer
// has gone out.
export const DCC_CHAT_LISTEN_WAIT_MS = 120_000;

// How long an unsolicited inbound chat offer stays acceptable. Generous, because
// the cost of a stale one is only a dial that fails — but not unbounded, so a
// drive-by offer doesn't sit accepted-able forever.
export const INBOUND_DCC_CHAT_OFFER_TTL_MS = 10 * 60_000;

// Matches the rate limiter's own backoff, so the user is told once per period
// rather than once per dropped offer.
export const DCC_FLOOD_WARN_GAP_MS = 5 * 60_000;

// How long a file we offer waits for the peer to take it (#1086): irssi's
// dcc_timeout (dcc.c:576). Expiring ends the offer, not the file.
export const DCC_SEND_OFFER_TTL_MS = 5 * 60_000;
// How long we listen for the sender of a passive offer to connect once we've
// answered it (#1145). A sender still waiting connects as soon as it reads the
// answer, and one that gave up never will, so this only covers a slow link.
// Its port is out of a small range meanwhile.
export const PASSIVE_DCC_RECEIVE_WAIT_MS = 2 * 60_000;
// How long a sender waits for our answer: KVIrc and HexDroid 120 s, HexChat
// 180 s, irssi and halloy 5 min. Past the longest, an offer isn't answered: it
// would reach irssi and HexDroid as a new offer from us (dcc-get.c:513,
// IrcViewModel.kt:7506). Inside it, a sender that gave up sooner gets the same.
export const PASSIVE_DCC_OFFER_MAX_AGE_MS = 5 * 60_000;
// How long a bot has to answer an XDCC request before it counts as no
// response (#1085). Any answer at all ends the wait: iroffer says "Sending
// you pack" or puts you in its queue at once. xget waits 25 s, xdcc-dl 120 s.
export const XDCC_NO_REPLY_MS = 2 * 60_000;
// How long a bot that answered a request has to send its offer. A busy bot's
// queue can run for hours; past this the request fails, which frees the
// queue behind it and ends the auto-accept (a bot that left, or answered
// with something we didn't read as a refusal).
export const XDCC_ACKED_TTL_MS = 12 * 3_600_000;

// How long a passive offer that ended unanswered is remembered, so a late
// answer to it is recognised (see endedPassiveSends).
export const ENDED_PASSIVE_SEND_MEMORY_MS = 60 * 60_000;

// A file we've offered and the peer hasn't connected for yet (#1086).
// A RESUME out to a sender, awaiting its ACCEPT. `timer` runs from when the
// RESUME went out, null while it waits in the queue.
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
  /** The file's name, for status lines. */
  name: string;
  /** The name as the offer carried it (dccWireFilename). */
  wireName: string;
  size: number;
  /** Set for a passive offer: the token the receiver's reply carries. */
  token: number | null;
  /** An SSEND (#1157): the socket, dialled or accepted, is wrapped in TLS. */
  secure: boolean;
  /** An active offer's listener, once bound, and its port (0 until then, and
   *  for a passive offer). */
  listener: DccListenHandle | null;
  port: number;
  /** Where the peer asked to resume from (DCC RESUME), 0 for the whole file. */
  resumeAt: number;
  /** A passive offer's dial to the receiver's reply, while it connects. */
  dial: net.Socket | null;
  timer: ReturnType<typeof setTimeout> | null;
}
