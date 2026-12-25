// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Client as IrcClient } from 'irc-framework';
import type { Network } from '../../db/networks.js';
import { foldTargetFor } from '../../db/buffers.js';
import { evaluateIgnores } from '../../../shared/ignoreMatch.js';
import ignoreRulesService from '../rules/ignoreRulesService.js';
import { findUserById } from '../../db/users.js';
import type { ProxyConfig } from '../../../shared/proxy.js';
import type { WriteOptions } from './sendPacer.js';
import { formatCtcpRequestLine, parseCtcp } from './ctcp.js';
import fs from 'fs';
import path from 'path';
import net from 'net';
import {
  buildDccAccept,
  buildDccResume,
  buildDccChat,
  buildDccChatPassive,
  buildDccChatReverse,
  buildDccSend,
  buildDccSendPassive,
  buildDccSendReply,
  crc32Hex,
  crc32OfFile,
  dccWireFilename,
  encodeDccAddress,
  formatBytes,
  formatDccOfferLine,
  isBlockedDccHost,
  parseCrcFromFilename,
  parseDccChatLine,
  parseDccRejectSend,
  PASSIVE_DCC_FAKE_HOST,
  type DccAccept,
  type DccChat as DccChatOffer,
  type DccParse,
  type DccResume,
  type DccSend,
} from '../dcc/dcc.js';
import {
  dccActiveListenAvailable,
  dccAllowPrivateHosts,
  dccChatEnabledForUser,
  dccReceiveEnabledForUser,
  dccSendEnabledForUser,
  dccExternalHost,
  dccMaxFileBytes,
} from '../dcc/dccConfig.js';
import { dccFileBytes, resolveDccDestination } from '../dcc/dccPaths.js';
import { hasFreeSpaceFor } from '../../utils/diskSpace.js';
import { getDccStorageLimit } from '../../db/dccStorageLimits.js';
import { DccChat } from '../dcc/dccChat.js';
import {
  DccListenerClosedError,
  DccListenerTimeoutError,
  openDccListener,
  type DccListenHandle,
} from '../dcc/dccListener.js';
import { describeDccTls, dialDccPeer } from '../dcc/dccTls.js';
import {
  dccChatHostFor,
  dccChatKey,
  registerDccChatHost,
  unregisterDccChatHost,
} from '../dcc/dccChatSessions.js';
import { DccReceiver } from '../dcc/dccReceiver.js';
import { DccSender } from '../dcc/dccSender.js';
import type { DccFile } from '../../db/dccFiles.js';
import {
  type DccTransferRow,
  DCC_ACTIVE_STATES,
  markDccCancelled,
  dccPathClaimed,
  dccUsageBytes,
  findArmedRequest,
  findResumableTransfer,
  type DccCrcStatus,
  getDccTransfer,
  insertDccSend,
  insertDccTransfer,
  markDccCompleted,
  markDccFailed,
  markDccReceiving,
  markDccSending,
  updateDccReceivedBytes,
  updateDccTransferState,
  ackXdccRequests,
  deleteQueuedXdcc,
  enqueueXdccPacks,
  listXdccQueue,
  markXdccRequested,
  nextXdccRequests,
  removeXdccPacks,
  requeueXdccPack,
  requeueXdccRequests,
  xdccQueueOpen,
} from '../../db/dccTransfers.js';
import {
  describePacks,
  isXdccRefusal,
  xdccPlaceholderName,
  xdccTrigger,
} from '../../../shared/xdcc.js';
import { isChannelTarget, isSinglePeerTarget, DCC_CHAT_PREFIX } from '../../../shared/channels.js';
import {
  PASSIVE_DCC_TIMEOUT_MS,
  DCC_CHAT_CONNECT_TIMEOUT_MS,
  DCC_CHAT_LISTEN_WAIT_MS,
  INBOUND_DCC_CHAT_OFFER_TTL_MS,
  DCC_FLOOD_WARN_GAP_MS,
  DCC_SEND_OFFER_TTL_MS,
  PASSIVE_DCC_RECEIVE_WAIT_MS,
  PASSIVE_DCC_OFFER_MAX_AGE_MS,
  XDCC_NO_REPLY_MS,
  XDCC_ACKED_TTL_MS,
  ENDED_PASSIVE_SEND_MEMORY_MS,
  type PendingResume,
  type DccSendOffer,
} from './dccState.js';
import {
  type PendingSend,
  type IrcEvent,
  type EnrichedEvent,
  isDmTargetName,
  buildUserhost,
} from './events.js';

/** What DCC needs of the connection it belongs to. */
export interface DccHost {
  readonly network: Network;
  readonly client: IrcClient;
  readonly state: string;
  readonly disposed: boolean;
  readonly currentNick: string;
  readonly engineSocketAlive: boolean;
  onUserFrame(frame: Record<string, unknown>): void;
  pumpXdcc(): void;
  publish(event: IrcEvent): EnrichedEvent | void;
  publishEphemeral(event: IrcEvent): void;
  serverTarget(): string;
  trackDmPeer(nick: string | undefined | null): boolean;
  proxyConfig(): ProxyConfig | undefined;
  holdSend(
    target: string,
    kind: PendingSend['kind'],
    text: string,
    row?: () => void,
    sentTo?: { target: string; text: string },
  ): { wrote(): void; sent(): void; dropped(): void };
  reportNotSent(target: string, text: string, why?: string): void;
  writeLine(
    command: string,
    target: string,
    text: string,
    tags: Record<string, string> | null | undefined,
    opts?: WriteOptions,
  ): void;
  isSelfNick(nick: string | undefined): boolean;
  ctcpPeerKey(event: Record<string, unknown>): string;
  surfaceCtcp(target: string, text: string): void;
  routeCtcpStatus(event: Record<string, unknown>, text: string): void;
  writeCtcp(
    target: string,
    type: string,
    payload: string | null | (() => string),
    opts?: WriteOptions,
  ): void;
  echoActive(): boolean;
  noteUserSend(target: string, conversational?: boolean, shownIn?: string): void;
}

/** One connection's DCC and XDCC: file transfers either way, chats, and the
 *  XDCC queue. */
export class DccController {
  constructor(private readonly conn: DccHost) {}

  // Active DCC downloads (#270), keyed by dcc_transfers.id, so their sockets
  // aren't GC'd mid-transfer and can be cancelled on dispose.
  private readonly dccReceivers = new Map<number, DccReceiver>();

  // Sends in flight (#1086), and the offers nobody has connected for yet, both
  // keyed by dcc_transfers.id.
  private readonly dccSenders = new Map<number, DccSender>();

  // Passive offers we're answering (#1145), from binding a port until the
  // sender connects, keyed by dcc_transfers.id. `handle` is null while the
  // port binds.
  private readonly dccPassiveListens = new Map<
    number,
    { handle: DccListenHandle | null; startOffset: number }
  >();

  private readonly dccSendOffers = new Map<number, DccSendOffer>();

  // XDCC requests out to a bot that hasn't answered yet (#1085), by transfer
  // id: the bot's nick and the timer that calls it no response. The bot saying
  // anything at all to us ends the wait (noteXdccBotSpoke).
  private readonly xdccWaiting = new Map<
    number,
    { bot: string; timer: ReturnType<typeof setTimeout>; acked: boolean }
  >();

  // Set while we end the queue's connection ourselves (interruptXdcc).
  private xdccInterrupted = false;

  // Queue rows already settled (retried, or let go), so a terminal row
  // published twice can't queue its retry twice.
  private readonly xdccSettled = new Set<number>();

  // Queue rows refused for a reason a retry would meet again.
  private readonly xdccNoRetry = new Set<number>();

  // Passive offers that ended unanswered (expired, withdrawn, declined, torn
  // down), for a while after, by folded peer and token: WeeChat, HexChat, KVIrc,
  // HexDroid and halloy never expire an offer they were sent, so the peer can
  // still answer one. Its reply would otherwise read as the peer offering us
  // our own file.
  private readonly endedPassiveSends = new Map<string, { name: string; at: number }>();

  // Live DCC CHAT sessions, keyed by the peer's lowercased nick. Each is a
  // direct TCP line-chat surfaced as a `=nick` buffer. Process-bound: the socket
  // is independent of the IRC connection (so it survives a reconnect, exactly as
  // irssi's does) but cannot outlive the process, while the buffer and its
  // history persist — hence the once-per-peer notice in dccChatSend when a line
  // is typed into a chat this process no longer holds.
  private readonly dccChats = new Map<string, { nick: string; chat: DccChat; secure: boolean }>();

  // Peers we've already told "that chat is gone" since their last live session,
  // so typing repeatedly into a dead `=nick` buffer doesn't repeat the notice.
  private readonly dccChatDeadWarned = new Set<string>();

  // Peer key -> when we last said "too many DCC requests", so the warning about
  // a flood can't itself become one.
  private readonly dccFloodWarnedAt = new Map<string, number>();

  // Listeners for offers we've made that nobody has answered yet; closed on
  // dispose so their bound ports are released rather than leaked.
  // handle -> the peer it was opened for, so /dcc close can cancel it.
  private readonly dccChatListeners = new Map<DccListenHandle, string>();

  // Listener requests still binding a port, keyed by lowercased peer. The value
  // is a per-request token, so a request that was cancelled and then re-made
  // before the first bind returned can't be mistaken for the new one.
  private readonly dccListenerRequests = new Map<string, object>();

  // Inbound chat offers awaiting the user's acceptance, keyed by lowercased
  // nick. ⚠ An offer is NOT auto-accepted: dialling would have this server open
  // a TCP connection to an address a stranger chose, and hand them its IP, on
  // nothing but a PRIVMSG. Both mature references refuse by default too —
  // WeeChat's xfer.file.auto_accept_chats is "off" ("use carefully!",
  // xfer-config.c:333-338) and irssi's dcc_autochat_masks is empty
  // (dcc-chat.c:835) — and Lurker's own file path already requires approval.
  private readonly pendingInboundChats = new Map<
    string,
    { nick: string; offer: DccChatOffer; timer: ReturnType<typeof setTimeout> }
  >();

  // Passive chat offers awaiting the peer's reverse reply, keyed by our token.
  private readonly pendingPassiveChats = new Map<
    number,
    { nick: string; secure: boolean; timer: ReturnType<typeof setTimeout> | null }
  >();

  // Resumes awaiting the sender's DCC ACCEPT, keyed by nick|filename. Each holds
  // a timeout so a bot that never accepts fails the transfer cleanly.
  private readonly dccPendingResume = new Map<string, PendingResume>();

  /** DCC cannot be used on a proxied network (#303).
   *
   *  ⚠⚠ DCC bypasses the tunnel completely and in both directions: a receive
   *  dials the peer straight out (`dccReceiver.ts` is a bare `net.connect`),
   *  and an offer advertises an address the peer must be able to reach. So on a
   *  proxied network the first file transfer is the user's real address, out,
   *  with no warning — while every IRC line they send is still going through
   *  the proxy.
   *
   *  Refusing is the honest v1. Routing DCC properly needs passive DCC and
   *  belongs to the DCC milestone, not here. Cheap today: DCC is off by default
   *  and needs both a cell-wide switch and a per-user capability, so the
   *  intersection is small — which is exactly why to close it before someone
   *  ships an fserve on top of it. */
  dccBlockedByProxy(): boolean {
    return !!this.conn.proxyConfig();
  }

  // A stable per-peer key for rate limiting inbound CTCP: the sender's
  // ident@host when known, else the nick (lowercased), so a nick-churning
  // flooder still maps to bounded state.
  // One line per backoff window per peer. The limiter's backoff is five minutes,
  // so re-warning on every dropped offer would just move the flood into the
  // user's buffer.
  warnDccFlood(nick: string, event: Record<string, unknown>): void {
    const key = this.conn.ctcpPeerKey(event);
    const now = Date.now();
    const last = this.dccFloodWarnedAt.get(key);
    if (last !== undefined && now - last < DCC_FLOOD_WARN_GAP_MS) return;
    this.dccFloodWarnedAt.set(key, now);
    this.conn.routeCtcpStatus(
      event,
      `Ignoring further DCC requests from ${nick} for a few minutes — too many arrived at once.`,
    );
  }

  // Arm-on-trigger (#270): when the user sends an `XDCC SEND #n` to a bot (a DM
  // target), record a `requested` row so the bot's eventual DCC SEND offer is
  // matched + auto-accepted (findArmedRequest). The row survives a slow bot queue
  // — it just waits. A trigger typed in a channel doesn't arm (you message the
  // bot directly). Gated like every DCC entry point.
  //
  // The row joins that bot's XDCC queue (#1085) as the request that is out, so
  // the queue waits for it before asking for its next pack. A pack already
  // waiting in the queue is that row, sent early, rather than a second one.
  maybeArmDcc(target: string, text: string): void {
    if (this.conn.disposed || !isDmTargetName(target)) return;
    // Anchored at the start (after optional whitespace) so an `xdcc send #n`
    // mentioned mid-sentence in ordinary conversation doesn't arm an auto-accept.
    const m = /^\s*xdcc\s+(?:send|get)\s+#?(\d+)/i.exec(text);
    if (!m) return;
    if (!dccReceiveEnabledForUser(this.conn.network.user_id) || this.dccBlockedByProxy()) return;
    // ⚠ NOT a channel test (#724): `#` here is the XDCC PACK-NUMBER sigil.
    const pack = Number(m[1]);
    if (!Number.isSafeInteger(pack)) return;
    const queued = removeXdccPacks(this.conn.network.user_id, this.conn.network.id, target, [pack]);
    // Already out (a resend of the same request): that one stays armed.
    if (queued.out.length > 0) return;
    if (queued.deleted.length > 0) this.publishDccCleared(queued.deleted);
    const id = insertDccTransfer(this.conn.network.user_id, {
      network_id: this.conn.network.id,
      peer_nick: target,
      filename: xdccPlaceholderName(pack), // placeholder until the real offer arrives
      advertised_size: 0,
      state: 'requested',
      trigger_text: text,
      pack,
    });
    this.armXdccTimer({ id, peer_nick: target, bot_acked_at: null });
    this.publishDcc(id);
  }

  // --- The XDCC queue (#1085) ------------------------------------------------
  //
  // One queue per bot on this network, every bot's at once. The pump asks a bot
  // for its next pack only once nothing of that bot's is out, so a bot holding
  // you in its own queue is never asked for more. A request the bot never
  // answers is a failure after XDCC_NO_REPLY_MS; a refusal is one at once; any
  // other answer holds the auto-accept for as long as the bot takes, up to
  // XDCC_ACKED_TTL_MS. A pack that fails is retried once, at the back of the
  // queue; the retry resumes its partial. A pack interrupted by us (a
  // Reconnect, a Disconnect) goes back to the front instead, its try unspent.

