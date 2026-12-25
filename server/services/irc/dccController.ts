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

  // Active downloads (#270), keyed by dcc_transfers.id.
  private readonly dccReceivers = new Map<number, DccReceiver>();

  // Sends in flight and unanswered offers (#1086), keyed by dcc_transfers.id.
  private readonly dccSenders = new Map<number, DccSender>();

  // Passive offers being answered (#1145), keyed by dcc_transfers.id. `handle`
  // is null while the port binds.
  private readonly dccPassiveListens = new Map<
    number,
    { handle: DccListenHandle | null; startOffset: number }
  >();

  private readonly dccSendOffers = new Map<number, DccSendOffer>();

  // XDCC requests out to a bot, awaiting its answer or then its offer (#1085),
  // by transfer id.
  private readonly xdccWaiting = new Map<
    number,
    { bot: string; timer: ReturnType<typeof setTimeout>; acked: boolean }
  >();

  // Set while interruptXdcc ends the queue's connection.
  private xdccInterrupted = false;

  // Queue rows already settled, so a terminal row published twice cannot queue
  // its retry twice.
  private readonly xdccSettled = new Set<number>();

  // Queue rows refused for a reason a retry would meet again.
  private readonly xdccNoRetry = new Set<number>();

  // Passive offers that ended unanswered, by folded peer and token. WeeChat,
  // HexChat, KVIrc, HexDroid and halloy never expire a received offer, so a late
  // reply would otherwise read as the peer offering the same file.
  private readonly endedPassiveSends = new Map<string, { name: string; at: number }>();

  // Live DCC CHAT sessions, keyed by the peer's lowercased nick. The socket
  // survives an IRC reconnect (as irssi's does) but not the process.
  private readonly dccChats = new Map<string, { nick: string; chat: DccChat; secure: boolean }>();

  // Peers already told their chat is gone since their last live session.
  private readonly dccChatDeadWarned = new Set<string>();

  private readonly dccFloodWarnedAt = new Map<string, number>();

  // Unanswered chat-offer listeners -> the peer each was opened for.
  private readonly dccChatListeners = new Map<DccListenHandle, string>();

  // Listener requests still binding a port, keyed by lowercased peer. The value
  // is a per-request token, so a cancelled request cannot be mistaken for its
  // replacement.
  private readonly dccListenerRequests = new Map<string, object>();

  // Inbound chat offers awaiting acceptance, keyed by lowercased nick. Never
  // auto-accepted: dialling would connect to an address a stranger chose and
  // reveal the server's IP. WeeChat and irssi refuse by default too.
  private readonly pendingInboundChats = new Map<
    string,
    { nick: string; offer: DccChatOffer; timer: ReturnType<typeof setTimeout> }
  >();

  // Passive chat offers awaiting the peer's reverse reply, keyed by token.
  private readonly pendingPassiveChats = new Map<
    number,
    { nick: string; secure: boolean; timer: ReturnType<typeof setTimeout> | null }
  >();

  // Resumes awaiting the sender's DCC ACCEPT, keyed by nick|filename.
  private readonly dccPendingResume = new Map<string, PendingResume>();

  /** DCC is refused on a proxied network (#303): a receive dials the peer
   *  directly and an offer advertises a reachable address, so either would
   *  expose the user's real address past the proxy. */
  dccBlockedByProxy(): boolean {
    return !!this.conn.proxyConfig();
  }

  // One warning per backoff window per peer, so the warning cannot itself flood
  // the buffer.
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

  // An `XDCC SEND #n` sent to a bot in a DM records a `requested` row, so the
  // bot's later DCC SEND offer is matched and auto-accepted (#270). The row joins
  // that bot's queue (#1085) as the request out; a pack already queued is that row.
  maybeArmDcc(target: string, text: string): void {
    if (this.conn.disposed || !isDmTargetName(target)) return;
    // Anchored at the start so an `xdcc send #n` mid-sentence does not arm an
    // auto-accept.
    const m = /^\s*xdcc\s+(?:send|get)\s+#?(\d+)/i.exec(text);
    if (!m) return;
    if (!dccReceiveEnabledForUser(this.conn.network.user_id) || this.dccBlockedByProxy()) return;
    // `#` is the XDCC pack-number sigil, not a channel test (#724).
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

  // XDCC queue (#1085): one per bot. A bot is asked for its next pack only once
  // nothing of its is out. A failed pack is retried once, at the back; one
  // interrupted locally returns to the front, its try unspent.

  /** Returns the ids queued; none when every pack was already waiting or out. */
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

  /** `packs` null empties the queue. A pack already out is cancelled, which
   *  tells the bot. Returns how many went. */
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

  /** Requeues at the front with its own try. A stalled row (interrupted
   *  mid-resume) is failed first. */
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

  // Also clocks every request out: one may predate this connection object, as
  // a restart under the engine keeps the IRC socket, and the bot, mid-request.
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

  armXdccTimers(): void {
    for (const row of listXdccQueue(this.conn.network.user_id, this.conn.network.id)) {
      if (row.state === 'requested' && !this.xdccWaiting.has(row.id)) this.armXdccTimer(row);
    }
  }

  // Not through say(), which would arm the request a second time. `onSent`
  // starts the request's clock (#1149): behind a backlog the bot has not been
  // asked yet.
  private sendXdccRequest(bot: string, text: string, onSent?: () => void): void {
    this.conn.trackDmPeer(bot);
    // No `target`, so /flushq leaves these: a request taken back would leave its
    // transfer marked requested with no clock running, holding the bot's queue.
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

  // XDCC_NO_REPLY_MS for the bot to answer at all, then XDCC_ACKED_TTL_MS from
  // its answer for the offer. Either expiring fails the request.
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
      // The engine link is down while the IRC socket lives: not the bot's
      // silence, so the clock restarts.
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

  // A private message from a bot with a request out is its answer: a refusal
  // fails the request; anything else holds the auto-accept while the bot's own
  // queue runs.
  noteXdccBotSpoke(nick: string, text: string): void {
    const waiting: number[] = [];
    const answered: number[] = [];
    for (const [id, w] of this.xdccWaiting) {
      if (!this.sameDccPeer(w.bot, nick)) continue;
      (w.acked ? answered : waiting).push(id);
    }
    if (waiting.length + answered.length === 0) return;
    if (isXdccRefusal(text)) {
      // A refusal can follow an acknowledgement, so answered requests count too.
      waiting.push(...answered);
      const sentAt = (id: number) => {
        const r = getDccTransfer(this.conn.network.user_id, id);
        return `${r?.requested_at ?? r?.created_at ?? ''}|${String(id).padStart(12, '0')}`;
      };
      waiting.sort((x, y) => sentAt(x).localeCompare(sentAt(y)));
      // A bot answers in the order asked, so the oldest waiting request is the
      // one refused. A refusal gets no automatic retry.
      waiting.splice(1);
      // Strips the bot's colour and bold control characters.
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
    // By the waiting rows, which sameDccPeer matched under the network's
    // casemapping: `{bot}` answering a request to `[Bot]` is the same bot.
    for (const id of ackXdccRequests(this.conn.network.user_id, waiting)) {
      const row = getDccTransfer(this.conn.network.user_id, id);
      if (row) this.armXdccTimer(row);
      this.publishDcc(id);
    }
  }

  // The bot dropped the request when the IRC socket closed, so it returns to
  // the front of the queue for the reconnect.
  requeueXdccOnDisconnect(): void {
    for (const id of this.xdccWaiting.keys()) this.stopWaitingForXdccBot(id);
    for (const id of requeueXdccRequests(this.conn.network.user_id, this.conn.network.id)) {
      this.publishDcc(id);
    }
  }

  // The connection is being ended locally (dispose, Reconnect, Disconnect):
  // whatever of the queue ends from here on returns to the front with its try
  // unspent (settleXdcc).
  interruptXdcc(): void {
    for (const id of this.xdccWaiting.keys()) this.stopWaitingForXdccBot(id);
    // A detach or takeover: the engine kept the IRC socket for another process,
    // which owns these rows.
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

  private settleXdcc(row: DccTransferRow): void {
    if (DCC_ACTIVE_STATES.has(row.state) || row.state === 'pending_approval') return;
    const retryable = !this.xdccNoRetry.delete(row.id);
    if (row.pack == null || row.direction !== 'recv' || row.network_id == null) return;
    if (this.xdccSettled.has(row.id)) return;
    this.xdccSettled.add(row.id);
    // Only a burst of publishes of one row needs remembering.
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

  // A stored DCC status line in the peer's DM (#1085). Never throws: it runs
  // from socket and file callbacks, and a receive can outlive its network; a
  // throw there would take the process down.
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

  // Rate-limited upstream by the shared CTCP per-peer limiter.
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
      // Our own passive offer echoed back by echo-message. Matched on the
      // target too: a token is 6 bits, so another peer's passive offer can
      // carry one of ours.
      if (offer.passive && this.isOurPassiveDccSendEcho(offer.token, String(event.target ?? ''))) {
        return;
      }
      const ours = offer.passive ? undefined : this.passiveDccSendFor(nick, offer.token);
      if (ours) {
        // A plain SEND answering an SSEND would send the file in the clear;
        // the reverse expects a TLS handshake the sender never starts (#1157).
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
    this.dccLine(
      nick,
      `DCC: ${formatDccOfferLine(nick, offer)}` +
        (unanswerable ? ', but this server has no listening port to take it on' : ''),
    );
    this.publishDcc(id);
  }

  // Active: dial the sender. Passive (#1145): the sender can't listen, so
  // listen here and answer with where to connect.
  private acceptDccOffer(transferId: number, nick: string, offer: DccSend): void {
    // The parser refuses these, but an older stored row can still carry one.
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
    // SSRF guard: the host is attacker-controlled and dialed directly. A
    // passive offer's address is a placeholder nobody dials.
    if (!offer.passive && !dccAllowPrivateHosts() && isBlockedDccHost(offer.host)) {
      this.refuseDccOffer(transferId, `blocked address ${offer.host}`);
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: refusing "${offer.filename}" — sender address ${offer.host} is private/reserved`,
      );
      return;
    }
    // The receiver bounds the write by the advertised size.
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
    // Resume only a tracked incomplete transfer of this file, never a
    // same-named leftover, whose bytes would become an unrelated prefix. A
    // row a receiver or passive listen holds is being written and is left
    // alone (#1127).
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
    if (!hasFreeSpaceFor(path.dirname(destPath), offer.size - startOffset)) {
      this.refuseDccOffer(transferId, 'insufficient disk space');
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: refusing "${offer.filename}" (${formatBytes(offer.size)}) — not enough free disk space`,
      );
      return;
    }
    // Per-user limit (#1125). A resume's earlier row is excluded: its partial
    // is part of this file.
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
    // Rows whose file a resume took over.
    for (const id of released) this.publishDcc(id);
    if (startOffset > 0) {
      // The receiver starts on the sender's DCC ACCEPT (handleDccAccept).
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

  // The reason would hold for the same offer again, so a queued pack that
  // ends this way isn't retried (#1085).
  private refuseDccOffer(transferId: number, error: string): void {
    this.xdccNoRetry.add(transferId);
    updateDccTransferState(transferId, 'failed', error);
  }

  private dccResumeKey(nick: string, filename: string): string {
    // A bot may echo the filename in different case in its DCC ACCEPT.
    return `${nick.toLowerCase()}|${filename.toLowerCase()}`;
  }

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
      // Left stalled so the superseded row stays resumable.
      if (prior.timer) clearTimeout(prior.timer);
      updateDccTransferState(prior.transferId, 'stalled', 'superseded by a newer resume');
    }
    const notAccepted = () => {
      this.dccPendingResume.delete(key);
      markDccFailed(transferId, startOffset, 'resume not accepted by sender');
      this.dccLine(nick, `DCC: "${offer.filename}" — sender did not accept resume`);
      this.publishDcc(transferId);
    };
    // The timeout starts when the RESUME is sent, not while it waits in the
    // send queue (#1149).
    const pending: PendingResume = { transferId, nick, offer, destPath, startOffset, timer: null };
    this.dccPendingResume.set(key, pending);
    // Sent before answering a passive offer: HexDroid waits only 100 ms
    // after the answer for a resume.
    this.conn.writeCtcp(
      nick,
      'DCC',
      buildDccResume(offer.filename, offer.port, startOffset, offer.passive ? offer.token : null),
      {
        live: () => this.dccPendingResume.get(key) === pending,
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

  // A passive offer's resume is matched by token whatever the name, as in
  // HexChat and KVIrc; otherwise by nick and name.
  private pendingResumeFor(nick: string, accept: DccAccept) {
    if (accept.token !== null) {
      const byToken = [...this.dccPendingResume].filter(
        ([, p]) =>
          p.offer.passive && p.offer.token === accept.token && this.sameDccPeer(p.nick, nick),
      );
      // Two of one peer's offers can share a token (irssi's are 6 bits); the
      // name then decides.
      const hit =
        byToken.length === 1
          ? byToken[0]
          : byToken.find(([key]) => key === this.dccResumeKey(nick, accept.filename));
      if (hit) return { key: hit[0], pending: hit[1] };
    }
    const key = this.dccResumeKey(nick, accept.filename);
    const pending = this.dccPendingResume.get(key);
    // A passive resume matches only by token.
    return pending && !pending.offer.passive ? { key, pending } : undefined;
  }

  // Gates an inbound DCC request on the grant for its kind (#1080). A reply to
  // something this side started passes a grant revoked since: revoking stops
  // what starts next, not what is in flight.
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
        // One answering no offer of ours shows the generic line, as for the
        // default below, so any grant passes it.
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
        // Malformed or an unhandled subtype shows the generic line either way;
        // any grant routes it through the DCC path.
        return (
          dccChatEnabledForUser(userId) ||
          dccReceiveEnabledForUser(userId) ||
          dccSendEnabledForUser(userId)
        );
    }
  }

  // Judged as a DM from the sender: a rule that hides their DMs covers it,
  // and one scoped to a channel never does.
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

  private handleDccAccept(nick: string, accept: DccAccept): void {
    const found = this.pendingResumeFor(nick, accept);
    if (!found) return;
    const { key, pending } = found;
    // Checked before consuming the entry: a mismatched ACCEPT must not clear
    // the timer of a still-valid pending resume.
    if (accept.port !== pending.offer.port) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.dccPendingResume.delete(key);
    // The position is attacker-controlled; anything but the partial's size
    // would append at the wrong offset.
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

  // Answers a passive offer (#1145). The connecting peer is not checked: the
  // offer's address is a placeholder (irssi's 1.1.1.1, HexChat's 199) or the
  // sender's LAN address.
  private listenForPassiveDcc(
    transferId: number,
    nick: string,
    offer: DccSend,
    destPath: string,
    startOffset: number,
  ): void {
    // Registered before the port binds so a cancel or teardown meanwhile
    // finds it; whatever ends it removes it.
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
    // The wait for the sender starts when the answer is sent (#1149). An
    // SSEND is taken over TLS, with this side as server (#1157).
    openDccListener({ timeoutMs: null, secure: offer.secure }).then(
      (handle) => {
        if (!ours()) {
          handle.close();
          return;
        }
        // The IRC link drops a write silently during a reconnect.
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
            // No longer registered: closed by a cancel or teardown.
            if (!ours() || err instanceof DccListenerClosedError) return;
            if (err instanceof DccListenerTimeoutError) {
              fail(
                `${nick} never connected`,
                `DCC: ${nick} never connected to send "${offer.filename}"; their offer may have expired`,
              );
              return;
            }
            // The sender connected and the TLS handshake failed (#1157).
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
          // Progress goes to open views, not the log (#1085).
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
        // A resume only hashed what it appended, so read the whole file back for
        // the CRC32 (#1082). The bot's queue waits on 'verifying'.
        updateDccTransferState(transferId, 'verifying');
        this.publishDcc(transferId);
        crc32OfFile(destPath)
          .then(
            (whole) => crc32Hex(whole),
            () => null,
          )
          .then((actual) => {
            // Cancelled meanwhile, or the row cleared.
            if (getDccTransfer(this.conn.network.user_id, transferId)?.state !== 'verifying')
              return;
            this.finishDccReceive(transferId, nick, offer, received, expectedCrc, actual);
          });
      },
      onError: (err, received) => {
        this.dccReceivers.delete(transferId);
        // The connection was ended from this side under a queued pack (#1085):
        // an interruption, which requeues it, not the user's cancel.
        if (
          this.xdccInterrupted &&
          getDccTransfer(this.conn.network.user_id, transferId)?.pack != null
        ) {
          markDccFailed(transferId, received, 'interrupted by a reconnect');
          this.publishDcc(transferId);
          return;
        }
        // cancel() settles with this exact message.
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

  // `actual` is the whole file's CRC32, or null when a resumed file couldn't
  // be read back.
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

  private publishDcc(transferId: number): void {
    const transfer = getDccTransfer(this.conn.network.user_id, transferId);
    if (transfer) this.publishDccRow(transfer);
  }

  private publishDccRow(transfer: DccTransferRow): void {
    // Every end of a transfer passes through here, so a queued pack's end
    // advances its bot's queue here (#1085).
    this.settleXdcc(transfer);
    if (this.conn.disposed) return;
    this.conn.onUserFrame({ kind: 'dcc-transfer', transfer });
  }

  private publishDccFile(file: DccFile): void {
    if (this.conn.disposed) return;
    this.conn.onUserFrame({ kind: 'dcc-file', file });
  }

  // A stale offer (the bot stopped listening) surfaces as a connect failure.
  acceptPendingDcc(row: DccTransferRow): void {
    if (this.conn.disposed) return;
    // Gated here as well as at the offer: a pending row outlives the setting
    // that let it in, and accepting one after a proxy is configured would dial
    // the peer directly and leak the server's address.
    if (this.dccBlockedByProxy()) {
      updateDccTransferState(
        row.id,
        'failed',
        'this network goes through a proxy — a direct file transfer would reveal this server’s address',
      );
      this.publishDcc(row.id);
      return;
    }
    if (row.state !== 'pending_approval') return;
    // Without an address the row can't be dialed; fail it so it doesn't stay
    // pending.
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

  // Only the offer states, so a late reject can't overwrite a row that already
  // completed, failed or was cancelled.
  rejectDcc(transferId: number): void {
    const row = getDccTransfer(this.conn.network.user_id, transferId);
    if (!row || (row.state !== 'pending_approval' && row.state !== 'requested')) return;
    updateDccTransferState(transferId, 'rejected');
    this.publishDcc(transferId);
  }

  cancelDcc(transferId: number): void {
    // A queued pack (#1085). XDCC REMOVE takes back a request (iroffer drops
    // every request it queued for the nick); XDCC CANCEL ends a send (xdccJS, xget).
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
          // REMOVE drops every request of ours the bot holds, so any other out
          // to it ends too.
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
    // A resume wait may be armed (timer set, receiver starting on DCC ACCEPT).
    // Clear it, or the timer fails the row or a late ACCEPT starts the download.
    this.clearPendingResume(transferId);
    const row = getDccTransfer(this.conn.network.user_id, transferId);
    if (!row || !DCC_ACTIVE_STATES.has(row.state)) return; // don't clobber a terminal row
    // No receiver: the file on disk is the truth, not the last checkpoint (#1125).
    markDccCancelled(transferId, dccFileBytes(row.destination_path));
    this.publishDcc(transferId);
  }

  // The map is keyed by nick|filename, so find the entry by transferId.
  private clearPendingResume(transferId: number): void {
    for (const [key, pending] of this.dccPendingResume) {
      if (pending.transferId !== transferId) continue;
      if (pending.timer) clearTimeout(pending.timer);
      this.dccPendingResume.delete(key);
      return;
    }
  }

  /**
   * Returns the new transfer's id, or why it can't be offered. Later outcomes
   * land on the transfer row and as status lines.
   */
  offerDccSend(
    file: { id: number; path: string; name: string; size: number },
    nick: string,
    opts: { passive?: boolean; secure?: boolean } = {},
  ): { transferId: number } | { status: number; error: string } {
    // The IRC link drops a write silently during a reconnect (see dccCanSendOffer).
    if (this.conn.disposed || this.conn.state !== 'connected') {
      return { status: 409, error: 'network not connected' };
    }
    if (!isSinglePeerTarget(nick)) {
      return { status: 400, error: 'a DCC file goes to one person, not a channel or a list' };
    }
    if (this.dccBlockedByProxy()) {
      return { status: 409, error: "DCC does not go through this network's proxy" };
    }
    // Passive without asking when the server can't listen (#1154).
    const passive = opts.passive === true || !dccActiveListenAvailable();
    // KVIrc's SSEND (#1157); only KVIrc takes it.
    const secure = opts.secure === true;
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
    // The expiry starts once the offer has gone out (armDccSendExpiry).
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

  private listenForDccSend(offer: DccSendOffer): void {
    // The listener's timeout is armed on send and outlasts the offer's, so the
    // offer's own timer expires it. An SSEND's port is a TLS server (#1157).
    openDccListener({ timeoutMs: null, secure: offer.secure }).then(
      (handle) => {
        if (this.dccSendOffers.get(offer.transferId) !== offer) {
          handle.close(); // withdrawn while the port was binding
          return;
        }
        // The link can drop while the port binds (see dccCanSendOffer).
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
          // Both timers run from when the offer has gone out (#1149).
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
            // DccListenerClosedError: whatever ended the offer closed it. Anything
            // else is the peer failing the TLS handshake (#1157); the one-shot
            // port is gone, so the offer ends.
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

  // Matched by port, as irssi does (dcc-resume.c:103); a passive offer by
  // token, since irssi, HexChat and KVIrc send port 0 and WeeChat its own
  // (irc-server.c:6364-6378). Never by name: clients escape or convert spaces.
  // Not once the peer is connecting, when there is nothing left to resume.
  private dccSendOfferForResume(nick: string, r: DccResume): DccSendOffer | undefined {
    for (const o of this.dccSendOffers.values()) {
      if (!this.sameDccPeer(o.nick, nick) || o.dial) continue;
      if (r.token !== null ? o.token === r.token : o.port !== 0 && o.port === r.port) return o;
    }
    return undefined;
  }

  // A position at or past the end is rejected and ends the offer, as irssi
  // does (dcc-resume.c:115-118).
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
    // Not sent if the offer was withdrawn or expired meanwhile (#1149).
    this.conn.writeCtcp(
      offer.nick,
      'DCC',
      buildDccAccept(offer.wireName, r.port, r.position, r.token !== null ? offer.token : null),
      { live: () => this.dccSendOffers.get(offer.transferId) === offer },
    );
  }

  private passiveDccSendFor(nick: string, token: number | null): DccSendOffer | undefined {
    if (token === null) return undefined;
    for (const o of this.dccSendOffers.values()) {
      if (o.token === token && !o.dial && this.sameDccPeer(o.nick, nick)) return o;
    }
    return undefined;
  }

  private lateDccSendReply(nick: string, token: number | null): { name: string } | undefined {
    if (token === null) return undefined;
    const e = this.endedPassiveSends.get(this.passiveSendKey(nick, token));
    return e && Date.now() - e.at <= ENDED_PASSIVE_SEND_MEMORY_MS ? e : undefined;
  }

  private passiveSendKey(nick: string, token: number): string {
    return `${foldTargetFor(this.conn.network.id, nick)} ${token}`;
  }

  // A new offer reusing a remembered token would take a late answer to the
  // old one as its own, and send the wrong file.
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

  // echo-message hands a passive offer back to its sender.
  private isOurPassiveDccSendEcho(token: number, target: string): boolean {
    for (const o of this.dccSendOffers.values()) {
      if (o.token === token && this.sameDccPeer(o.nick, target)) return true;
    }
    return false;
  }

  // Folded by the network's casemapping: on rfc1459 `Bob[m]` answers as `bob{m}`.
  private sameDccPeer(a: string, b: string): boolean {
    return foldTargetFor(this.conn.network.id, a) === foldTargetFor(this.conn.network.id, b);
  }

  private dialDccSend(offer: DccSendOffer, host: string, port: number): void {
    if (!dccAllowPrivateHosts() && isBlockedDccHost(host)) {
      this.endDccSendOffer(offer, 'failed', `blocked address ${host}`);
      this.dccLine(
        offer.nick,
        `DCC: not sending "${offer.name}" — ${offer.nick} answered with ${host}, a private or reserved address`,
      );
      return;
    }
    // For an SSEND (#1157), `ready` fires after the TLS handshake; the connect
    // timeout covers it too.
    const { socket: sock, ready } = dialDccPeer(host, port, offer.secure);
    offer.dial = sock;
    sock.setTimeout(DCC_CHAT_CONNECT_TIMEOUT_MS);
    // 'connect' is the TCP leg; a failure past it is the TLS handshake's.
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

  // irssi's `DCC REJECT SEND <file>` CTCP reply, matched by peer and name as
  // irssi does (dcc.c:413). True when it was about an offer of ours.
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

  // The TTL runs from when the offer went out (#1149).
  private armDccSendExpiry(offer: DccSendOffer): void {
    if (offer.timer) clearTimeout(offer.timer);
    offer.timer = setTimeout(() => this.expireDccSend(offer.transferId), DCC_SEND_OFFER_TTL_MS);
    offer.timer.unref?.();
  }

  private dropDccSendOffer(offer: DccSendOffer): void {
    if (!this.endDccSendOffer(offer, 'failed', 'connection dropped before the offer was sent'))
      return;
    this.dccLine(offer.nick, `DCC: couldn't offer "${offer.name}" — the connection dropped first`);
  }

  // The peer connected. False when the offer already ended.
  private takeDccSendOffer(offer: DccSendOffer): boolean {
    if (this.dccSendOffers.get(offer.transferId) !== offer) return false;
    this.dccSendOffers.delete(offer.transferId);
    if (offer.timer) clearTimeout(offer.timer);
    offer.listener?.close();
    return true;
  }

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

  // Stops answering a peer's passive offer, as cancelled, while its port binds
  // or once it listens. False when there was none.
  private endPassiveDccListen(transferId: number): boolean {
    const listen = this.dccPassiveListens.get(transferId);
    if (!listen) return false;
    this.dccPassiveListens.delete(transferId);
    listen.handle?.close();
    markDccCancelled(transferId, listen.startOffset);
    this.publishDcc(transferId);
    return true;
  }

  // Also on a deliberate disconnect: a stopped network is unmapped, so a
  // later cancel never reaches this connection.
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

  // A DCC chat (#270) is a direct TCP conversation surfaced as a `=nick` buffer.
  // It survives an IRC reconnect, as irssi's does, but not the process.
  // `=nick` is a buffer name, never an IRC target; ircManager's send paths keep
  // it off the wire.

  // openDccChatListener registers its request before binding, so a cancel or
  // teardown during the bind is seen; the resolution re-checks it and the link.
  //
  // Arms the listener's wait for the peer once the offer line is sent (#1149).
  // On a dropped socket the map entry goes first, so the close reads as a cancel.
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
    // No timeout here: the wait starts once the offer is sent (dccChatOfferHooks).
    // An SCHAT's port is a TLS server (#1157).
    return openDccListener({ timeoutMs: null, secure }).then(
      (handle) => {
        const current = settle();
        if (current && !this.conn.disposed && this.conn.state === 'connected') return handle;
        handle.close();
        // A canceller already reported; only a link that dropped mid-bind
        // needs a notice.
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

  // Correlates a passive offer with its reverse reply. irssi and repartee mint
  // `rand() % 64` (dcc-chat.c:527, handlers_dcc.rs:204); staying in that range
  // keeps to what every implementation round-trips.
  // Never 0: HexChat and ZoiteChat silently drop token 0 (dcc.c:2534, 2648-2650).
  private mintDccToken(): number {
    // Skip a token in flight: reuse would fire the displaced offer's timer
    // against the new entry and leave the real reply unmatched.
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
    return -1; // every token in flight
  }

  private dccChatTarget(nick: string): string {
    return `${DCC_CHAT_PREFIX}${nick}`;
  }

  // Persisted, not ephemeral: the `=nick` buffer exists only once something is
  // written to it, so an ephemeral line could leave a failed chat with no buffer.
  private dccChatNotice(nick: string, text: string): void {
    this.conn.publish({ type: 'notice', target: this.dccChatTarget(nick), nick: 'DCC', text });
  }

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

  hasDccChat(nick: string): boolean {
    return this.dccChats.has(nick.toLowerCase());
  }

  liveDccChatPeers(): string[] {
    return Array.from(this.dccChats.values(), (e) => e.nick);
  }

  /** Live peers over TLS (SCHAT, #1157). */
  liveSecureDccChatPeers(): string[] {
    return Array.from(this.dccChats.values())
      .filter((e) => e.secure)
      .map((e) => e.nick);
  }

  // Ephemeral: the state also rides every snapshot (ircManager.snapshotForUser),
  // which is what a reloaded tab reads.
  private publishDccChatState(nick: string, live: boolean, secure = false): void {
    this.conn.publishEphemeral({
      type: 'dcc-chat-state',
      target: this.conn.serverTarget(),
      from: nick,
      live,
      secure,
    });
  }

  // dccChatAllowed runs at every chat entry point: DCC bypasses the proxy in
  // both directions, so a dial or a listen leaks the real address.
  //
  // An offer or reverse reply rides the IRC link, and irc-framework silently
  // drops writes during reconnect backoff. Accepting an active offer only dials.
  private dccCanSendOffer(nick: string): boolean {
    if (this.conn.state === 'connected') return true;
    this.dccChatNotice(
      nick,
      `Can't send a DCC chat offer while ${this.conn.network.name} is not connected.`,
    );
    return false;
  }

  // `started`: the peer is answering an offer made from here, which a grant
  // revoked since does not stop (see dccRequestAllowed).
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
   * Active by default. Passive is opt-in via `/dcc chat -passive`, never a
   * fallback: WeeChat (irc-ctcp.c:1332-1345, :1381) and HexDroid read a passive
   * offer's port as 0 and dial nowhere.
   */
  offerDccChat(nick: string, opts: { passive?: boolean; secure?: boolean } = {}): void {
    // A peer, never a channel: the CTCP would reach the whole channel, and an
    // active offer opens a port any member can race for.
    if (isChannelTarget(nick)) return;
    if (!this.dccChatAllowed(nick, 'offer a DCC chat')) return;
    const key = nick.toLowerCase();
    // Across every owner: after a disconnect and reconnect the live chat
    // belongs to the old connection.
    if (
      this.dccChats.has(key) ||
      dccChatHostFor(dccChatKey(this.conn.network.user_id, this.conn.network.id), nick)
    ) {
      this.dccChatNotice(nick, `Already in a DCC chat with ${nick}.`);
      return;
    }
    // `/dcc chat <nick>` also accepts their pending offer, as in irssi. `-secure`
    // against a plain offer is refused and the offer stays pending (#1157): a
    // chat asked for over TLS never opens in the clear.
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
    // SCHAT, as KVIrc and ZNC's schat module take it (#1157).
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
            // Already gone: a cancel or teardown removed it and reported that.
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

  // Port 0 plus a token; the peer listens. The advertised address is a
  // placeholder the peer ignores: irssi and repartee send 1.1.1.1 (16843009).
  // Some receivers reject HexChat's `199` as unroutable.
  private offerPassiveDccChat(nick: string, secure: boolean): void {
    const token = this.mintDccToken();
    if (token < 0) {
      this.dccChatNotice(nick, 'Too many passive DCC chat offers are already pending.');
      return;
    }
    // Never the real host: a hostname in LURKER_DCC_EXTERNAL_HOST cannot be
    // encoded, and passive is the mode for servers without a usable address.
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
    // The timer starts once the offer is sent (#1149).
    const pending: { nick: string; secure: boolean; timer: ReturnType<typeof setTimeout> | null } =
      { nick, secure, timer: null };
    this.pendingPassiveChats.set(token, pending);
    this.conn.writeCtcp(nick, 'DCC', body, {
      live: () => this.pendingPassiveChats.get(token) === pending,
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
   * handleInboundDccChat dials a reply to a passive offer made here (real port,
   * minted token). A peer's own offer, active (real port) or passive (port 0,
   * their token), is held until the user accepts it. parseDcc refuses port 0
   * with no token, the one shape that would become a dial to port 0.
   */
  /** An active reply carrying a token minted for that same peer. */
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
    if (ours && offer.token !== null) {
      const pending = this.pendingPassiveChats.get(offer.token);
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer);
        this.pendingPassiveChats.delete(offer.token);
        // The answer must match the kind offered (#1157): KVIrc answers SCHAT
        // with SCHAT (DccChatWindow.cpp:229). A plain reply is not opened in the
        // clear; a TLS reply would handshake against a plain listener.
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
    // The passive offer echoed back under echo-message. Matched on the token,
    // not the sender: a minted token only appears in a line sent from here,
    // whatever nick tracking says (#972).
    if (offer.passive && offer.token !== null && this.pendingPassiveChats.has(offer.token)) {
      return;
    }
    // The active shape carries no token. currentNick only: a configured nick that
    // was taken at registration belongs to someone else.
    if (this.conn.isSelfNick(nick)) return;
    if (this.dccChats.has(nick.toLowerCase())) {
      this.dccChatNotice(nick, `${nick} offered a DCC chat, but one is already open.`);
      return;
    }
    // Unsolicited: `/dcc chat <nick>` accepts, as in irssi.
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
    // routeCtcpStatus, not dccChatNotice: a persisted notice would create a
    // `=nick` buffer from an unsolicited PRIVMSG. It appears on accept, as
    // irssi's window does.
    this.conn.routeCtcpStatus(
      event,
      `${nick} wants to start a ${offer.secure ? 'secure ' : ''}DCC chat — /dcc chat ${nick} to accept` +
        (offer.passive ? ' (they are firewalled, so this server would listen)' : ''),
    );
    // The client reads the peer from `from`, not `target`. Its toast is sticky,
    // which is safe because the offer's end is broadcast (clearPendingInboundChat).
    this.conn.publishEphemeral({
      type: 'dcc-chat-offer',
      target: this.conn.serverTarget(),
      from: nick,
      passive: offer.passive,
      secure: offer.secure,
    });
  }

  // Clearing is what retires the client's offer toast; a stale toast's Accept
  // would send the peer a fresh offer instead.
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

  // Active: dial them. Passive: they are firewalled, so listen and reverse-reply
  // with the port and their token.
  private acceptInboundDccChat(nick: string, offer: DccChatOffer): void {
    if (offer.passive) {
      if (!this.dccCanSendOffer(nick)) return;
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
      // No expectPeerHost pin: a passive offer advertises a placeholder address
      // (1.1.1.1 / 0.0.0.199) and the peer dials from its real, often NAT'd,
      // source (#528).
      this.openDccChatListener(nick, offer.secure)
        .then((handle) => {
          if (!handle) return;
          const body = buildDccChatReverse(externalHost, handle.port, token, offer.secure);
          if (body === null) {
            handle.close();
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
              // Already removed means a deliberate cancel or teardown, not a failure.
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
    if (port === 0) return; // parseDcc already refuses port 0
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
    // TLS for an SCHAT (#1157); `ready` fires once the handshake is done.
    const { socket: sock, ready } = dialDccPeer(host, port, secure);
    // Bounds the connect and the TLS handshake; the OS SYN timeout is 1–2 minutes.
    sock.setTimeout(DCC_CHAT_CONNECT_TIMEOUT_MS);
    // A TLSSocket emits 'connect' when TCP is up, before the handshake; a failure
    // after it is the handshake's.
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
      // Dial-only handlers: from here the socket is DccChat's, which handles its
      // own errors.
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
    // Glare: both sides offered and both halves completed. Keep the established
    // session; overwriting would orphan the live socket, never closed and still
    // publishing into the buffer.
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
    // The socket outlives the IRC link, as irssi's does (dcc.c:300-312); the
    // registry keeps it reachable after ircManager drops this connection.
    registerDccChatHost(dccChatKey(this.conn.network.user_id, this.conn.network.id), this);
    chat.start();
    // Names the TLS suite, as KVIrc does; the peer is unverified.
    this.dccChatNotice(
      nick,
      secure
        ? `Secure DCC chat with ${nick} connected${describeDccTls(socket)}.`
        : `DCC chat with ${nick} connected.`,
    );
    this.publishDccChatState(nick, true, secure);
  }

  // Identity check, so a late callback from a superseded session cannot evict
  // the live one.
  private forgetDccChat(key: string, chat: DccChat): boolean {
    const entry = this.dccChats.get(key);
    if (entry?.chat !== chat) return false;
    this.dccChats.delete(key);
    this.releaseDccChatHost();
    this.publishDccChatState(entry.nick, false, entry.secure);
    return true;
  }

  private releaseDccChatHost(): void {
    if (this.dccChats.size > 0) return;
    unregisterDccChatHost(dccChatKey(this.conn.network.user_id, this.conn.network.id), this);
  }

  /**
   * Returns false when there is no session. An action goes out as bare
   * `\x01ACTION text\x01`, the only form WeeChat, HexChat, HexDroid and repartee
   * parse; irssi switches to it on seeing a bare \x01 (dcc-chat.c:685-687).
   */
  dccChatSend(nick: string, text: string, opts: { action?: boolean } = {}): boolean {
    // A bare `=` target yields no peer: refused, but not announced as a dead chat.
    if (!nick) return false;
    const key = nick.toLowerCase();
    const entry = this.dccChats.get(key);
    if (!entry) {
      // A chat dies with the process but its buffer persists, so this is the
      // ordinary state of a `=nick` buffer after a restart.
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
    // DCC CHAT is line-based: a multi-line draft goes as that many lines (#1119);
    // an action stays one. Echo what send() returns: it strips line breaks and
    // caps long lines (#1051). A line that fails fails the send.
    const lines = opts.action ? [text] : text.split(/\r\n|\n|\r/).filter(Boolean);
    if (!lines.length) lines.push(text);
    for (const line of lines) {
      const sent = entry.chat.send(line, { action: opts.action });
      if (sent === null) return false;
      this.publishDccChatLine(nick, sent, true, !!opts.action);
    }
    return true;
  }

  /** `/dcc close chat <nick>`, irssi's syntax. */
  closeDccChat(nick: string): boolean {
    const key = nick.toLowerCase();
    const entry = this.dccChats.get(key);
    const pending = this.clearPendingInboundChat(key);
    if (pending) {
      this.conn.surfaceCtcp(
        this.conn.serverTarget(),
        `Declined the DCC chat offer from ${pending.nick}.`,
      );
      if (!entry) return true;
    }
    // An outgoing offer holds a configured listening port until its 120s
    // timeout, and the range is the concurrency cap. A bind in flight counts.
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

  // For a deliberate disconnect, not the auto-reconnect ladder. Established
  // chats need no IRC and survive, as irssi's do. Pending inbound offers and
  // outgoing passive offers are reachable only through this connection, so
  // they end here.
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

  /** ircManager's dispose paths call this through the session registry: after a
   *  user disconnect this connection is no longer in the map they walk. */
  closeAllDccChats(reason: string): void {
    this.teardownDccChats(reason);
  }

  /** Peers with an unanswered offer. Rides the snapshot so a client can retire
   *  a stale offer toast. */
  pendingDccChatOffers(): string[] {
    return Array.from(this.pendingInboundChats.values(), (p) => p.nick);
  }

  // Must run before `disposed` is set: publish() and publishEphemeral() return
  // silently after it.
  teardownDccChats(reason: string): void {
    for (const [key, entry] of this.dccChats) {
      this.dccChats.delete(key);
      entry.chat.close();
      this.dccChatNotice(entry.nick, `DCC chat ended — ${reason}.`);
      this.publishDccChatState(entry.nick, false, entry.secure);
    }
    // Not a bare clear(): clearPendingInboundChat retires the client's toast.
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

  awaitsXdcc(): boolean {
    return this.xdccWaiting.size > 0;
  }

  // A queued pack among the interrupted listens goes back to the front of its
  // queue (#1085).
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
      // The row is 'receiving' with no receiver to fail it; a stalled row can be
      // resumed on reconnect.
      updateDccTransferState(pending.transferId, 'stalled', 'interrupted while awaiting resume');
    }
    this.dccPendingResume.clear();
  }
}