  /** Queue packs from `bot`, then ask for whatever can go now. Returns the
   *  rows queued (none when every pack was already waiting or out). */
  queueXdcc(bot: string, packs: readonly number[]): number[] {
    const ids = enqueueXdccPacks(this.conn.network.user_id, this.conn.network.id, bot, packs);
    const queued: number[] = [];
    for (const id of ids) {
      const row = getDccTransfer(this.conn.network.user_id, id);
      if (row?.pack != null) queued.push(row.pack);
      if (row) this.publishDccRow(row);
    }
    if (queued.length > 0) this.dccLine(bot, `XDCC: queued ${describePacks(queued)} from ${bot}`);
    this.pumpXdccQueue();
    return ids;
  }

  /** Take packs out of `bot`'s queue, or the whole queue. A pack already out
   *  is cancelled, which tells the bot. Returns how many went. */
  unqueueXdcc(bot: string, packs: readonly number[] | null): number {
    const { deleted, out } = removeXdccPacks(
      this.conn.network.user_id,
      this.conn.network.id,
      bot,
      packs,
    );
    if (deleted.length > 0) this.publishDccCleared(deleted);
    for (const row of out) this.cancelDcc(row.id);
    const n = deleted.length + out.length;
    if (n > 0) {
      this.dccLine(
        bot,
        packs === null
          ? `XDCC: emptied the queue for ${bot}`
          : `XDCC: removed ${describePacks(packs)} from the queue for ${bot}`,
      );
    }
    return n;
  }

  /** Queue a pack that ended without its file again, at the front, for its
   *  own try (Retry). A stalled one (interrupted mid-resume) ends first. */
  retryXdcc(row: DccTransferRow): number | null {
    if (row.state === 'stalled') {
      this.xdccSettled.add(row.id);
      updateDccTransferState(row.id, 'failed', row.error || 'interrupted');
      this.publishDcc(row.id);
    }
    const id = requeueXdccPack(row, { front: true, attempt: 2 });
    if (id != null) {
      this.publishDcc(id);
      this.pumpXdccQueue();
    }
    return id;
  }

  // For each bot with nothing out, send its next queued pack, and keep a clock
  // on every request out (one may predate this connection object: a restart
  // under the engine keeps the IRC socket, and the bot, mid-request). Only
  // while connected: what is queued waits for the connection.
  pumpXdccQueue(): void {
    if (this.conn.disposed || this.conn.state !== 'connected') return;
    if (!dccReceiveEnabledForUser(this.conn.network.user_id) || this.dccBlockedByProxy()) return;
    this.armXdccTimers();
    for (const row of nextXdccRequests(this.conn.network.user_id, this.conn.network.id)) {
      if (row.pack == null) continue;
      markXdccRequested(row.id);
      this.sendXdccRequest(row.peer_nick, row.trigger_text || xdccTrigger(row.pack), () =>
        this.armXdccTimer({ ...row, bot_acked_at: null }),
      );
      this.publishDcc(row.id);
    }
  }

  // A clock on every request out that has none (one can predate this
  // connection object).
  armXdccTimers(): void {
    for (const row of listXdccQueue(this.conn.network.user_id, this.conn.network.id)) {
      if (row.state === 'requested' && !this.xdccWaiting.has(row.id)) this.armXdccTimer(row);
    }
  }

  // The request goes out as the user's own line in the bot's DM, as if typed:
  // the same write, and the same local copy unless echo-message brings the
  // network's. Not through say(), which would arm it a second time.
  // `onSent` starts the request's clock (#1149): behind a backlog the bot has
  // not been asked yet.
  private sendXdccRequest(bot: string, text: string, onSent?: () => void): void {
    this.conn.trackDmPeer(bot);
    // No `target`: a request taken back would leave its transfer marked
    // requested with no clock running (the clock starts at onSent), and hold
    // the bot's queue. /flushq leaves these.
    // Its row as any message's: the echo's, or ours once the request has gone.
    const held = this.conn.holdSend(
      bot,
      'privmsg',
      text,
      this.conn.echoActive()
        ? undefined
        : () =>
            this.conn.publish({
              type: 'message',
              target: bot,
              nick: this.conn.currentNick,
              text,
              kind: 'privmsg',
              self: true,
            }),
    );
    this.conn.writeLine('PRIVMSG', bot, text, null, {
      onSent: () => {
        this.conn.noteUserSend(bot);
        try {
          onSent?.();
        } finally {
          held.sent();
        }
      },
      onDropped: () => {
        held.dropped();
        this.conn.reportNotSent(bot, text);
      },
    });
    held.wrote();
  }

  // The clock on a request out: XDCC_NO_REPLY_MS for the bot to answer at all,
  // then, once it has, XDCC_ACKED_TTL_MS from its answer for its offer. Either
  // running out fails the request, which frees the queue and ends the arm.
  private armXdccTimer(row: Pick<DccTransferRow, 'id' | 'peer_nick' | 'bot_acked_at'>): void {
    this.stopWaitingForXdccBot(row.id);
    const acked = !!row.bot_acked_at;
    const wait = acked
      ? Math.max(0, Date.parse(row.bot_acked_at!) + XDCC_ACKED_TTL_MS - Date.now())
      : XDCC_NO_REPLY_MS;
    const bot = row.peer_nick;
    const timer = setTimeout(() => {
      this.xdccWaiting.delete(row.id);
      const now = getDccTransfer(this.conn.network.user_id, row.id);
      if (!now || now.state !== 'requested' || !!now.bot_acked_at !== acked) return;
      // Not connected (our link to the engine is down, while the IRC socket
      // and whatever the bot said wait there): that isn't the bot's silence.
      // Start the clock again.
      if (this.conn.state !== 'connected' && !this.conn.disposed) {
        this.armXdccTimer({ ...now, bot_acked_at: null });
        return;
      }
      updateDccTransferState(
        row.id,
        'failed',
        acked
          ? `no offer from ${bot} in ${XDCC_ACKED_TTL_MS / 3_600_000} hours`
          : `no response from ${bot}`,
      );
      this.publishDcc(row.id);
    }, wait);
    timer.unref?.();
    this.xdccWaiting.set(row.id, { bot, timer, acked });
  }

  private stopWaitingForXdccBot(transferId: number): void {
    const w = this.xdccWaiting.get(transferId);
    if (!w) return;
    clearTimeout(w.timer);
    this.xdccWaiting.delete(transferId);
  }

  // Someone messaged us in private. If it is a bot whose answer we're waiting
  // for, this is it: a refusal fails the request now; anything else means the
  // bot has it, which holds the auto-accept while its own queue takes.
  noteXdccBotSpoke(nick: string, text: string): void {
    const waiting: number[] = [];
    const answered: number[] = [];
    for (const [id, w] of this.xdccWaiting) {
      if (!this.sameDccPeer(w.bot, nick)) continue;
      (w.acked ? answered : waiting).push(id);
    }
    if (waiting.length + answered.length === 0) return;
    if (isXdccRefusal(text)) {
      // A refusal can come after the bot took the request (its queue let it
      // go, or it is leaving), so answered requests count here too; the oldest
      // sent goes, whatever order the clocks were set in.
      waiting.push(...answered);
      const sentAt = (id: number) => {
        const r = getDccTransfer(this.conn.network.user_id, id);
        return `${r?.requested_at ?? r?.created_at ?? ''}|${String(id).padStart(12, '0')}`;
      };
      waiting.sort((x, y) => sentAt(x).localeCompare(sentAt(y)));
      // A bot answers in the order it was asked, so it is the oldest request
      // still waiting that it refused (a typed one can be out beside the
      // queue's). The bot said no: no automatic retry; Retry is the user's.
      waiting.splice(1);
      // Matching control characters is the point: a bot's colours and bolds.
      const reason = text
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f]/g, '')
        .trim()
        .slice(0, 200);
      for (const id of waiting) {
        this.stopWaitingForXdccBot(id);
        this.xdccNoRetry.add(id);
        updateDccTransferState(id, 'failed', `${nick}: ${reason}`);
        this.publishDcc(id);
      }
      return;
    }
    if (waiting.length === 0) return;
    // By the rows waiting, which sameDccPeer matched under the network's
    // casemapping: `{bot}` answering a request to `[Bot]` is the same bot.
    for (const id of ackXdccRequests(this.conn.network.user_id, waiting)) {
      const row = getDccTransfer(this.conn.network.user_id, id);
      if (row) this.armXdccTimer(row);
      this.publishDcc(id);
    }
  }

  // The IRC socket closed. A request still out goes back to the queue, at the
  // front, for the reconnect: the bot dropped it when we left.
  requeueXdccOnDisconnect(): void {
    for (const id of this.xdccWaiting.keys()) this.stopWaitingForXdccBot(id);
    for (const id of requeueXdccRequests(this.conn.network.user_id, this.conn.network.id)) {
      this.publishDcc(id);
    }
  }

  // We're ending the queue's connection ourselves (a dispose, which Reconnect
  // runs through, or a Disconnect): everything of the queue's that ends from
  // here on goes back to the front with its try unspent (settleXdcc). A
  // request out goes back now; a pack waiting on the bot's resume ACCEPT is
  // ended here rather than left stalled.
  interruptXdcc(): void {
    // Our clocks stop either way: this connection is going.
    for (const id of this.xdccWaiting.keys()) this.stopWaitingForXdccBot(id);
    // A detach or takeover: the engine kept the IRC socket for another process,
    // which owns these rows now. Leave them be.
    if (this.conn.engineSocketAlive) return;
    this.xdccInterrupted = true;
    for (const id of requeueXdccRequests(this.conn.network.user_id, this.conn.network.id)) {
      this.publishDcc(id);
    }
    for (const [key, pending] of this.dccPendingResume) {
      const row = getDccTransfer(this.conn.network.user_id, pending.transferId);
      if (row?.pack == null) continue;
      if (pending.timer) clearTimeout(pending.timer);
      this.dccPendingResume.delete(key);
      markDccFailed(pending.transferId, pending.startOffset, 'interrupted by a reconnect');
      this.publishDcc(pending.transferId);
    }
  }

  // A queued pack's row reached an end. A failure is retried once, at the
  // back of its bot's queue; an interruption of ours goes back to the front.
  // Then the next pack can go.
  private settleXdcc(row: DccTransferRow): void {
    if (DCC_ACTIVE_STATES.has(row.state) || row.state === 'pending_approval') return;
    const retryable = !this.xdccNoRetry.delete(row.id);
    if (row.pack == null || row.direction !== 'recv' || row.network_id == null) return;
    if (this.xdccSettled.has(row.id)) return;
    this.xdccSettled.add(row.id);
    // Only a burst of publishes of one row needs remembering; keep the last
    // few hundred.
    if (this.xdccSettled.size > 500) {
      this.xdccSettled.delete(this.xdccSettled.values().next().value!);
    }
    this.stopWaitingForXdccBot(row.id);
    if (this.xdccInterrupted && (row.state === 'failed' || row.state === 'cancelled')) {
      const back = requeueXdccPack(row, { front: true, attempt: row.attempt });
      if (back != null) this.publishDcc(back);
      return;
    }
    if (row.state === 'failed' && row.attempt < 2 && retryable) {
      const retry = requeueXdccPack(row, { front: false, attempt: 2 });
      if (retry != null) {
        this.publishDcc(retry);
        this.dccLine(
          row.peer_nick,
          `XDCC: #${row.pack} failed (${row.error || 'unknown error'}), so it goes to the end of the queue for one more try`,
        );
      }
    }
    if (!xdccQueueOpen(this.conn.network.user_id, this.conn.network.id, row.peer_nick)) {
      this.dccLine(row.peer_nick, `XDCC: nothing left in the queue for ${row.peer_nick}`);
    }
    setImmediate(() => this.conn.pumpXdcc());
  }

  // A stored DCC status line in the peer's DM (#1085): what happened to a
  // transfer, kept with the conversation it belongs to. A line for a stranger
  // opens a DM with them, the way their PM would.
  //
  // ⚠ Never throws. It runs from socket and file callbacks, and a receive can
  // outlive its network (a Disconnect unmaps the connection, then the network
  // is deleted): the write then has no network to land in, and a throw there
  // would take the process down.
  private dccLine(nick: string, text: string): void {
    try {
      this.conn.publish({ type: 'dcc', target: nick, nick, text });
    } catch (e) {
      console.warn('[dcc] status line not kept:', (e as Error)?.message || e);
    }
  }

  private publishDccCleared(ids: number[]): void {
    if (this.conn.disposed || ids.length === 0) return;
    this.conn.onUserFrame({ kind: 'dcc-transfers-cleared', ids });
  }

  // Route an inbound DCC SEND offer (#270): if it matches a request the user
  // armed, auto-accept and start the download; otherwise record it as
  // `pending_approval` for the (phase 2) Accept/Reject UI. Non-SEND subtypes
  // (CHAT/ACCEPT/RESUME) and malformed bodies surface the generic probe line so
  // the user still sees something arrived. Rate-limited upstream by the shared
  // CTCP per-peer limiter.
  handleInboundDccRequest(nick: string, parsed: DccParse, event: Record<string, unknown>): void {
    if (parsed.kind === 'accept') {
      this.handleDccAccept(nick, parsed);
      return;
    }
    if (parsed.kind === 'chat') {
      this.handleInboundDccChat(nick, parsed, event);
      return;
    }
    if (parsed.kind === 'resume') {
      const offer = this.dccSendOfferForResume(nick, parsed);
      if (offer) this.handleDccResume(offer, parsed);
      else this.conn.routeCtcpStatus(event, formatCtcpRequestLine(nick, 'DCC', null));
      return;
    }
    if (parsed.kind !== 'send') {
      this.conn.routeCtcpStatus(event, formatCtcpRequestLine(nick, 'DCC', null));
      return;
    }
    const offer = parsed;
    if (offer.token !== null) {
      // ⚠⚠ Our own passive offer echoed back by echo-message: port 0, a token
      // we minted, and addressed to the peer we offered it to rather than to
      // us. Without this it would be recorded as an offer from ourselves. The
      // target, not the token alone: a token is 6 bits, so another peer's own
      // passive offer can carry one of ours.
      if (offer.passive && this.isOurPassiveDccSendEcho(offer.token, String(event.target ?? ''))) {
        return;
      }
      // The receiver answering our passive offer with where to connect.
      const ours = offer.passive ? undefined : this.passiveDccSendFor(nick, offer.token);
      if (ours) {
        // ⚠ The answer must be the same kind of DCC as the offer (#1157). A
        // plain SEND back to an SSEND means the peer's client doesn't do TLS
        // (or something between rewrote the offer), and a file the user asked
        // to send securely is not sent in the clear; the reverse would be a
        // listener expecting a handshake our sender never starts.
        if (offer.secure !== ours.secure) {
          const theirs = offer.secure ? 'a secure DCC SSEND' : 'a plain DCC SEND';
          const reason = `${nick} answered ${ours.secure ? 'the secure offer' : 'the offer'} with ${theirs}`;
          this.endDccSendOffer(ours, 'failed', reason);
          this.dccLine(ours.nick, `DCC: not sending "${ours.name}" — ${reason}`);
          return;
        }
        this.dialDccSend(ours, offer.host, offer.port);
        return;
      }
      const late = offer.passive ? undefined : this.lateDccSendReply(nick, offer.token);
      if (late) {
        this.dccLine(
          nick,
          `DCC: ${nick} answered the offer of "${late.name}" after it ended — send it again`,
        );
        return;
      }
    }
    const armed = findArmedRequest(this.conn.network.user_id, this.conn.network.id, nick);
    if (armed) {
      this.acceptDccOffer(armed.id, nick, offer);
      return;
    }
    // Unsolicited: nothing auto-lands. Record for the Accept/Reject UI, keeping
    // the offer's host/port so the user can accept (dial it) later.
    const id = insertDccTransfer(this.conn.network.user_id, {
      network_id: this.conn.network.id,
      peer_nick: nick,
      filename: offer.filename,
      advertised_size: offer.size,
      state: 'pending_approval',
      passive: offer.passive,
      token: offer.token,
      secure: offer.secure,
      peer_host: offer.host,
      peer_port: offer.port,
    });
    const unanswerable = offer.passive && !dccActiveListenAvailable();
    // In the sender's DM, kept (#1085): an offer from a stranger opens a DM with
    // them, as their PM would, and the line is still there when you come back.
    this.dccLine(
      nick,
      `DCC: ${formatDccOfferLine(nick, offer)}` +
        (unanswerable ? ', but this server has no listening port to take it on' : ''),
    );
    this.publishDcc(id);
  }

  // Accept an armed offer and stream it to disk via the receive engine. Active:
  // we dial the sender. Passive (#1145): the sender can't listen, so we do, and
  // answer with where to connect (listenForPassiveDcc).
  // DB progress writes + status lines are throttled so neither the single SQLite
  // connection nor the buffer gets hammered on a fast/large transfer.
  private acceptDccOffer(transferId: number, nick: string, offer: DccSend): void {
    // The parser refuses these now; a row recorded before it did can remain.
    if (offer.passive && offer.token === null) {
      this.refuseDccOffer(transferId, 'passive offer carries no token');
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: can't take "${offer.filename}" from ${nick}: the offer is malformed`,
      );
      return;
    }
    if (offer.passive && !dccActiveListenAvailable()) {
      this.refuseDccOffer(transferId, 'this server has no listening port configured');
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: can't take "${offer.filename}" from ${nick}: they can't listen, and this server has ` +
          'no public address and listening port range configured ' +
          '(LURKER_DCC_EXTERNAL_HOST, LURKER_DCC_LISTEN_PORT_MIN/_MAX)',
      );
      return;
    }
    // SSRF guard: the host is attacker-controlled and the cell dials it directly,
    // so refuse loopback/link-local/private/reserved addresses (a self-hoster can
    // opt back in for a LAN bot via LURKER_DCC_ALLOW_PRIVATE_HOSTS). A passive
    // offer's address is a placeholder nobody dials.
    if (!offer.passive && !dccAllowPrivateHosts() && isBlockedDccHost(offer.host)) {
      this.refuseDccOffer(transferId, `blocked address ${offer.host}`);
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: refusing "${offer.filename}" — sender address ${offer.host} is private/reserved`,
      );
      return;
    }
    // Require a real advertised size (so the receiver can bound the write) and
    // honor an operator per-file cap.
    if (offer.size <= 0) {
      this.refuseDccOffer(transferId, 'offer has no advertised size');
      this.publishDcc(transferId);
      this.dccLine(nick, `DCC: refusing "${offer.filename}" — no advertised file size`);
      return;
    }
    const cap = dccMaxFileBytes();
    if (cap > 0 && offer.size > cap) {
      this.refuseDccOffer(transferId, `exceeds ${formatBytes(cap)} limit`);
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: refusing "${offer.filename}" (${formatBytes(offer.size)}) — over the ${formatBytes(cap)} limit`,
      );
      return;
    }
    // Resume only continues OUR OWN tracked incomplete transfer of this file (a
    // prior failed/stalled/receiving row whose partial is still on disk and
    // shorter than the offer) — never an arbitrary same-named leftover, which
    // could otherwise get this bot's bytes appended onto an unrelated prefix.
    // A 'receiving' row nothing holds is a resume still waiting on the bot's
    // ACCEPT, which a new offer takes over; one a receiver or a passive listen
    // holds is being written right now, and is left alone (#1127).
    let destPath: string;
    let startOffset = 0;
    const username = findUserById(this.conn.network.user_id)?.username || 'user';
    const found = findResumableTransfer(
      this.conn.network.user_id,
      this.conn.network.id,
      offer.filename,
    );
    const prior =
      found && (this.dccReceivers.has(found.id) || this.dccPassiveListens.has(found.id))
        ? undefined
        : found;
    const partialSize =
      prior?.destination_path && fs.existsSync(prior.destination_path)
        ? fs.statSync(prior.destination_path).size
        : 0;
    if (prior?.destination_path && partialSize > 0 && partialSize < offer.size) {
      destPath = prior.destination_path;
      startOffset = partialSize;
    } else {
      try {
        destPath = resolveDccDestination(username, offer.filename, (p) =>
          dccPathClaimed(this.conn.network.user_id, p),
        );
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        this.refuseDccOffer(transferId, reason);
        this.publishDcc(transferId);
        this.dccLine(nick, `DCC: cannot start "${offer.filename}" — ${reason}`);
        return;
      }
    }
    // Disk check is on the REMAINING bytes (a resume only fetches size - partial);
    // the receiver also caps writes at the advertised size, so it's the ceiling.
    if (!hasFreeSpaceFor(path.dirname(destPath), offer.size - startOffset)) {
      this.refuseDccOffer(transferId, 'insufficient disk space');
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: refusing "${offer.filename}" (${formatBytes(offer.size)}) — not enough free disk space`,
      );
      return;
    }
    // The admin's per-user limit (#1125): what the user's other transfers have
    // on disk or will still write, plus this whole file. A resume's earlier row
    // is left out, because its partial is part of this file.
    const limit = getDccStorageLimit(this.conn.network.user_id);
    if (limit !== null) {
      const exclude = startOffset > 0 && prior ? [transferId, prior.id] : [transferId];
      const used = dccUsageBytes(this.conn.network.user_id, exclude).committed;
      if (used + offer.size > limit) {
        const numbers = `${formatBytes(used)} of ${formatBytes(limit)} used`;
        this.refuseDccOffer(transferId, `over your DCC storage limit (${numbers})`);
        this.publishDcc(transferId);
        this.dccLine(
          nick,
          `DCC: refusing "${offer.filename}" (${formatBytes(offer.size)}) — over your storage limit (${numbers})`,
        );
        return;
      }
    }
    const expectedCrc = parseCrcFromFilename(offer.filename);
    const released = markDccReceiving(transferId, {
      filename: offer.filename,
      advertised_size: offer.size,
      destination_path: destPath,
      passive: offer.passive,
      token: offer.token,
      secure: offer.secure,
      crc_expected: expectedCrc,
      received_bytes: startOffset,
    });
    this.publishDcc(transferId);
    // A resume took over the earlier row's file: that row loses Download and
    // Delete in every open view, not just after a reload.
    for (const id of released) this.publishDcc(id);
    if (startOffset > 0) {
      // A partial exists — ask the bot to resume from there and wait for its
      // DCC ACCEPT before connecting (handleDccAccept starts the receiver).
      this.dccLine(
        nick,
        `DCC: resuming "${offer.filename}" from ${formatBytes(startOffset)} / ${formatBytes(offer.size)}…`,
      );
      this.requestDccResume(transferId, nick, offer, destPath, startOffset);
    } else if (offer.passive) {
      this.listenForPassiveDcc(transferId, nick, offer, destPath, 0);
    } else {
      this.dccLine(
        nick,
        `DCC: downloading "${offer.filename}" (${formatBytes(offer.size)}) from ${nick}…`,
      );
      this.startDccReceiver(transferId, nick, offer, destPath, 0, expectedCrc);
    }
  }

  // An offer we won't take, for a reason that would hold for the same offer
  // again (too big, over the limit, a blocked address): a queued pack that
  // ends this way isn't retried (#1085).
  private refuseDccOffer(transferId: number, error: string): void {
    this.xdccNoRetry.add(transferId);
    updateDccTransferState(transferId, 'failed', error);
  }

  private dccResumeKey(nick: string, filename: string): string {
    // Fold case on both halves: a bot may echo the filename in different case in
    // its DCC ACCEPT than the SEND offer used, and the ACCEPT lookup must match.
    return `${nick.toLowerCase()}|${filename.toLowerCase()}`;
  }

  // Send DCC RESUME for a partial and arm a timeout; the receiver isn't started
  // until the sender's DCC ACCEPT arrives (handleDccAccept).
  private requestDccResume(
    transferId: number,
    nick: string,
    offer: DccSend,
    destPath: string,
    startOffset: number,
  ): void {
    const key = this.dccResumeKey(nick, offer.filename);
    const prior = this.dccPendingResume.get(key);
    if (prior) {
      // A newer resume for the same file supersedes the prior one — leave its row
      // resumable (stalled) rather than orphaning it forever in 'receiving'.
      if (prior.timer) clearTimeout(prior.timer);
      updateDccTransferState(prior.transferId, 'stalled', 'superseded by a newer resume');
    }
    const notAccepted = () => {
      this.dccPendingResume.delete(key);
      markDccFailed(transferId, startOffset, 'resume not accepted by sender');
      this.dccLine(nick, `DCC: "${offer.filename}" — sender did not accept resume`);
      this.publishDcc(transferId);
    };
    // No clock until the RESUME has gone (#1149): a wait behind a backlog is
    // not the sender's.
    const pending: PendingResume = { transferId, nick, offer, destPath, startOffset, timer: null };
    this.dccPendingResume.set(key, pending);
    // For a passive offer, before we answer it: HexDroid waits only 100 ms
    // after our answer for a resume (IrcViewModel.kt:10704).
    this.conn.writeCtcp(
      nick,
      'DCC',
      buildDccResume(offer.filename, offer.port, startOffset, offer.passive ? offer.token : null),
      {
        live: () => this.dccPendingResume.get(key) === pending,
        // The sender's 15 s run from when the RESUME has gone (#1149).
        onSent: () => {
          if (this.dccPendingResume.get(key) !== pending) return;
          pending.timer = setTimeout(notAccepted, 15_000);
        },
        onDropped: () => {
          if (this.dccPendingResume.get(key) !== pending) return;
          this.dccPendingResume.delete(key);
          markDccFailed(transferId, startOffset, 'connection dropped before the resume was sent');
          this.dccLine(
            nick,
            `DCC: "${offer.filename}" — connection dropped before RESUME was sent`,
          );
          this.publishDcc(transferId);
        },
      },
    );
  }

  // The resume of ours an ACCEPT answers. For a passive offer, by its token
  // whatever the name, which is what HexChat and KVIrc go by too; otherwise by
  // nick and name.
  private pendingResumeFor(nick: string, accept: DccAccept) {
    if (accept.token !== null) {
      const byToken = [...this.dccPendingResume].filter(
        ([, p]) =>
          p.offer.passive && p.offer.token === accept.token && this.sameDccPeer(p.nick, nick),
      );
      // Two of one peer's offers can share a token (irssi's are 6 bits), and
      // then the name decides.
      const hit =
        byToken.length === 1
          ? byToken[0]
          : byToken.find(([key]) => key === this.dccResumeKey(nick, accept.filename));
      if (hit) return { key: hit[0], pending: hit[1] };
    }
    const key = this.dccResumeKey(nick, accept.filename);
    const pending = this.dccPendingResume.get(key);
    // A passive one only by its token.
    return pending && !pending.offer.passive ? { key, pending } : undefined;
  }

  // Whether an inbound DCC request reaches the DCC handlers, by the grant for
  // what it is (#1080): a chat offer needs the chat grant, a file offer the
  // receive grant. Refused, it falls through to the generic "requested CTCP
  // DCC" line, as it did before the account had DCC at all. A reply to
  // something we started gets past a grant revoked since — the bot's SEND for
  // an XDCC request we armed, its ACCEPT for a resume we asked for, a peer's
  // answer to our passive chat offer — because revoking stops what starts
  // next, and what we already started finishes.
  dccRequestAllowed(nick: string, parsed: DccParse): boolean {
    const userId = this.conn.network.user_id;
    switch (parsed.kind) {
      case 'chat':
        return dccChatEnabledForUser(userId) || this.answersOurPassiveChat(nick, parsed);
      case 'send':
        return (
          dccReceiveEnabledForUser(userId) ||
          findArmedRequest(userId, this.conn.network.id, nick) !== undefined ||
          (!parsed.passive &&
            (this.passiveDccSendFor(nick, parsed.token) !== undefined ||
              this.lateDccSendReply(nick, parsed.token) !== undefined))
        );
      case 'resume':
        // A reply to an offer we made gets past a revoked grant; anything else
        // is shown as the generic line, as for the default below.
        return (
          this.dccSendOfferForResume(nick, parsed) !== undefined ||
          dccChatEnabledForUser(userId) ||
          dccReceiveEnabledForUser(userId) ||
          dccSendEnabledForUser(userId)
        );
      case 'accept':
        return (
          dccReceiveEnabledForUser(userId) || this.pendingResumeFor(nick, parsed) !== undefined
        );
      default:
        // Malformed or a subtype we never act on: shown as the generic line
        // either way, through the DCC path when the account has any part of it.
        return (
          dccChatEnabledForUser(userId) ||
          dccReceiveEnabledForUser(userId) ||
          dccSendEnabledForUser(userId)
        );
    }
  }

  // Whether an ignore hides this sender's DCC request. Judged as the DM it
  // would have been (the request's own text, in their DM), the way a reaction
  // or a caller-ID knock is: a rule that hides their DMs covers it, and one
  // scoped to a channel never does.
  dccSenderIgnored(nick: string, event: Record<string, unknown>): boolean {
    try {
      return evaluateIgnores(
        ignoreRulesService.getCompiled(this.conn.network.user_id, this.conn.network.id),
        {
          nick,
          userhost: buildUserhost(event),
          target: nick,
          text: String(event.message ?? ''),
          type: 'message',
          isDm: true,
        },
      ).hide;
    } catch (e) {
      console.warn('[dcc] ignore check failed:', (e as Error)?.message || e);
      return false;
    }
  }

  // Whether a DCC request answers one we made: a RESUME of our offer, the
  // receiver's reply to our passive offer (or a late one to an ended offer),
  // the sender's ACCEPT of our RESUME, a peer's reply to our passive chat.
  answersOurDcc(nick: string, parsed: DccParse): boolean {
    switch (parsed.kind) {
      case 'resume':
        return this.dccSendOfferForResume(nick, parsed) !== undefined;
      case 'send':
        return (
          !parsed.passive &&
          (this.passiveDccSendFor(nick, parsed.token) !== undefined ||
            this.lateDccSendReply(nick, parsed.token) !== undefined)
        );
      case 'accept':
        return this.pendingResumeFor(nick, parsed) !== undefined;
      case 'chat':
        return this.answersOurPassiveChat(nick, parsed);
      default:
        return false;
    }
  }

  // The sender accepted our resume: start receiving (appending) from our partial.
  private handleDccAccept(nick: string, accept: DccAccept): void {
    const found = this.pendingResumeFor(nick, accept);
    if (!found) return; // unsolicited / stale ACCEPT
    const { key, pending } = found;
    // Confirm the ACCEPT is for our pending offer (the port it echoes must match)
    // BEFORE consuming the pending entry — a stray/mismatched ACCEPT must not clear
    // the timer or fail a still-valid pending resume.
    if (accept.port !== pending.offer.port) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.dccPendingResume.delete(key);
    // We asked to resume from exactly our partial's size; the sender must echo it.
    // Any other position (a buggy or malicious ACCEPT) would mean appending at the
    // wrong offset — and the position is attacker-controlled — so refuse it rather
    // than truncate/extend the file to match.
    if (accept.position !== pending.startOffset) {
      markDccFailed(
        pending.transferId,
        pending.startOffset,
        `sender accepted an unexpected resume position (${accept.position})`,
      );
      this.dccLine(nick, `DCC: "${accept.filename}" — sender accepted a bad resume position`);
      this.publishDcc(pending.transferId);
      return;
    }
    if (pending.offer.passive) {
      this.listenForPassiveDcc(
        pending.transferId,
        pending.nick,
        pending.offer,
        pending.destPath,
        pending.startOffset,
      );
      return;
    }
    this.startDccReceiver(
      pending.transferId,
      pending.nick,
      pending.offer,
      pending.destPath,
      pending.startOffset,
      parseCrcFromFilename(pending.offer.filename),
    );
  }

  // Answer a passive offer (#1145): listen, tell the sender where, and take the
  // file over the connection they make. One connection, from wherever: the
  // offer's address is a placeholder (irssi's 1.1.1.1, HexChat's 199) or the
  // sender's LAN address, so there is nothing to check the peer against.
  private listenForPassiveDcc(
    transferId: number,
    nick: string,
    offer: DccSend,
    destPath: string,
    startOffset: number,
  ): void {
    // Held from before the port binds, so a cancel or teardown meanwhile finds
    // it (endPassiveDccListen); whatever ended it removed it.
    const entry: { handle: DccListenHandle | null; startOffset: number } = {
      handle: null,
      startOffset,
    };
    this.dccPassiveListens.set(transferId, entry);
    const ours = (): boolean => this.dccPassiveListens.get(transferId) === entry;
    const fail = (reason: string, line: string): void => {
      this.dccPassiveListens.delete(transferId);
      markDccFailed(transferId, startOffset, reason);
      this.publishDcc(transferId);
      this.dccLine(nick, line);
    };
    // The wait for the sender starts when our answer has gone (#1149). An SSEND
    // is taken over TLS, with us as its server (#1157).
    openDccListener({ timeoutMs: null, secure: offer.secure }).then(
      (handle) => {
        if (!ours()) {
          handle.close();
          return;
        }
        // The answer rides the IRC link, which drops a write silently during
        // a reconnect (see dccCanSendOffer).
        if (this.conn.state !== 'connected') {
          handle.close();
          fail(
            'the network disconnected',
            `DCC: couldn't answer ${nick}'s offer of "${offer.filename}": not connected`,
          );
          return;
        }
        const host = dccExternalHost();
        const body =
          host && offer.token !== null
            ? buildDccSendReply(
                offer.filename,
                host,
                handle.port,
                offer.size,
                offer.token,
                offer.secure,
              )
            : null;
        if (!body) {
          handle.close();
          const reason = 'LURKER_DCC_EXTERNAL_HOST is not a usable address';
          fail(reason, `DCC: couldn't answer ${nick}'s offer of "${offer.filename}": ${reason}`);
          return;
        }
        entry.handle = handle;
        this.conn.writeCtcp(nick, 'DCC', body, {
          live: ours,
          onSent: () => {
            if (ours()) handle.armTimeout(PASSIVE_DCC_RECEIVE_WAIT_MS);
          },
          onDropped: () => {
            if (!ours()) return;
            fail(
              'the connection dropped',
              `DCC: couldn't answer ${nick}'s offer of "${offer.filename}": the connection dropped`,
            );
            handle.close();
          },
        });
        this.dccLine(
          nick,
          `DCC: accepted "${offer.filename}" (${formatBytes(offer.size)}) from ${nick}, ` +
            'waiting for them to connect…',
        );
        handle.accepted.then(
          (socket) => {
            if (!ours()) {
              socket.destroy();
              return;
            }
            this.dccPassiveListens.delete(transferId);
            this.startDccReceiver(
              transferId,
              nick,
              offer,
              destPath,
              startOffset,
              parseCrcFromFilename(offer.filename),
              socket,
            );
          },
          (err: unknown) => {
            // Gone already means it was closed on purpose (a cancel, teardown).
            if (!ours() || err instanceof DccListenerClosedError) return;
            if (err instanceof DccListenerTimeoutError) {
              fail(
                `${nick} never connected`,
                `DCC: ${nick} never connected to send "${offer.filename}"; their offer may have expired`,
              );
              return;
            }
            // The sender connected and the TLS handshake failed (#1157): the
            // one thing worth telling, since "never connected" is the opposite.
            const why = err instanceof Error ? err.message : String(err);
            fail(
              `${nick} connected, but ${why}`,
              `DCC: ${nick} connected to send "${offer.filename}", but ${why}`,
            );
          },
        );
      },
      (err: unknown) => {
        if (!ours()) return;
        const reason = `couldn't open a DCC listening port: ${err instanceof Error ? err.message : err}`;
        fail(reason, `DCC: can't take "${offer.filename}" from ${nick}: ${reason}`);
      },
    );
  }

  // Build + start the receive engine for a transfer (fresh: startOffset 0;
  // resume: startOffset > 0, appending). Wires throttled progress, completion
  // (with CRC verdict), and failure back to the row + status buffer.
  private startDccReceiver(
    transferId: number,
    nick: string,
    offer: DccSend,
    destPath: string,
    startOffset: number,
    expectedCrc: string | null,
    socket?: net.Socket,
  ): void {
    const resumed = startOffset > 0;
    let lastDbAt = 0;
    const receiver = new DccReceiver({
      host: offer.host,
      port: offer.port,
      socket,
      secure: offer.secure,
      size: offer.size,
      destPath,
      startOffset,
      onProgress: (received) => {
        const now = Date.now();
        if (now - lastDbAt >= 3000) {
          lastDbAt = now;
          // Live progress to every open view, from the row the write returns.
          // Progress is not a line in the log (#1085): the status bar and
          // Files show it.
          const row = updateDccReceivedBytes(this.conn.network.user_id, transferId, received);
          if (row) this.publishDccRow(row);
        }
      },
      onDone: (received, crc) => {
        this.dccReceivers.delete(transferId);
        if (!resumed || expectedCrc == null) {
          const actual = resumed ? null : crc32Hex(crc);
          this.finishDccReceive(transferId, nick, offer, received, expectedCrc, actual);
          return;
        }
        // A resume only hashed what it appended. The whole file is on disk now,
        // so read it back and check it against the name's CRC32 (#1082); the
        // bot's queue waits on 'verifying' as on any pack still out.
        updateDccTransferState(transferId, 'verifying');
        this.publishDcc(transferId);
        crc32OfFile(destPath)
          .then(
            (whole) => crc32Hex(whole),
            () => null,
          )
          .then((actual) => {
            // Cancelled meanwhile, or the row cleared: leave it be.
            if (getDccTransfer(this.conn.network.user_id, transferId)?.state !== 'verifying')
              return;
            this.finishDccReceive(transferId, nick, offer, received, expectedCrc, actual);
          });
      },
      onError: (err, received) => {
        this.dccReceivers.delete(transferId);
        // We ended the connection under a queued pack (#1085): it is an
        // interruption, which puts it back in its queue, not the user's cancel.
        if (
          this.xdccInterrupted &&
          getDccTransfer(this.conn.network.user_id, transferId)?.pack != null
        ) {
          markDccFailed(transferId, received, 'interrupted by a reconnect');
          this.publishDcc(transferId);
          return;
        }
        // A user-initiated cancel surfaces as a distinct 'cancelled' state, not a
        // failure (cancel() settles with this exact message).
        if (err.message === 'cancelled') {
          // The receiver's own count, not the last checkpoint (#1125).
          markDccCancelled(transferId, received);
          this.dccLine(nick, `DCC: cancelled "${offer.filename}"`);
        } else {
          markDccFailed(transferId, received, err.message);
          this.dccLine(nick, `DCC: failed "${offer.filename}" — ${err.message}`);
        }
        this.publishDcc(transferId);
      },
    });
    this.dccReceivers.set(transferId, receiver);
    receiver.start();
  }

  // A receive's end: how its bytes checked out against the filename CRC32, the
  // row and the kept file, and the line in the DM. `actual` is the whole file's
  // CRC32, or null when a resumed file couldn't be read back.
  private finishDccReceive(
    transferId: number,
    nick: string,
    offer: DccSend,
    received: number,
    expectedCrc: string | null,
    actual: string | null,
  ): void {
    const status: DccCrcStatus =
      expectedCrc == null
        ? 'absent'
        : actual == null
          ? 'unverified'
          : actual === expectedCrc
            ? 'ok'
            : 'mismatch';
    const kept = markDccCompleted(transferId, received, actual, status);
    const badge =
      status === 'ok'
        ? ' ✓ CRC verified'
        : status === 'mismatch'
          ? ` ⚠ CRC MISMATCH (got ${actual}, expected ${expectedCrc})`
          : status === 'unverified'
            ? ' (resumed — size verified)'
            : '';
    this.dccLine(
      nick,
      `DCC: received "${offer.filename}" (${formatBytes(received)}) from ${nick}${badge}`,
    );
    this.publishDcc(transferId);
    if (kept) this.publishDccFile(kept);
  }

  // Push a transfer row to ALL the user's clients (user-scoped, not buffer-scoped)
  // so the DCC window updates live, as a { kind: 'dcc-transfer' } frame.
  private publishDcc(transferId: number): void {
    const transfer = getDccTransfer(this.conn.network.user_id, transferId);
    if (transfer) this.publishDccRow(transfer);
  }

  private publishDccRow(transfer: DccTransferRow): void {
    // Every end of a transfer passes through here, which makes it the one
    // place a queued pack's end moves its bot's queue on (#1085).
    this.settleXdcc(transfer);
    if (this.conn.disposed) return;
    this.conn.onUserFrame({ kind: 'dcc-transfer', transfer });
  }

  // A file the account now keeps (#1133), for the Files view.
  private publishDccFile(file: DccFile): void {
    if (this.conn.disposed) return;
    this.conn.onUserFrame({ kind: 'dcc-file', file });
  }

  // Accept a previously-recorded unsolicited offer (pending_approval): rebuild the
  // offer from the stored row and run the normal accept path. The offer may be
  // stale (the bot stopped listening) — that surfaces as a connect failure.
  acceptPendingDcc(row: DccTransferRow): void {
    if (this.conn.disposed) return;
    // ⚠⚠ Gated HERE as well as at the offer, because a pending row outlives the
    // setting that let it in: an offer recorded while the network was direct is
    // still sitting in the DCC window after the user configures a proxy and
    // reconnects, and accepting it dials the peer with a bare net.connect —
    // leaking exactly the address the proxy exists to hide. The offer-side gate
    // stops new ones; this stops the backlog.
    if (this.dccBlockedByProxy()) {
      updateDccTransferState(
        row.id,
        'failed',
        'this network goes through a proxy — a direct file transfer would reveal this server’s address',
      );
      this.publishDcc(row.id);
      return;
    }
    // Only an unsolicited offer still awaiting a decision can be accepted; a row
    // that already moved on (receiving/terminal) is a no-op.
    if (row.state !== 'pending_approval') return;
    // A pending row recorded before the peer_host/peer_port columns existed (or
    // whose address didn't decode) can't be dialed. Fail it VISIBLY rather than
    // silently no-op — otherwise the API returns 200 and the UI shows the Accept
    // doing nothing, with the row stuck pending forever.
    if (row.peer_host == null || row.peer_port == null) {
      updateDccTransferState(row.id, 'failed', 'offer is missing its address — cannot reconnect');
      this.publishDcc(row.id);
      return;
    }
    if (
      row.passive === 1 &&
      Date.now() - Date.parse(row.created_at) > PASSIVE_DCC_OFFER_MAX_AGE_MS
    ) {
      updateDccTransferState(row.id, 'failed', 'the offer expired, so ask them to send it again');
      this.publishDcc(row.id);
      return;
    }
    this.acceptDccOffer(row.id, row.peer_nick, {
      kind: 'send',
      filename: row.filename,
      host: row.peer_host,
      port: row.peer_port,
      size: row.advertised_size,
      token: row.token,
      passive: row.passive === 1,
      secure: row.secure === 1,
    });
  }

  // Reject a pending offer (no download). Guarded to the offer states so a late
  // /dcc reject can't clobber a row that already completed/failed/cancelled.
  rejectDcc(transferId: number): void {
    const row = getDccTransfer(this.conn.network.user_id, transferId);
    if (!row || (row.state !== 'pending_approval' && row.state !== 'requested')) return;
    updateDccTransferState(transferId, 'rejected');
    this.publishDcc(transferId);
  }

  // Cancel a transfer: abort the live receiver if one is running (its onError
  // marks 'cancelled'), otherwise flip a still-active row to 'cancelled'.
  cancelDcc(transferId: number): void {
    // A queued pack (#1085): one still waiting just leaves the queue; one out
    // or downloading also tells its bot, so the bot's slot goes to someone
    // else. XDCC REMOVE takes back a request (iroffer drops everything of
    // ours it queued, and only one is ever out); XDCC CANCEL ends a send
    // (xdccJS, xget).
    const xdcc = getDccTransfer(this.conn.network.user_id, transferId);
    if (xdcc?.pack != null && xdcc.direction === 'recv') {
      if (xdcc.state === 'queued') {
        if (deleteQueuedXdcc(this.conn.network.user_id, transferId)) {
          this.publishDccCleared([transferId]);
        }
        return;
      }
      if (this.conn.state === 'connected') {
        if (xdcc.state === 'requested') {
          this.conn.writeLine('PRIVMSG', xdcc.peer_nick, 'XDCC REMOVE', null);
          // The bot drops every request of ours it holds, not just this one:
          // any other out to it (a typed one beside the queue's) ends too.
          for (const other of listXdccQueue(this.conn.network.user_id, this.conn.network.id)) {
            if (
              other.id === transferId ||
              other.state !== 'requested' ||
              !this.sameDccPeer(other.peer_nick, xdcc.peer_nick)
            ) {
              continue;
            }
            this.stopWaitingForXdccBot(other.id);
            this.xdccSettled.add(other.id);
            updateDccTransferState(
              other.id,
              'cancelled',
              'removed from the bot queue with the others',
            );
            this.publishDcc(other.id);
          }
        } else if (xdcc.state === 'connecting' || xdcc.state === 'receiving') {
          this.conn.writeLine('PRIVMSG', xdcc.peer_nick, 'XDCC CANCEL', null);
        }
      }
    }
    const receiver = this.dccReceivers.get(transferId);
    if (receiver) {
      receiver.cancel();
      return; // onError → 'cancelled' + publishDcc
    }
    const sender = this.dccSenders.get(transferId);
    if (sender) {
      sender.cancel();
      return; // onError → 'cancelled' + publishDcc
    }
    if (this.endPassiveDccListen(transferId)) return;
    const offer = this.dccSendOffers.get(transferId);
    if (offer) {
      this.endDccSendOffer(offer, 'cancelled');
      this.dccLine(offer.nick, `DCC: withdrew the offer of "${offer.name}" to ${offer.nick}`);
      return;
    }
    // No live receiver yet — but the transfer may be in the RESUME wait window
    // (requestDccResume armed a timer and a pending entry, with the receiver only
    // starting on the bot's DCC ACCEPT). Tear that down, or the timer would fire
    // markDccFailed over our 'cancelled', or a late ACCEPT would start the
    // download after the user cancelled it.
    this.clearPendingResume(transferId);
    const row = getDccTransfer(this.conn.network.user_id, transferId);
    if (!row || !DCC_ACTIVE_STATES.has(row.state)) return; // don't clobber a terminal row
    // No receiver (a resume still waiting, or a row a restart left behind): the
    // file on disk is the truth, not the last checkpoint (#1125).
    markDccCancelled(transferId, dccFileBytes(row.destination_path));
    this.publishDcc(transferId);
  }

  // Drop any armed DCC RESUME wait for this transfer (clear its timeout + pending
  // entry). The map is keyed by nick|filename, so find the entry by transferId.
  private clearPendingResume(transferId: number): void {
    for (const [key, pending] of this.dccPendingResume) {
      if (pending.transferId !== transferId) continue;
      if (pending.timer) clearTimeout(pending.timer);
      this.dccPendingResume.delete(key);
      return;
    }
  }

  // --- DCC SEND (#1086) ------------------------------------------------------
  //
  // Offering one of the account's DCC files (#1133) to a peer. Active by
  // default: we listen on a port from the configured range and offer
  // `DCC SEND <file> <addr> <port> <size>`. Passive (port 0 and a token; the
  // receiver listens and replies with where to connect) is `-passive`, or what
  // an offer falls back to when this server can't listen (#1154). A peer's RESUME is answered with ACCEPT,
  // and the send starts from there. An offer nobody takes expires after five
  // minutes, which ends the offer, not the file.

  /**
   * Offer `file` to `nick`. Returns the new transfer's id, or why it can't be
   * offered at all. What happens after (the peer connecting, declining, the
   * offer expiring) lands on the transfer row and as status lines.
   */
  offerDccSend(
    file: { id: number; path: string; name: string; size: number },
    nick: string,
    opts: { passive?: boolean; secure?: boolean } = {},
  ): { transferId: number } | { status: number; error: string } {
    // The offer rides the IRC link, which drops a write silently during a
    // reconnect (see dccCanSendOffer).
    if (this.conn.disposed || this.conn.state !== 'connected') {
      return { status: 409, error: 'network not connected' };
    }
    if (!isSinglePeerTarget(nick)) {
      return { status: 400, error: 'a DCC file goes to one person, not a channel or a list' };
    }
    if (this.dccBlockedByProxy()) {
      return { status: 409, error: "DCC does not go through this network's proxy" };
    }
    // Active whenever this server can listen, as every client takes that; when
    // it can't, passive is the one offer that can work, so it's made without
    // asking (#1154). The line in the DM says "(passive)". Chat stays opt-in:
    // far fewer clients answer a passive chat offer.
    const passive = opts.passive === true || !dccActiveListenAvailable();
    // Over TLS when asked (#1157): KVIrc's SSEND, which only KVIrc takes today.
    const secure = opts.secure === true;
    // As the download route judges it: a file removed or replaced by hand.
    // HexChat refuses an offer of size 0 (dcc.c:2649), and Quassel fails on one.
    if (file.size === 0) return { status: 400, error: 'an empty file cannot be sent over DCC' };
    const stat = fs.statSync(file.path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== file.size) {
      return { status: 410, error: 'file is no longer on the server' };
    }
    const token = passive ? this.mintDccToken() : null;
    if (token === -1) {
      return { status: 409, error: 'too many passive DCC offers are already pending' };
    }
    const wireName = dccWireFilename(file.name);
    const transferId = insertDccSend(this.conn.network.user_id, {
      network_id: this.conn.network.id,
      peer_nick: nick,
      file_id: file.id,
      filename: file.name,
      size: file.size,
      passive,
      token,
      secure,
    });
    // The offer's five minutes start when it has gone out (armDccSendExpiry).
    const offer: DccSendOffer = {
      transferId,
      nick,
      filePath: file.path,
      name: file.name,
      wireName,
      size: file.size,
      token,
      secure,
      listener: null,
      port: 0,
      resumeAt: 0,
      dial: null,
      timer: null,
    };
    this.dccSendOffers.set(transferId, offer);
    this.publishDcc(transferId);
    if (token !== null) {
      this.conn.writeCtcp(nick, 'DCC', buildDccSendPassive(wireName, file.size, token, secure), {
        live: () => this.dccSendOffers.get(transferId) === offer,
        onSent: () => this.armDccSendExpiry(offer),
        onDropped: () => this.dropDccSendOffer(offer),
      });
      this.dccLine(
        nick,
        `DCC: offered "${file.name}" (${formatBytes(file.size)}) to ${nick} (passive${
          secure ? ', secure' : ''
        }) — waiting for them to answer…`,
      );
    } else {
      this.listenForDccSend(offer);
    }
    return { transferId };
  }

  // Bind a port for an active offer, then send it.
  private listenForDccSend(offer: DccSendOffer): void {
    // The listener outlasts the offer a little, so the offer's own timer is
    // what expires it and says so. An SSEND's port is a TLS server (#1157).
    openDccListener({ timeoutMs: null, secure: offer.secure }).then(
      (handle) => {
        if (this.dccSendOffers.get(offer.transferId) !== offer) {
          handle.close(); // withdrawn while the port was binding
          return;
        }
        // The link can drop while the port binds, and a CTCP written then is
        // silently lost (see dccCanSendOffer).
        if (this.conn.state !== 'connected') {
          handle.close();
          this.endDccSendOffer(offer, 'failed', 'the network disconnected');
          this.dccLine(offer.nick, `DCC: couldn't offer "${offer.name}" — not connected`);
          return;
        }
        const host = dccExternalHost();
        const body = host
          ? buildDccSend(offer.wireName, host, handle.port, offer.size, offer.secure)
          : null;
        if (!body) {
          handle.close();
          const reason = 'LURKER_DCC_EXTERNAL_HOST is not a usable address';
          this.endDccSendOffer(offer, 'failed', reason);
          this.dccLine(offer.nick, `DCC: couldn't offer "${offer.name}" — ${reason}`);
          return;
        }
        offer.listener = handle;
        offer.port = handle.port;
        this.conn.writeCtcp(offer.nick, 'DCC', body, {
          live: () => this.dccSendOffers.get(offer.transferId) === offer,
          // The offer's five minutes, and the listener's, run from when the
          // offer has gone (#1149).
          onSent: () => {
            if (this.dccSendOffers.get(offer.transferId) !== offer) return;
            this.armDccSendExpiry(offer);
            handle.armTimeout(DCC_SEND_OFFER_TTL_MS + 10_000);
          },
          onDropped: () => this.dropDccSendOffer(offer),
        });
        this.dccLine(
          offer.nick,
          `DCC: offered "${offer.name}" (${formatBytes(offer.size)}) to ${offer.nick}${
            offer.secure ? ' (secure)' : ''
          } — waiting for them to accept…`,
        );
        handle.accepted.then(
          (socket) => {
            if (this.takeDccSendOffer(offer)) this.startDccSender(offer, socket);
            else socket.destroy();
          },
          (err: unknown) => {
            // Closed by whatever ended the offer, which said so. Anything else
            // while the offer is still live is the peer's: it connected and
            // failed the TLS handshake (#1157), and the one-shot port is gone,
            // so the offer ends now rather than sitting `offered` until its
            // five minutes run out with no reason given.
            if (this.dccSendOffers.get(offer.transferId) !== offer) return;
            if (err instanceof DccListenerClosedError) return;
            const why = err instanceof Error ? err.message : String(err);
            const reason = `${offer.nick} connected, but ${why}`;
            this.endDccSendOffer(offer, 'failed', reason);
            this.dccLine(
              offer.nick,
              `DCC: sending "${offer.name}" to ${offer.nick} failed — ${reason}`,
            );
          },
        );
      },
      (err: unknown) => {
        const reason = `couldn't open a DCC listening port: ${err instanceof Error ? err.message : err}`;
        // Not when the offer was withdrawn while the port was binding.
        if (this.endDccSendOffer(offer, 'failed', reason)) {
          this.dccLine(offer.nick, `DCC: couldn't offer "${offer.name}" — ${reason}`);
        }
      },
    );
  }

  // The offer of ours this RESUME is about. irssi matches by port, not name
  // (dcc-resume.c:103), and so do we; a passive offer by its token, whatever
  // the port: irssi, HexChat and KVIrc send 0 there, WeeChat the port it is
  // listening on (irc-server.c:6364-6378). Names are no use: KVIrc escapes a
  // space, WeeChat converts it. Not once the peer is connecting, when there is
  // nothing left to resume.
  private dccSendOfferForResume(nick: string, r: DccResume): DccSendOffer | undefined {
    for (const o of this.dccSendOffers.values()) {
      if (!this.sameDccPeer(o.nick, nick) || o.dial) continue;
      if (r.token !== null ? o.token === r.token : o.port !== 0 && o.port === r.port) return o;
    }
    return undefined;
  }

  // A receiver asked to resume from `position`. Anything inside the file is
  // answered with ACCEPT, and the send starts there once it connects. At or
  // past the end it already has everything, or is confused: irssi rejects
  // that and ends the offer (dcc-resume.c:115-118), and so do we.
  private handleDccResume(offer: DccSendOffer, r: DccResume): void {
    if (r.position >= offer.size) {
      this.conn.client.ctcpResponse(offer.nick, 'DCC', `REJECT SEND ${offer.wireName}`);
      this.endDccSendOffer(offer, 'failed', `asked to resume at ${r.position}, past the end`);
      this.dccLine(
        offer.nick,
        `DCC: ${offer.nick} asked to resume "${offer.name}" past its end; withdrew the offer`,
      );
      return;
    }
    offer.resumeAt = r.position;
    // Withdrawn or expired before its turn: the receiver is not told to resume
    // what no longer exists (#1149).
    this.conn.writeCtcp(
      offer.nick,
      'DCC',
      buildDccAccept(offer.wireName, r.port, r.position, r.token !== null ? offer.token : null),
      { live: () => this.dccSendOffers.get(offer.transferId) === offer },
    );
  }

  // A passive offer of ours to `nick` carrying `token`, still waiting.
  private passiveDccSendFor(nick: string, token: number | null): DccSendOffer | undefined {
    if (token === null) return undefined;
    for (const o of this.dccSendOffers.values()) {
      if (o.token === token && !o.dial && this.sameDccPeer(o.nick, nick)) return o;
    }
    return undefined;
  }

  // A passive offer of ours to `nick` with `token` that ended a while ago.
  private lateDccSendReply(nick: string, token: number | null): { name: string } | undefined {
    if (token === null) return undefined;
    const e = this.endedPassiveSends.get(this.passiveSendKey(nick, token));
    return e && Date.now() - e.at <= ENDED_PASSIVE_SEND_MEMORY_MS ? e : undefined;
  }

  private passiveSendKey(nick: string, token: number): string {
    return `${foldTargetFor(this.conn.network.id, nick)} ${token}`;
  }

  // Whether a token is held by an ended offer still remembered: a new offer
  // with it would take a late answer to the old one as its own, and send the
  // wrong file.
  private endedPassiveSendHolds(token: number): boolean {
    const now = Date.now();
    for (const [key, e] of this.endedPassiveSends) {
      if (now - e.at > ENDED_PASSIVE_SEND_MEMORY_MS) this.endedPassiveSends.delete(key);
      else if (key.endsWith(` ${token}`)) return true;
    }
    return false;
  }

  private ownsPassiveDccSendToken(token: number): boolean {
    for (const o of this.dccSendOffers.values()) if (o.token === token) return true;
    return false;
  }

  // Our own passive offer, as echo-message hands it back: our token, sent to
  // the peer we offered it to.
  private isOurPassiveDccSendEcho(token: number, target: string): boolean {
    for (const o of this.dccSendOffers.values()) {
      if (o.token === token && this.sameDccPeer(o.nick, target)) return true;
    }
    return false;
  }

  // One nick, as this network folds case: on rfc1459 `Bob[m]` answers as
  // `bob{m}`.
  private sameDccPeer(a: string, b: string): boolean {
    return foldTargetFor(this.conn.network.id, a) === foldTargetFor(this.conn.network.id, b);
  }

  // The receiver answered our passive offer: connect to where it listens.
  private dialDccSend(offer: DccSendOffer, host: string, port: number): void {
    if (!dccAllowPrivateHosts() && isBlockedDccHost(host)) {
      this.endDccSendOffer(offer, 'failed', `blocked address ${host}`);
      this.dccLine(
        offer.nick,
        `DCC: not sending "${offer.name}" — ${offer.nick} answered with ${host}, a private or reserved address`,
      );
      return;
    }
    // Over TLS for an SSEND (#1157), ready only once the handshake is done;
    // the connect timeout covers the handshake too.
    const { socket: sock, ready } = dialDccPeer(host, port, offer.secure);
    offer.dial = sock;
    sock.setTimeout(DCC_CHAT_CONNECT_TIMEOUT_MS);
    // 'connect' is the TCP leg; a failure past it is the TLS handshake's, and
    // "couldn't connect" would be the opposite of what happened.
    let connected = false;
    sock.once('connect', () => {
      connected = true;
    });
    const onTimeout = (): void => {
      sock.destroy(new Error(connected ? 'timed out' : 'connection timed out'));
    };
    const onError = (err: Error): void => {
      if (this.dccSendOffers.get(offer.transferId) !== offer) return;
      const reason = connected
        ? `connected to ${host}:${port}, but the TLS handshake failed — ${err.message}`
        : `couldn't connect to ${host}:${port} — ${err.message}`;
      this.endDccSendOffer(offer, 'failed', reason);
      this.dccLine(offer.nick, `DCC: sending "${offer.name}" to ${offer.nick} failed — ${reason}`);
    };
    sock.once('timeout', onTimeout);
    sock.once('error', onError);
    sock.once(ready, () => {
      // Past connect, the socket is the sender's.
      sock.setTimeout(0);
      sock.off('timeout', onTimeout);
      sock.off('error', onError);
      offer.dial = null;
      if (this.takeDccSendOffer(offer)) this.startDccSender(offer, sock);
      else sock.destroy();
    });
  }

  // A receiver declined a file we offered: irssi's `DCC REJECT SEND <file>`, a
  // CTCP reply. Matched by peer and name, as irssi finds it (dcc.c:413). True
  // when it was about an offer of ours.
  handleDccRejectSend(event: Record<string, unknown>): boolean {
    const nick = event.nick as string | undefined;
    if (!nick) return false;
    const file = parseDccRejectSend(parseCtcp(String(event.message ?? '')).args);
    if (file === null) return false;
    for (const o of this.dccSendOffers.values()) {
      if (!this.sameDccPeer(o.nick, nick) || o.wireName !== file) continue;
      this.endDccSendOffer(o, 'rejected');
      this.dccLine(o.nick, `DCC: ${o.nick} declined "${o.name}"`);
      return true;
    }
    return false;
  }

  private expireDccSend(transferId: number): void {
    const offer = this.dccSendOffers.get(transferId);
    if (!offer) return;
    this.endDccSendOffer(offer, 'failed', 'not accepted within 5 minutes');
    this.dccLine(offer.nick, `DCC: ${offer.nick} didn't accept "${offer.name}" within 5 minutes`);
  }

  // The offer's five minutes, from when it actually went out (#1149).
  private armDccSendExpiry(offer: DccSendOffer): void {
    if (offer.timer) clearTimeout(offer.timer);
    offer.timer = setTimeout(() => this.expireDccSend(offer.transferId), DCC_SEND_OFFER_TTL_MS);
    offer.timer.unref?.();
  }

  // The offer went with its socket before it was sent (#1149).
  private dropDccSendOffer(offer: DccSendOffer): void {
    if (!this.endDccSendOffer(offer, 'failed', 'connection dropped before the offer was sent'))
      return;
    this.dccLine(offer.nick, `DCC: couldn't offer "${offer.name}" — the connection dropped first`);
  }

  // The peer connected: the offer is over and the send begins. False when the
  // offer already ended (withdrawn, expired, declined).
  private takeDccSendOffer(offer: DccSendOffer): boolean {
    if (this.dccSendOffers.get(offer.transferId) !== offer) return false;
    this.dccSendOffers.delete(offer.transferId);
    if (offer.timer) clearTimeout(offer.timer);
    offer.listener?.close();
    return true;
  }

  // End an offer nobody took, and record how. False when it had ended already.
  private endDccSendOffer(
    offer: DccSendOffer,
    state: 'failed' | 'cancelled' | 'rejected',
    error = '',
  ): boolean {
    if (this.dccSendOffers.get(offer.transferId) !== offer) return false;
    this.dccSendOffers.delete(offer.transferId);
    if (offer.timer) clearTimeout(offer.timer);
    offer.listener?.close();
    offer.dial?.destroy();
    if (offer.token !== null) {
      this.endedPassiveSends.set(this.passiveSendKey(offer.nick, offer.token), {
        name: offer.name,
        at: Date.now(),
      });
    }
    if (state === 'failed') markDccFailed(offer.transferId, 0, error);
    else if (state === 'cancelled') markDccCancelled(offer.transferId, 0);
    else updateDccTransferState(offer.transferId, 'rejected');
    this.publishDcc(offer.transferId);
    return true;
  }

  // A deliberate disconnect or teardown ends sends and the offers nobody took:
  // their RESUME and cancel ride this connection, which stopNetwork drops from
  // the map, so nothing could reach them after.
  // Stop answering a passive offer, cancelled, while its port binds or once
  // it listens. False when there was none.
  private endPassiveDccListen(transferId: number): boolean {
    const listen = this.dccPassiveListens.get(transferId);
    if (!listen) return false;
    this.dccPassiveListens.delete(transferId);
    listen.handle?.close();
    markDccCancelled(transferId, listen.startOffset);
    this.publishDcc(transferId);
    return true;
  }

  // On a deliberate disconnect as well as a dispose, because a stopped
  // network is unmapped: a cancel after it never reaches this connection.
  endPassiveDccListens(): void {
    // Deleting the entry being visited is safe in a Map's iteration.
    for (const transferId of this.dccPassiveListens.keys()) this.endPassiveDccListen(transferId);
  }

  endDccSends(): void {
    for (const sender of this.dccSenders.values()) sender.cancel();
    this.dccSenders.clear();
    // Deleting the entry being visited is safe in a Map's iteration.
    for (const offer of this.dccSendOffers.values()) this.endDccSendOffer(offer, 'cancelled');
  }

  private startDccSender(offer: DccSendOffer, socket: net.Socket): void {
    const { transferId, nick, name, size, resumeAt } = offer;
    markDccSending(transferId, resumeAt);
    this.publishDcc(transferId);
    this.dccLine(
      nick,
      resumeAt > 0
        ? `DCC: resuming "${name}" for ${nick} from ${formatBytes(resumeAt)} / ${formatBytes(size)}…`
        : `DCC: sending "${name}" (${formatBytes(size)}) to ${nick}…`,
    );
    let lastDbAt = 0;
    const sender = new DccSender({
      socket,
      filePath: offer.filePath,
      size,
      startOffset: resumeAt,
      onProgress: (confirmed) => {
        const now = Date.now();
        if (now - lastDbAt >= 3000) {
          lastDbAt = now;
          const row = updateDccReceivedBytes(this.conn.network.user_id, transferId, confirmed);
          if (row) this.publishDccRow(row);
        }
      },
      onDone: () => {
        this.dccSenders.delete(transferId);
        markDccCompleted(transferId, size);
        this.dccLine(nick, `DCC: sent "${name}" (${formatBytes(size)}) to ${nick}`);
        this.publishDcc(transferId);
      },
      onError: (err, confirmed) => {
        this.dccSenders.delete(transferId);
        if (err.message === 'cancelled') {
          markDccCancelled(transferId, confirmed);
          this.dccLine(nick, `DCC: cancelled sending "${name}" to ${nick}`);
        } else {
          markDccFailed(transferId, confirmed, err.message);
          this.dccLine(nick, `DCC: sending "${name}" to ${nick} failed — ${err.message}`);
        }
        this.publishDcc(transferId);
      },
    });
    this.dccSenders.set(transferId, sender);
    sender.start();
  }

  // --- DCC CHAT (#270) -------------------------------------------------------
  //
  // A DCC chat is a direct TCP conversation with one peer, surfaced as a `=nick`
  // buffer. Nothing about it touches the IRC connection except the CTCP offer
  // that sets it up, so a live chat survives a reconnect the way irssi's does —
  // but it cannot outlive the process, while the buffer and its history do.
  //
  // ⚠⚠ `=nick` is a buffer name, never an IRC target. ircManager's send paths are
  // the guard that keeps it off the wire; see the note there.

  // Bind a listening port for a chat with `nick`, handing it back only if the
  // chat is still wanted once the port is bound — else null, port released.
  //
  // ⚠⚠ The gap between "may we offer?" and the port actually being bound is
  // real, and everything that ends an offer used to miss it: the listener only
  // joins dccChatListeners once bound, so a `/dcc close chat` landing in the gap
  // found nothing ("no live DCC chat") while the offer went out anyway, and a
  // dispose() there sent the offer on a connection being torn down and leaked
  // the port for its full timeout. So the request is registered BEFORE binding,
  // cancel and teardown remove it, and the resolution re-checks it — along with
  // the link, which a CTCP offer or reverse reply needs and which can drop in
  // the gap too.
  // What a chat offer's line does when it goes: start the listener's wait for
  // the peer (#1149). Dropped with its socket, the listener closes, quietly:
  // the map entry goes first, so the close reads as a cancel.
  private dccChatOfferHooks(
    handle: DccListenHandle,
    nick: string,
  ): WriteOptions & { live: () => boolean } {
    return {
      live: () => this.dccChatListeners.has(handle),
      onSent: () => {
        if (this.dccChatListeners.has(handle)) handle.armTimeout(DCC_CHAT_LISTEN_WAIT_MS);
      },
      onDropped: () => {
        if (!this.dccChatListeners.delete(handle)) return;
        handle.close();
        this.dccChatNotice(nick, `DCC chat offer to ${nick} not sent: the connection dropped.`);
      },
    };
  }

  private openDccChatListener(nick: string, secure: boolean): Promise<DccListenHandle | null> {
    const key = nick.toLowerCase();
    const request = {};
    this.dccListenerRequests.set(key, request);
    const settle = (): boolean => {
      const current = this.dccListenerRequests.get(key) === request;
      if (current) this.dccListenerRequests.delete(key);
      return current;
    };
    // The wait for the peer starts when the offer has gone (dccChatOfferHooks).
    // An SCHAT's port is a TLS server (#1157).
    return openDccListener({ timeoutMs: null, secure }).then(
      (handle) => {
        const current = settle();
        if (current && !this.conn.disposed && this.conn.state === 'connected') return handle;
        handle.close();
        // Cancelled or torn down: nothing to say — the canceller said it. A
        // link that dropped by itself mid-bind would otherwise vanish silently.
        if (current && !this.conn.disposed) {
          this.dccChatNotice(
            nick,
            `Couldn't send the DCC chat offer — ${this.conn.network.name} disconnected.`,
          );
        }
        return null;
      },
      (err) => {
        if (!settle() || this.conn.disposed) return null; // cancelled: stay quiet
        throw err;
      },
    );
  }

  // A token correlating a passive offer with its reverse reply. irssi and
  // repartee both mint `rand() % 64` (dcc-chat.c:527, handlers_dcc.rs:204), and
  // staying in that range keeps us inside what every implementation round-trips.
  // ⚠ Never 0: HexChat and ZoiteChat drop an offer with token 0 as malformed,
  // without a word (dcc.c:2534 for CHAT, 2648-2650 for SEND).
  private mintDccToken(): number {
    // ⚠ Only 6 bits, so two outstanding passive offers collide about 1 time in
    // 64. Skip a token already in flight: reusing one would have the displaced
    // offer's timer fire against the NEW entry (timing out the wrong chat, and
    // naming the wrong peer), and the real reply arrive with nothing to match.
    for (let i = 0; i < 64; i++) {
      const token = 1 + Math.floor(Math.random() * 63);
      if (
        !this.pendingPassiveChats.has(token) &&
        !this.ownsPassiveDccSendToken(token) &&
        !this.endedPassiveSendHolds(token)
      ) {
        return token;
      }
    }
    return -1; // every token in flight — caller reports it
  }

  private dccChatTarget(nick: string): string {
    return `${DCC_CHAT_PREFIX}${nick}`;
  }

  // Chat lifecycle status (offered / connected / closed / failed). PERSISTED via
  // publish rather than surfaceCtcp's ephemeral path, and deliberately: the
  // `=nick` buffer only exists because something was written to it, so an
  // ephemeral line would leave a failed or still-pending chat with no buffer at
  // all and the user with no idea what happened.
  private dccChatNotice(nick: string, text: string): void {
    this.conn.publish({ type: 'notice', target: this.dccChatTarget(nick), nick: 'DCC', text });
  }

  // A chat line, persisted + fanned out so the buffer has real history like a DM.
  // `kind: 'dcc-chat'` marks the row's transport; the column is free-form.
  private publishDccChatLine(nick: string, text: string, self: boolean, action = false): void {
    this.conn.publish({
      type: action ? 'action' : 'message',
      target: this.dccChatTarget(nick),
      nick: self ? this.conn.currentNick || 'me' : nick,
      text,
      kind: 'dcc-chat',
      self,
    });
  }

  /** Whether a live DCC chat with `nick` exists. */
  hasDccChat(nick: string): boolean {
    return this.dccChats.has(nick.toLowerCase());
  }

  /** Display nicks of every peer with a live session right now. */
  liveDccChatPeers(): string[] {
    return Array.from(this.dccChats.values(), (e) => e.nick);
  }

  /** Of those, the ones over TLS (an SCHAT, #1157). */
  liveSecureDccChatPeers(): string[] {
    return Array.from(this.dccChats.values())
      .filter((e) => e.secure)
      .map((e) => e.nick);
  }

  // Tell the client whether the `=nick` buffer has a live session behind it, so
  // it can say so the way a DM says its peer is offline. Ephemeral: the current
  // state also rides every snapshot (ircManager.snapshotForUser), which is what
  // a reloaded tab reads — a live event alone would leave it guessing.
  private publishDccChatState(nick: string, live: boolean, secure = false): void {
    this.conn.publishEphemeral({
      type: 'dcc-chat-state',
      target: this.conn.serverTarget(),
      from: nick,
      live,
      secure,
    });
  }

  // Both tiers of the DCC gate plus the proxy rule, checked at every chat entry
  // point. The gate is per-entry-point by doctrine (routes/dcc.ts), and the proxy
  // rule matters because DCC bypasses the tunnel in BOTH directions — a chat dial
  // or listen leaks the real address exactly as a file transfer would.
  // Sending a DCC offer or reverse reply rides the IRC link. During reconnect
  // backoff irc-framework silently DROPS the write, so without this the user
  // was told "offered … waiting for them to connect", a listening port from the
  // configured range was held for the full 120s, and the eventual timeout
  // blamed the peer. Accepting an ACTIVE offer needs no link — it only dials —
  // so this guards the sends alone.
  private dccCanSendOffer(nick: string): boolean {
    if (this.conn.state === 'connected') return true;
    this.dccChatNotice(
      nick,
      `Can't send a DCC chat offer while ${this.conn.network.name} is not connected.`,
    );
    return false;
  }

  // `started`: the peer is answering an offer we made, which a grant revoked
  // since doesn't stop (see dccRequestAllowed).
  private dccChatAllowed(nick: string, verb: string, started = false): boolean {
    if (this.conn.disposed) return false;
    if (!started && !dccChatEnabledForUser(this.conn.network.user_id)) return false;
    if (this.dccBlockedByProxy()) {
      this.dccChatNotice(nick, `Can't ${verb} — DCC does not go through this network's proxy.`);
      return false;
    }
    return true;
  }

  /**
   * Offer a DCC chat to `nick`.
   *
   * Active by default: we listen and advertise a port. Passive (we ask the peer
   * to listen) is opt-in via `/dcc chat -passive`, NOT an automatic fallback —
   * WeeChat leaves the untokenized tail in its port field, so it reads our
   * passive offer's port as 0 and quietly dials nowhere (irc-ctcp.c:1332-1345,
   * :1381), and HexDroid does the same. Silently degrading into that is worse
   * than refusing, so an unconfigured server says so instead.
   */
  offerDccChat(nick: string, opts: { passive?: boolean; secure?: boolean } = {}): void {
    // ⚠⚠ A peer, never a channel. The offer goes out as a CTCP to `nick`, so a
    // channel name here broadcasts it to everyone in the channel — and an
    // active offer also opens a listening port any of them can race for. All
    // four sigils, via isChannelTarget: a `#`-only test is this codebase's most
    // repeated bug. Guarded here rather than at the route alone because this is
    // where every caller converges.
    if (isChannelTarget(nick)) return;
    if (!this.dccChatAllowed(nick, 'offer a DCC chat')) return;
    const key = nick.toLowerCase();
    // ⚠ Across every owner, not just this connection: after a Disconnect and
    // reconnect the live chat belongs to the OLD connection, and checking only
    // our own map would open a second socket to the same peer.
    if (
      this.dccChats.has(key) ||
      dccChatHostFor(dccChatKey(this.conn.network.user_id, this.conn.network.id), nick)
    ) {
      this.dccChatNotice(nick, `Already in a DCC chat with ${nick}.`);
      return;
    }
    // `/dcc chat <nick>` doubles as "accept the offer they already made", which
    // is how irssi spells it too — making a fresh offer at someone who is
    // already waiting for us would just deadlock the two halves. Their offer
    // is taken as they made it — except that `-secure` against a PLAIN offer
    // is refused (#1157): the user asked for TLS by name, and quietly opening
    // the chat in the clear is the one thing that must not happen. The offer
    // stays pending for a plain `/dcc chat <nick>` or a `/dcc close chat`.
    const pending = this.pendingInboundChats.get(key);
    if (pending && opts.secure === true && !pending.offer.secure) {
      this.dccChatNotice(
        nick,
        `${nick}'s pending offer is a plain DCC chat, not a secure one — ` +
          `/dcc chat ${nick} accepts it as offered, /dcc close chat ${nick} declines it.`,
      );
      return;
    }
    const inbound = this.clearPendingInboundChat(key);
    if (inbound) {
      this.acceptInboundDccChat(inbound.nick, inbound.offer);
      return;
    }
    if (!this.dccCanSendOffer(nick)) return;
    // Over TLS when asked (#1157): KVIrc's SCHAT, which KVIrc and ZNC's schat
    // module take.
    const secure = opts.secure === true;
    if (opts.passive) {
      this.offerPassiveDccChat(nick, secure);
      return;
    }
    if (!dccActiveListenAvailable()) {
      this.dccChatNotice(
        nick,
        "Can't offer a DCC chat: this server has no public address and listening port range " +
          'configured (LURKER_DCC_EXTERNAL_HOST, LURKER_DCC_LISTEN_PORT_MIN/_MAX). ' +
          `Accepting a chat ${nick} offers you still works. ` +
          '`/dcc chat -passive` asks them to listen instead, but only irssi, HexChat and ' +
          'repartee handle that correctly.',
      );
      return;
    }
    const externalHost = dccExternalHost();
    if (!externalHost || encodeDccAddress(externalHost) === null) {
      this.dccChatNotice(
        nick,
        `DCC chat: LURKER_DCC_EXTERNAL_HOST is not a usable address (${externalHost ?? 'unset'}).`,
      );
      return;
    }
    this.openDccChatListener(nick, secure)
      .then((handle) => {
        if (!handle) return;
        const body = buildDccChat(externalHost, handle.port, secure);
        if (body === null) {
          handle.close();
          this.dccChatNotice(nick, 'DCC chat: external host is misconfigured.');
          return;
        }
        this.dccChatListeners.set(handle, nick);
        this.conn.writeCtcp(nick, 'DCC', body, this.dccChatOfferHooks(handle, nick));
        this.dccChatNotice(
          nick,
          `Offered a ${secure ? 'secure ' : ''}DCC chat to ${nick} — waiting for them to connect…`,
        );
        handle.accepted
          .then((socket) => {
            this.dccChatListeners.delete(handle);
            this.startDccChat(nick, socket, secure);
          })
          .catch((err) => {
            // ⚠ Gone already means someone removed it on purpose — /dcc close chat
            // cancelling the offer, or teardown. Reporting that as "failed: DCC
            // listener closed" right after "Cancelled the pending DCC chat offer"
            // told the user their own cancel had broken something.
            if (!this.dccChatListeners.delete(handle)) return;
            this.dccChatNotice(
              nick,
              `DCC chat offer to ${nick} failed: ${err instanceof Error ? err.message : err}`,
            );
          });
      })
      .catch((err) => {
        this.dccChatNotice(
          nick,
          `Couldn't open a DCC listening port: ${err instanceof Error ? err.message : err}`,
        );
      });
  }

  // Passive/reverse offer: port 0 + a token, and the peer listens. The address we
  // advertise is a placeholder the peer is meant to ignore — irssi and repartee
  // both send 1.1.1.1 (16843009) here, so we match rather than HexChat's `199`,
  // which some receivers reject as unroutable.
  private offerPassiveDccChat(nick: string, secure: boolean): void {
    const token = this.mintDccToken();
    if (token < 0) {
      this.dccChatNotice(nick, 'Too many passive DCC chat offers are already pending.');
      return;
    }
    // Always the placeholder. The peer replies with the address to dial and
    // ignores this one — irssi hardcodes 16843009 here — so advertising the
    // real host only added a way to fail: a hostname in LURKER_DCC_EXTERNAL_HOST
    // can't be encoded, and made `-passive`, the mode meant for servers WITHOUT
    // a usable external address, refuse with "misconfigured".
    const body = buildDccChatPassive(PASSIVE_DCC_FAKE_HOST, token, secure);
    if (body === null) {
      this.dccChatNotice(nick, 'DCC chat: external host is misconfigured.');
      return;
    }
    const expire = () => {
      if (this.pendingPassiveChats.delete(token)) {
        this.dccChatNotice(nick, `Passive DCC chat offer to ${nick} timed out.`);
      }
    };
    // No clock until the offer has gone (#1149).
    const pending: { nick: string; secure: boolean; timer: ReturnType<typeof setTimeout> | null } =
      { nick, secure, timer: null };
    this.pendingPassiveChats.set(token, pending);
    this.conn.writeCtcp(nick, 'DCC', body, {
      live: () => this.pendingPassiveChats.get(token) === pending,
      // The peer's two minutes run from when the offer has gone.
      onSent: () => {
        if (this.pendingPassiveChats.get(token) !== pending) return;
        pending.timer = setTimeout(expire, PASSIVE_DCC_TIMEOUT_MS);
        pending.timer.unref?.();
      },
      onDropped: () => {
        if (this.pendingPassiveChats.get(token) !== pending) return;
        this.pendingPassiveChats.delete(token);
        this.dccChatNotice(nick, `DCC chat offer to ${nick} not sent: the connection dropped.`);
      },
    });
    this.dccChatNotice(
      nick,
      `Offered a passive${secure ? ', secure' : ''} DCC chat to ${nick} — waiting for them to connect back… ` +
        '(passive chat only works if their client supports it: irssi, HexChat and repartee do; ' +
        'WeeChat and HexDroid do not.)',
    );
  }

  /**
   * An inbound `DCC CHAT` offer. Three shapes reach here:
   *   - a reply to OUR passive offer (real port carrying a token we minted) → dial;
   *   - a peer's own passive offer (port 0 + their token) → we listen and reply;
   *   - a plain active offer (real port) → dial.
   *
   * Port 0 with no token never reaches this method: parseDcc refuses it, because
   * it is the one shape that turns into a dial to port 0.
   */
  /** Whether `offer` is `nick` answering a passive chat offer we sent: an
   *  active reply carrying a token we minted for that same peer. */
  private answersOurPassiveChat(nick: string, offer: DccChatOffer): boolean {
    if (offer.passive || offer.token === null) return false;
    const pending = this.pendingPassiveChats.get(offer.token);
    return !!pending && pending.nick.toLowerCase() === nick.toLowerCase();
  }

  private handleInboundDccChat(
    nick: string,
    offer: DccChatOffer,
    event: Record<string, unknown>,
  ): void {
    const ours = this.answersOurPassiveChat(nick, offer);
    if (!this.dccChatAllowed(nick, 'accept a DCC chat', ours)) return;
    // Our own passive offer being answered? That we DO proceed with — we
    // initiated it, and the token proves this is the reply to ours.
    if (ours && offer.token !== null) {
      const pending = this.pendingPassiveChats.get(offer.token);
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer);
        this.pendingPassiveChats.delete(offer.token);
        // ⚠ The answer must be the kind of chat we offered (#1157): KVIrc
        // answers an SCHAT with SCHAT (DccChatWindow.cpp:229). A plain CHAT back
        // means their client doesn't do TLS, and a chat the user asked for
        // securely is not opened in the clear; the reverse would be a TLS
        // handshake against a listener that never starts one.
        if (offer.secure !== pending.secure) {
          this.dccChatNotice(
            nick,
            `${nick} answered the ${pending.secure ? 'secure ' : ''}DCC chat offer with ` +
              `${offer.secure ? 'a secure (SCHAT)' : 'a plain (CHAT)'} reply — not connecting.`,
          );
          return;
        }
        this.dialDccChat(nick, offer.host, offer.port, offer.secure);
        return;
      }
    }
    // ⚠⚠ Our OWN offer echoed back to us, which a network with echo-message will
    // do. A token we minted can only appear in a line we sent, so a PASSIVE
    // offer carrying one is ours — note the asymmetry with the branch above,
    // which matches a non-passive REPLY to our offer. Without this the echo
    // fell through as "unsolicited" and prompted the user to accept a chat
    // with themselves, which is how it turned up in QA.
    //
    // Checked on the token rather than the sender because it holds regardless
    // of nick tracking. In the QA case that found this, the generic self-echo
    // guard in handleInboundCtcpRequest missed because currentNick had been
    // lost in a netsplit collision — that root cause is fixed (#972), but the
    // token is proof of authorship that no nick bookkeeping can get wrong, so
    // it stays the decisive check for our own passive offer.
    if (offer.passive && offer.token !== null && this.pendingPassiveChats.has(offer.token)) {
      return;
    }
    // Belt and braces for the active shape, which carries no token of ours.
    //
    // ⚠⚠ isSelfNick — currentNick ONLY, never the configured nick as well.
    // currentNick follows the server, including through a netsplit collision
    // that SAVEs us to our UID (#972), so it names who we are right now. The
    // configured nick names who we ASKED to be, and when that was taken and we
    // registered as `alice_`, the configured `alice` belongs to someone else —
    // treating it as us would silently drop that person's genuine chat offer
    // as if it were our own echo. The token check above covers our own passive
    // offer however we are named.
    if (this.conn.isSelfNick(nick)) return;
    if (this.dccChats.has(nick.toLowerCase())) {
      this.dccChatNotice(nick, `${nick} offered a DCC chat, but one is already open.`);
      return;
    }
    // Anything else is an unsolicited offer: record it and ask. `/dcc chat
    // <nick>` accepts, exactly as it does in irssi.
    const key = nick.toLowerCase();
    const prior = this.pendingInboundChats.get(key);
    if (prior?.timer) clearTimeout(prior.timer);
    const timer = setTimeout(() => {
      if (this.clearPendingInboundChat(key)) {
        // Ephemeral, and to the server buffer: the prompt never created a
        // `=nick` buffer, so its expiry must not create one either.
        this.conn.surfaceCtcp(this.conn.serverTarget(), `The DCC chat offer from ${nick} expired.`);
      }
    }, INBOUND_DCC_CHAT_OFFER_TTL_MS);
    timer.unref?.();
    this.pendingInboundChats.set(key, { nick, offer, timer });
    // ⚠ routeCtcpStatus, NOT dccChatNotice: the prompt is a CTCP surface like
    // any other, so it honours ctcp.msgbuffer — and, more to the point, a
    // persisted notice would MINT a `=stranger` buffer into the sidebar on
    // nothing but an unsolicited PRIVMSG. The `=nick` buffer appears when the
    // user accepts, which is also when irssi opens its window.
    this.conn.routeCtcpStatus(
      event,
      `${nick} wants to start a ${offer.secure ? 'secure ' : ''}DCC chat — /dcc chat ${nick} to accept` +
        (offer.passive ? ' (they are firewalled, so this server would listen)' : ''),
    );
    // …and an actionable toast, the same shape a channel invite uses: ephemeral,
    // routed through the server pseudo-buffer, read by the client from `from`
    // rather than `target`. An offer is a decision someone has to make, so the
    // client makes this one sticky — which is only safe because the offer's own
    // lifecycle is broadcast too (see clearPendingInboundChat).
    this.conn.publishEphemeral({
      type: 'dcc-chat-offer',
      target: this.conn.serverTarget(),
      from: nick,
      passive: offer.passive,
      secure: offer.secure,
    });
  }

  // Drop a pending inbound offer and tell the client, whatever the reason —
  // accepted, declined, expired or torn down. ⚠ Without this the sticky toast
  // outlives the offer, and its Accept button silently stops meaning "accept"
  // and starts meaning "make a fresh offer at them", which is a different act.
  private clearPendingInboundChat(key: string): { nick: string; offer: DccChatOffer } | null {
    const pending = this.pendingInboundChats.get(key);
    if (!pending) return null;
    if (pending.timer) clearTimeout(pending.timer);
    this.pendingInboundChats.delete(key);
    this.conn.publishEphemeral({
      type: 'dcc-chat-offer-closed',
      target: this.conn.serverTarget(),
      from: pending.nick,
    });
    return { nick: pending.nick, offer: pending.offer };
  }

  // Accept an offer already recorded by handleInboundDccChat. Active: dial them.
  // Passive: they are firewalled, so we listen and reverse-reply with our port
  // and their token.
  private acceptInboundDccChat(nick: string, offer: DccChatOffer): void {
    if (offer.passive) {
      if (!this.dccCanSendOffer(nick)) return;
      // The peer is firewalled and wants US to listen.
      if (!dccActiveListenAvailable() || offer.token === null) {
        this.dccChatNotice(
          nick,
          `${nick} offered a passive DCC chat, but this server has no listening port range ` +
            'configured so it cannot accept one.',
        );
        return;
      }
      const externalHost = dccExternalHost();
      if (!externalHost) return;
      const token = offer.token;
      // ⚠ No expectPeerHost pin: a passive offer's advertised address is a
      // placeholder (1.1.1.1 / 0.0.0.199) and the peer dials from its real,
      // often NAT'd, source — pinning would reject exactly the peers this path
      // exists for. This is JawshTheDark's fix from #528 (73c76fc4).
      this.openDccChatListener(nick, offer.secure)
        .then((handle) => {
          if (!handle) return;
          const body = buildDccChatReverse(externalHost, handle.port, token, offer.secure);
          if (body === null) {
            handle.close();
            // The active path reports this same condition; staying silent here
            // meant a port was bound, released, and nothing was ever said.
            this.dccChatNotice(nick, 'DCC chat: external host is misconfigured.');
            return;
          }
          this.dccChatListeners.set(handle, nick);
          this.conn.writeCtcp(nick, 'DCC', body, this.dccChatOfferHooks(handle, nick));
          this.dccChatNotice(nick, `${nick} wants to DCC chat — waiting for them to connect…`);
          handle.accepted
            .then((socket) => {
              this.dccChatListeners.delete(handle);
              this.startDccChat(nick, socket, offer.secure);
            })
            .catch((err) => {
              // ⚠ Gone already means someone removed it on purpose — /dcc close chat
              // cancelling the offer, or teardown. Reporting that as "failed: DCC
              // listener closed" right after "Cancelled the pending DCC chat offer"
              // told the user their own cancel had broken something.
              if (!this.dccChatListeners.delete(handle)) return;
              this.dccChatNotice(
                nick,
                `DCC chat with ${nick} failed: ${err instanceof Error ? err.message : err}`,
              );
            });
        })
        .catch((err) => {
          this.dccChatNotice(
            nick,
            `Couldn't open a DCC listening port for ${nick}: ${
              err instanceof Error ? err.message : err
            }`,
          );
        });
      return;
    }
    this.dialDccChat(nick, offer.host, offer.port, offer.secure);
  }

  private dialDccChat(nick: string, host: string, port: number, secure: boolean): void {
    if (port === 0) return; // parseDcc refuses this; belt and braces
    if (!dccAllowPrivateHosts() && isBlockedDccHost(host)) {
      this.dccChatNotice(
        nick,
        `Refusing a DCC chat with ${nick} — ${host} is a private or reserved address.`,
      );
      return;
    }
    this.dccChatNotice(
      nick,
      `Connecting to ${nick} at ${host}:${port} for ${secure ? 'secure ' : ''}DCC chat…`,
    );
    // Over TLS for an SCHAT (#1157), ready only once the handshake is done.
    const { socket: sock, ready } = dialDccPeer(host, port, secure);
    // Bound the connect so an unreachable peer fails promptly and legibly
    // instead of hanging until the OS SYN timeout (~1–2 minutes). It covers the
    // TLS handshake too.
    sock.setTimeout(DCC_CHAT_CONNECT_TIMEOUT_MS);
    // A TLSSocket emits 'connect' when the TCP leg is up, before the handshake.
    // Past it, a failure is the handshake's, and the reachability advice below
    // would send the user chasing a port-forwarding problem they don't have.
    let connected = false;
    sock.once('connect', () => {
      connected = true;
    });
    const onDialTimeout = (): void => {
      sock.destroy(new Error(connected ? 'timed out' : 'connection timed out'));
    };
    sock.once('timeout', onDialTimeout);
    sock.once(ready, () => {
      sock.setTimeout(0);
      // ⚠ These belong to the DIAL. Past connect the socket is DccChat's and it
      // does its own error handling, so leaving ours attached means a peer
      // dropping mid-session prints the real error AND a "couldn't connect,
      // check your port forwarding" paragraph that is nonsense by then.
      sock.off('timeout', onDialTimeout);
      sock.off('error', onDialError);
      this.startDccChat(nick, sock, secure);
    });
    const onDialError = (err: Error): void => {
      if (connected) {
        this.dccChatNotice(
          nick,
          `Connected to ${nick} at ${host}:${port}, but the TLS handshake failed — ${err.message}.`,
        );
        return;
      }
      // DCC is peer-to-peer and Lurker runs on the SERVER, so the peer's
      // advertised address:port has to be reachable FROM the server. A refusal
      // here is usually a topology problem, not a Lurker one — say so, because
      // the alternative is a user retrying forever.
      this.dccChatNotice(
        nick,
        `Couldn't connect to ${nick} at ${host}:${port} — ${err.message}. ` +
          'DCC connects from the Lurker server, so that address and port must be reachable ' +
          'from it; a peer behind home NAT needs the port forwarded, or must offer a passive ' +
          'chat instead.',
      );
    };
    sock.once('error', onDialError);
  }

  private startDccChat(nick: string, socket: net.Socket, secure: boolean): void {
    const key = nick.toLowerCase();
    // ⚠ Glare: we can offer a chat AND accept theirs, so both halves complete
    // and a second socket arrives for a peer we're already chatting with. Keep
    // the established session and drop the newcomer — overwriting the map would
    // orphan the live socket (still publishing into the buffer, never closed)
    // and its eventual onClose would then delete the REPLACEMENT's entry,
    // leaving a live chat that every send reports as dead.
    if (this.dccChats.has(key)) {
      socket.destroy();
      return;
    }
    const chat = new DccChat({
      socket,
      onLine: (line) => {
        const parsed = parseDccChatLine(line);
        this.publishDccChatLine(nick, parsed.text, false, parsed.action);
      },
      onClose: () => {
        if (this.forgetDccChat(key, chat)) {
          this.dccChatNotice(nick, `DCC chat with ${nick} closed.`);
        }
      },
      onError: (err) => {
        if (this.forgetDccChat(key, chat)) {
          this.dccChatNotice(nick, `DCC chat with ${nick} ended: ${err.message}`);
        }
      },
    });
    this.dccChats.set(key, { nick, chat, secure });
    this.dccChatDeadWarned.delete(key);
    // Reachable even after ircManager drops this connection from its map on a
    // user-initiated disconnect — the socket outlives the IRC link, as irssi's
    // does (dcc.c:300-312).
    registerDccChatHost(dccChatKey(this.conn.network.user_id, this.conn.network.id), this);
    chat.start();
    // Name the suite for a secure chat, as KVIrc does: the one line that says
    // what the TLS actually is, since nothing verified the other side.
    this.dccChatNotice(
      nick,
      secure
        ? `Secure DCC chat with ${nick} connected${describeDccTls(socket)}.`
        : `DCC chat with ${nick} connected.`,
    );
    this.publishDccChatState(nick, true, secure);
  }

  // Drop `key` only if it still maps to `chat` — an identity check, not a bare
  // delete, so a late callback from a superseded session can't evict the live
  // one (see the glare note in startDccChat).
  private forgetDccChat(key: string, chat: DccChat): boolean {
    const entry = this.dccChats.get(key);
    if (entry?.chat !== chat) return false;
    this.dccChats.delete(key);
    this.releaseDccChatHost();
    this.publishDccChatState(entry.nick, false, entry.secure);
    return true;
  }

  // Stop holding this connection open for DCC once its last chat is gone.
  private releaseDccChatHost(): void {
    if (this.dccChats.size > 0) return;
    unregisterDccChatHost(dccChatKey(this.conn.network.user_id, this.conn.network.id), this);
  }

  /**
   * Send a line in a live DCC chat and echo it into the `=nick` buffer. Returns
   * false when there is no session, which is how the caller distinguishes "typed
   * into a dead chat" from a successful send.
   *
   * An action goes out as bare `\x01ACTION text\x01` — the only form WeeChat,
   * HexChat, HexDroid and repartee parse. irssi's own default is to prefix
   * `CTCP_MESSAGE `, which nothing else understands, but it switches to this
   * form the moment it sees a bare \x01 from us (dcc-chat.c:685-687).
   */
  dccChatSend(nick: string, text: string, opts: { action?: boolean } = {}): boolean {
    // A bare `=` target yields no peer. It must still be refused — it's a
    // pseudo-target, never a wire target — just not announced as a dead chat.
    if (!nick) return false;
    const key = nick.toLowerCase();
    const entry = this.dccChats.get(key);
    if (!entry) {
      // ⚠ A chat dies with the process but its buffer and history persist, so
      // this is the ordinary state of every `=nick` buffer after a restart.
      // Saying nothing leaves the user typing into a buffer that silently eats
      // their lines; the composer's own not-sent toast doesn't explain why.
      if (!this.dccChatDeadWarned.has(key)) {
        this.dccChatDeadWarned.add(key);
        this.dccChatNotice(
          nick,
          `No live DCC chat with ${nick} — a chat ends when this server restarts, and cannot ` +
            `be resumed. \`/dcc chat ${nick}\` starts a new one.`,
        );
      }
      return false;
    }
    // A multi-line draft — a Quote above its answer (#1119), a paste — is that
    // many chat lines, as it is on IRC: DCC CHAT is line-based, and send()
    // would otherwise fold the answer into the quote. A /me stays one line;
    // actions never split anywhere. Echo what the peer got, not what was
    // typed: send() strips any line break left and caps an over-long line
    // (#1051).
    // A line that didn't go — the chat closed under us — fails the send, as a
    // single line's always has: the composer keeps the draft and says so. What
    // did go is already echoed, so the user can see where it stopped.
    const lines = opts.action ? [text] : text.split(/\r\n|\n|\r/).filter(Boolean);
    if (!lines.length) lines.push(text);
    for (const line of lines) {
      const sent = entry.chat.send(line, { action: opts.action });
      if (sent === null) return false;
      this.publishDccChatLine(nick, sent, true, !!opts.action);
    }
    return true;
  }

  /** Close a live DCC chat (`/dcc close chat <nick>`, irssi's syntax). */
  closeDccChat(nick: string): boolean {
    const key = nick.toLowerCase();
    const entry = this.dccChats.get(key);
    // Also cancels a still-unaccepted inbound offer, which is the other thing
    // "close this chat" can reasonably mean.
    const pending = this.clearPendingInboundChat(key);
    if (pending) {
      this.conn.surfaceCtcp(
        this.conn.serverTarget(),
        `Declined the DCC chat offer from ${pending.nick}.`,
      );
      if (!entry) return true;
    }
    // An offer WE made is cancellable too. Without this a mistyped
    // `/dcc chat bbo` holds one of the configured listening ports for the whole
    // 120s timeout, and the range IS the documented concurrency cap.
    // A bind still in flight counts: without this, cancelling in that window
    // answered "no live DCC chat" and the offer went out anyway.
    let cancelledOutgoing = this.dccListenerRequests.delete(key);
    for (const [token, pending] of this.pendingPassiveChats) {
      if (pending.nick.toLowerCase() !== key) continue;
      if (pending.timer) clearTimeout(pending.timer);
      this.pendingPassiveChats.delete(token);
      cancelledOutgoing = true;
    }
    for (const [handle, forNick] of this.dccChatListeners) {
      if (forNick.toLowerCase() !== key) continue;
      this.dccChatListeners.delete(handle);
      handle.close();
      cancelledOutgoing = true;
    }
    if (cancelledOutgoing) {
      this.dccChatNotice(nick, `Cancelled the pending DCC chat offer to ${nick}.`);
      if (!entry) return true;
    }
    if (!entry) return false;
    this.dccChats.delete(key);
    this.releaseDccChatHost();
    entry.chat.close();
    this.dccChatNotice(entry.nick, `DCC chat with ${entry.nick} closed.`);
    this.publishDccChatState(entry.nick, false, entry.secure);
    return true;
  }

  // A deliberate disconnect (stopNetwork, account suspend, shutdown — never the
  // auto-reconnect ladder, which reuses this object and keeps its place in the
  // map) ends the HANDSHAKES in flight on this connection, but not established
  // chats.
  //
  // ⚠⚠ Why the line falls there. An established chat is a socket that needs no
  // IRC, so it survives, as irssi's does. A pending offer is different: it is
  // only reachable through this connection, and stopNetwork is about to drop
  // it from the map, so after the user reconnects the NEW connection knows
  // nothing about it. Left alone, the offer toast stayed up and its Accept went
  // to the new connection, which found no offer and sent the peer a FRESH one
  // — a different act than the button names. Our own passive offers go too:
  // their reply can only arrive over IRC, and it would land on the new
  // connection, which never minted the token. Ending them here retires the
  // toast immediately and says why; the peer can offer again.
  endDccChatHandshakes(): void {
    const dropped = this.pendingDccChatOffers();
    for (const key of this.pendingInboundChats.keys()) this.clearPendingInboundChat(key);
    for (const pending of this.pendingPassiveChats.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this.pendingPassiveChats.clear();
    this.dccListenerRequests.clear(); // an offer still binding is a handshake too
    for (const nick of dropped) {
      this.conn.surfaceCtcp(
        this.conn.serverTarget(),
        `Dropped the DCC chat offer from ${nick} — ${this.conn.network.name} was disconnected.`,
      );
    }
  }

  /** End every session this connection owns. ircManager's dispose paths call
   *  this through the session registry, because after a user Disconnect the
   *  connection holding a chat is no longer in the map they walk. */
  closeAllDccChats(reason: string): void {
    this.teardownDccChats(reason);
  }

  /** Peers with an offer to us still awaiting an answer. Rides the snapshot so
   *  a client can retire an offer toast whose offer has gone. */
  pendingDccChatOffers(): string[] {
    return Array.from(this.pendingInboundChats.values(), (p) => p.nick);
  }

  // Tear down every chat session, listener and pending passive offer. Called
  // from dispose() — and ⚠ called BEFORE `disposed` is set, because publish()
  // and publishEphemeral() both return silently once it is, which would swallow
  // the very notice that tells the user their chats went away.
  teardownDccChats(reason: string): void {
    for (const [key, entry] of this.dccChats) {
      this.dccChats.delete(key);
      entry.chat.close();
      this.dccChatNotice(entry.nick, `DCC chat ended — ${reason}.`);
      this.publishDccChatState(entry.nick, false, entry.secure);
    }
    // Deleting the current key mid-iteration is well-defined for a Map, and
    // clearPendingInboundChat is what tells the client to retire its toast —
    // so this must go through it rather than a bare clear().
    for (const key of this.pendingInboundChats.keys()) this.clearPendingInboundChat(key);
    unregisterDccChatHost(dccChatKey(this.conn.network.user_id, this.conn.network.id), this);
    this.dccListenerRequests.clear(); // binds in flight resolve, see this, and release
    for (const handle of this.dccChatListeners.keys()) handle.close();
    this.dccChatListeners.clear();
    for (const pending of this.pendingPassiveChats.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this.pendingPassiveChats.clear();
  }

  // Whether any pack we asked a bot for has yet to be offered.
  awaitsXdcc(): boolean {
    return this.xdccWaiting.size > 0;
  }

  // Ends the passive listens as an interruption: a queued pack among them
  // goes back to the front of its queue (#1085).
  interruptPassiveDccListens(): void {
    this.xdccInterrupted = true;
    this.endPassiveDccListens();
    this.xdccInterrupted = false;
  }

  cancelDccReceivers(): void {
    for (const receiver of this.dccReceivers.values()) receiver.cancel();
    this.dccReceivers.clear();
  }

  stallPendingDccResumes(): void {
    for (const pending of this.dccPendingResume.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      // The row is mid-resume ('receiving') with no receiver to fail it — mark it
      // stalled so it isn't orphaned and can be resumed on reconnect.
      updateDccTransferState(pending.transferId, 'stalled', 'interrupted while awaiting resume');
    }
    this.dccPendingResume.clear();
  }
}
