// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Client as IrcClient } from 'irc-framework';
import type { Network } from '../../db/networks.js';
import { getState as getBufferState, isClosed as isBufferClosed } from '../../db/buffers.js';
import { evaluateIgnores } from '../../../shared/ignoreMatch.js';
import ignoreRulesService from '../rules/ignoreRulesService.js';
import { changedSettings, effectiveSetting, effectiveSettings } from '../settingsService.js';
import { APP_NAME, APP_VERSION } from '../../utils/userAgent.js';
import { RateLimiter } from '../rateLimiter.js';
import { SendPacer, type WriteOptions } from './sendPacer.js';
import {
  buildCtcpReply,
  CTCP_ANSWER_SETTINGS,
  CTCP_SOURCE,
  ctcpAnsweredBySettings,
  ctcpInText,
  enabledCtcpTypes,
  formatCtcpForwardedLine,
  formatCtcpReplyLine,
  formatCtcpRequestLine,
  formatCtcpTime,
  isAnswerableCtcp,
  parseCtcp,
  type CtcpAnswerer,
  type CtcpReplyConfig,
} from './ctcp.js';
import { attachedIrcClients } from '../attachedIrcClients.js';
import { parseDcc } from '../dcc/dcc.js';
import { findArmedRequest } from '../../db/dccTransfers.js';
import { channelReadings } from '../../../shared/channels.js';
import { type IrcEvent, type EnrichedEvent, isRpe2eCtcp, buildUserhost } from './events.js';
import {
  CTCP_OUTSTANDING_TTL_MS,
  CTCP_OUTSTANDING_MAX_KEYS,
  SEND_REJECTION_ATTRIBUTION_MS,
} from './outbound.js';
import { DccController } from './dccController.js';

/** What CTCP needs of the connection it belongs to. */
export interface CtcpHost {
  readonly network: Network;
  readonly client: IrcClient;
  readonly disposed: boolean;
  readonly currentNick: string;
  readonly ctcpAnswerer: CtcpAnswerer | null;
  moveSeq: number;
  readonly lastUserSendAt: Map<string, { at: number; conversational: boolean; shownIn?: string }>;
  readonly sendPacer: SendPacer;
  readonly dcc: Pick<
    DccController,
    | 'handleDccRejectSend'
    | 'dccSenderIgnored'
    | 'answersOurDcc'
    | 'dccRequestAllowed'
    | 'dccBlockedByProxy'
    | 'warnDccFlood'
    | 'handleInboundDccRequest'
  >;
  publish(event: IrcEvent): EnrichedEvent | void;
  publishEphemeral(event: IrcEvent): void;
  serverTarget(): string;
  isSelfNick(nick: string | undefined): boolean;
  logNet(text: string, level?: string): void;
  wireLine(
    command: string,
    target: string,
    text: string,
    tags?: Record<string, string> | null,
  ): string;
  noteUserSend(target: string, conversational?: boolean, shownIn?: string): void;
}

/** One connection's CTCP: answering requests, sending our own and routing
 *  the replies back to the buffer that asked. */
export class CtcpController {
  constructor(private readonly conn: CtcpHost) {
    this.batchedCtcpAnswerers = new Map();
    this.ctcpLimiter = new RateLimiter();
    this.ctcpOutstanding = new Map();
  }

  // The raw listener's decisions for batched CTCP requests, per batch reference in arrival
  // order. irc-framework runs a batch's lines only at its end, after ctcpAnswerer is cleared.
  readonly batchedCtcpAnswerers: Map<string, CtcpAnswerer[]>;

  // Per peer, for inbound requests and replies: a flooding peer exhausts only its own bucket.
  private ctcpLimiter: RateLimiter;

  // Outbound requests awaiting a reply. Key `${nick-lc} ${TYPE}` → FIFO of issuing buffers.
  readonly ctcpOutstanding: Map<
    string,
    Array<{ issuingTarget: string; sentAt: number; seq: number }>
  >;

  // irc-framework routes a CTCP-framed NOTICE here, body in `.message`, first word in `.type`.
  onCtcpResponse(event: Record<string, unknown>): void {
    // echo-message reflects our own CTCP NOTICEs.
    if (this.conn.isSelfNick(event.nick as string | undefined)) return;
    // A receiver declining an offered file (#1086). A response's `event.type` is raw-case.
    if (String(event.type).toUpperCase() === 'DCC' && this.conn.dcc.handleDccRejectSend(event))
      return;
    if (isRpe2eCtcp(event)) return;
    this.handleInboundCtcpReply(event);
  }

  // ACTION never reaches here: irc-framework emits it as an 'action' message.
  onCtcpRequest(event: Record<string, unknown>): void {
    if (isRpe2eCtcp(event)) return;
    this.handleInboundCtcpRequest(event);
  }

  private ctcpKey(nick: string, type: string): string {
    return `${nick.toLowerCase()} ${type.toUpperCase()}`;
  }

  ctcpPeerKey(event: Record<string, unknown>): string {
    const ident = (event.ident as string) || '';
    const host = (event.hostname as string) || '';
    const nick = (event.nick as string) || '';
    return (ident && host ? `${ident}@${host}` : nick).toLowerCase();
  }

  // Read per request, so a /set takes effect with no cache to invalidate.
  private ctcpReplyConfig(): CtcpReplyConfig {
    const s = effectiveSettings(this.conn.network.user_id, [
      'ctcp.replies',
      'ctcp.version',
      'ctcp.time',
      'ctcp.source',
      'ctcp.clientinfo',
    ]);
    const tmpl = (key: string): string => (typeof s[key] === 'string' ? (s[key] as string) : '');
    return {
      enabled: s['ctcp.replies'] !== false,
      version: tmpl('ctcp.version'),
      time: tmpl('ctcp.time'),
      source: tmpl('ctcp.source'),
      clientinfo: tmpl('ctcp.clientinfo'),
    };
  }

  private ctcpTemplateVars(config: CtcpReplyConfig): Record<string, string> {
    return {
      name: APP_NAME,
      version: APP_VERSION,
      source: CTCP_SOURCE,
      clientinfo: enabledCtcpTypes(config).join(' '),
      time: formatCtcpTime(new Date()),
      nick: this.conn.currentNick,
    };
  }

  private pruneCtcpOutstanding(now: number): void {
    for (const [k, queue] of this.ctcpOutstanding) {
      const live = queue.filter((e) => now - e.sentAt <= CTCP_OUTSTANDING_TTL_MS);
      if (live.length === 0) this.ctcpOutstanding.delete(k);
      else if (live.length !== queue.length) this.ctcpOutstanding.set(k, live);
    }
    // Evicts the oldest keys (Map keeps insertion order) rather than flushing all routing.
    while (this.ctcpOutstanding.size > CTCP_OUTSTANDING_MAX_KEYS) {
      const oldest = this.ctcpOutstanding.keys().next().value;
      if (oldest === undefined) break;
      this.ctcpOutstanding.delete(oldest);
    }
  }

  // Transient status, never persisted (NON_PERSISTED_TYPES).
  surfaceCtcp(target: string, text: string): void {
    this.conn.publishEphemeral({ type: 'ctcp', level: 'info', target, text });
  }

  // wsHub drops an ephemeral event aimed at a closed buffer; the server buffer stands in.
  private ctcpIssuingBuffer(issuingTarget: string): string {
    return isBufferClosed(this.conn.network.user_id, this.conn.network.id, issuingTarget)
      ? this.conn.serverTarget()
      : issuingTarget;
  }

  // Follows a renamed peer, so a request sent to the old nick still matches its reply or
  // failure. A rename onto a nick with requests out merges, sorted by seq to keep FIFO pairing.
  rekeyCtcpOutstanding(oldNick: string, newNick: string): void {
    const oldLower = oldNick.toLowerCase();
    const newLower = newNick.toLowerCase();
    if (oldLower === newLower) return;
    // Collected first: a Map iterator walks entries added mid-iteration.
    const moving: string[] = [];
    for (const key of this.ctcpOutstanding.keys()) {
      if (key.slice(0, key.lastIndexOf(' ')) === oldLower) moving.push(key);
    }
    for (const key of moving) {
      const queue = this.ctcpOutstanding.get(key);
      if (!queue) continue;
      const moved = this.ctcpKey(newLower, key.slice(key.lastIndexOf(' ') + 1));
      this.ctcpOutstanding.delete(key);
      const existing = this.ctcpOutstanding.get(moved);
      const merged = existing ? [...existing, ...queue] : queue;
      merged.sort((a, b) => a.seq - b.seq);
      this.ctcpOutstanding.set(moved, merged);
    }
  }

  // The buffer a failed /ctcp to `nick` was issued from (#821), or null when none is
  // outstanding. Consumes the entry (#815). A 401 names only the nick, so the oldest request of
  // any type is taken. `newerMoveSeq` is a later non-send move on the nick (a /whois): requests
  // sequenced before it do not claim the numeric. The send-rejection path passes null: a
  // 531/404/477 answers a send, and weighing a /whois there would conjure a DM (#817).
  takeCtcpIssuer(nick: string, newerMoveSeq: number | null = null): string | null {
    const now = Date.now();
    this.pruneCtcpOutstanding(now);
    const lower = nick.toLowerCase();
    // Claims only while the CTCP is the last send to this target (#434): after a conversational
    // send the failure numeric belongs to the message (#817, #283).
    const lastSend = this.conn.lastUserSendAt.get(lower);
    if (!lastSend || lastSend.conversational) return null;
    // Only inside the send window, not the reply TTL: a refusal returns on the same round trip.
    // The entry outlives the claim so it can still catch a slow reply.
    if (now - lastSend.at > SEND_REJECTION_ATTRIBUTION_MS) return null;
    let bestKey: string | null = null;
    let bestIndex = -1;
    let bestSeq = Infinity;
    for (const [key, queue] of this.ctcpOutstanding) {
      // The type is a single token, so the last space splits the key.
      if (key.slice(0, key.lastIndexOf(' ')) !== lower) continue;
      // The first entry inside the send window and not outranked. Earlier ones stay to catch
      // their own late reply.
      const i = queue.findIndex(
        (e) =>
          now - e.sentAt <= SEND_REJECTION_ATTRIBUTION_MS &&
          (newerMoveSeq == null || e.seq > newerMoveSeq),
      );
      const candidate = i === -1 ? undefined : queue[i];
      if (candidate && candidate.seq < bestSeq) {
        bestSeq = candidate.seq;
        bestKey = key;
        bestIndex = i;
      }
    }
    if (!bestKey) return null;
    const queue = this.ctcpOutstanding.get(bestKey);
    const entry = queue?.splice(bestIndex, 1)[0];
    if (queue && queue.length === 0) this.ctcpOutstanding.delete(bestKey);
    return entry ? this.ctcpIssuingBuffer(entry.issuingTarget) : null;
  }

  // Routes unsolicited incoming CTCP per ctcp.msgbuffer (WeeChat's irc.msgbuffer.ctcp): server
  // (default), system (the persisted app-wide buffer) or auto (the sender's DM, or the channel
  // it was sent to). Auto takes only a buffer that is open, as chat.notice_buffer's auto does:
  // the line is not stored, so it cannot open a buffer, and wsHub drops one aimed at a closed
  // buffer.
  routeCtcpStatus(event: Record<string, unknown>, text: string): void {
    const mode = effectiveSetting(this.conn.network.user_id, 'ctcp.msgbuffer');
    if (mode === 'system') {
      this.conn.logNet(text);
      return;
    }
    if (mode === 'auto') {
      const { user_id: userId, id: networkId } = this.conn.network;
      const isOpen = (target: string) => getBufferState(userId, networkId, target) === 'open';
      // A reply's target still has its STATUSMSG prefix (irc-framework peels a request's only),
      // and `+#room` is a channel name too: whichever reading is an open buffer.
      const channels = channelReadings((event.target as string) || '');
      const nick = (event.nick as string) || '';
      const home = channels.length
        ? channels.find(isOpen)
        : nick && isOpen(nick)
          ? nick
          : undefined;
      if (home) {
        this.surfaceCtcp(home, text);
        return;
      }
    }
    this.surfaceCtcp(this.conn.serverTarget(), text);
  }

  handleInboundCtcpRequest(event: Record<string, unknown>): void {
    if (this.conn.disposed) return;
    const nick = event.nick as string | undefined;
    // Our own CTCP echoed by an echo-message server.
    if (!nick || this.conn.isSelfNick(nick)) return;
    const { type, args } = parseCtcp(String(event.message ?? ''));
    // Validated before the rate limit, so a malformed CTCP can't burn the peer's budget.
    if (!type) return;
    // The answerer was decided in the raw listener, before a bouncer client's relay; a batched
    // one waited for the batch's end. Only a request that came through no raw line is decided
    // here, so the peer's allowance is spent once.
    const answerer = isAnswerableCtcp(type)
      ? (this.conn.ctcpAnswerer ??
        this.takeBatchedCtcpAnswerer(event) ??
        this.ctcpAnswererFor(type, event))
      : null;
    if (answerer === 'nobody') return;
    // DCC has its own limiter bucket, ahead of the shared one, whose silent backoff would swallow
    // an offer the peer retries. With DCC disabled it falls through as an unsupported CTCP.
    const dcc = type === 'DCC' ? parseDcc(args) : null;
    // No unsolicited offer from a sender whose DMs are hidden, as irssi (ignore_check at
    // MSGLEVEL_DCC). Answers to our own DCC and a SEND for an armed request pass.
    if (
      dcc &&
      this.conn.dcc.dccSenderIgnored(nick, event) &&
      !this.conn.dcc.answersOurDcc(nick, dcc) &&
      !(
        dcc.kind === 'send' &&
        findArmedRequest(this.conn.network.user_id, this.conn.network.id, nick) !== undefined
      )
    ) {
      return;
    }
    if (dcc && this.conn.dcc.dccRequestAllowed(nick, dcc)) {
      if (this.conn.dcc.dccBlockedByProxy()) {
        this.conn.publish({
          type: 'error',
          target: this.conn.serverTarget(),
          text: `Ignored a DCC offer from ${nick}: DCC does not go through this network's proxy, and accepting it would connect directly from this server.`,
        });
        return;
      }
      // Limited on its own key, with a visible warning. Answers to our own DCC (RESUME, passive
      // reply, ACCEPT) are exempt.
      if (
        !this.conn.dcc.answersOurDcc(nick, dcc) &&
        !this.ctcpLimiter.allowIncoming(`dcc:${this.ctcpPeerKey(event)}`)
      ) {
        this.conn.dcc.warnDccFlood(nick, event);
        return;
      }
      // A throw out of the CTCP event path would disrupt the connection.
      try {
        this.conn.dcc.handleInboundDccRequest(nick, dcc, event);
      } catch (e) {
        this.routeCtcpStatus(
          event,
          `Couldn't handle a DCC request from ${nick}: ${(e as Error)?.message || e}`,
        );
      }
      return;
    }
    // No line for an ignored sender (#430). After DCC, which has its own rule.
    if (this.ctcpSenderIgnored(nick, event)) return;
    if (answerer === null && !this.ctcpLimiter.allowIncoming(this.ctcpPeerKey(event))) return;
    if (answerer === 'clients') {
      this.routeCtcpStatus(event, formatCtcpForwardedLine(nick, type));
      return;
    }
    const config = this.ctcpReplyConfig();
    const reply = buildCtcpReply(type, args, config, this.ctcpTemplateVars(config));
    if (reply !== null) this.conn.client.ctcpResponse(nick, type, reply);
    this.routeCtcpStatus(event, formatCtcpRequestLine(nick, type, reply));
  }

  // Null for a line that isn't a request Lurker could answer, and for our own.
  ctcpAnswererForLine(msg: {
    nick?: string;
    ident?: string;
    hostname?: string;
    params?: string[];
  }): CtcpAnswerer | null {
    const ctcp = ctcpInText(String(msg.params?.[1] ?? ''));
    if (!ctcp || !msg.nick || this.conn.isSelfNick(msg.nick)) return null;
    return this.ctcpAnswererFor(ctcp.type, msg);
  }

  // Excludes ACTION, which is a message, and DCC, which has its own rule (dccSenderIgnored).
  ctcpLineFromIgnored(msg: { nick?: string; params?: string[] }): boolean {
    const ctcp = ctcpInText(String(msg.params?.[1] ?? ''));
    if (!ctcp?.type || !msg.nick || this.conn.isSelfNick(msg.nick)) return false;
    const type = ctcp.type.toUpperCase();
    if (type === 'ACTION' || type === 'DCC') return false;
    return this.ctcpSenderIgnored(msg.nick, msg);
  }

  // Who answers a CTCP request of `type` (#932), or null for an unanswerable type. One side
  // answers, as in ZNC (IRCSock.cpp:550): nobody for an ignored (#430) or over-limit peer, Lurker
  // once the user changed that type's reply or turned replies off, else the attached bouncer
  // clients, else Lurker.
  // Each call takes one of the peer's allowance.
  private ctcpAnswererFor(type: string, peer: Record<string, unknown>): CtcpAnswerer | null {
    if (!isAnswerableCtcp(type)) return null;
    // Before the allowance, so ignored requests don't leave the peer in backoff. 'nobody' also
    // keeps the request from the attached clients, who would answer it.
    if (typeof peer.nick === 'string' && this.ctcpSenderIgnored(peer.nick, peer)) {
      return 'nobody';
    }
    if (!this.ctcpLimiter.allowIncoming(this.ctcpPeerKey(peer))) return 'nobody';
    const userId = this.conn.network.user_id;
    if (ctcpAnsweredBySettings(type, changedSettings(userId, CTCP_ANSWER_SETTINGS))) {
      return 'lurker';
    }
    return attachedIrcClients(userId, this.conn.network.id) > 0 ? 'clients' : 'lurker';
  }

  private takeBatchedCtcpAnswerer(event: Record<string, unknown>): CtcpAnswerer | null {
    const ref = (event.tags as Record<string, string> | undefined)?.batch;
    const queue = ref ? this.batchedCtcpAnswerers.get(ref) : undefined;
    if (!ref || !queue) return null;
    const answerer = queue.shift() ?? null;
    if (queue.length === 0) this.batchedCtcpAnswerers.delete(ref);
    return answerer;
  }

  // Whether the user's ignores cover CTCP from this sender (#430): a rule at CTCPS or ALL, as
  // irssi. Judged where it was sent: a channel rule covers a CTCP to that channel, one sent to
  // us is their DM. `event` is irc-framework's or a raw line's fields; `sentTo` overrides both.
  ctcpSenderIgnored(nick: string, event: Record<string, unknown>, sentTo?: string): boolean {
    const params = Array.isArray(event.params) ? (event.params as unknown[]) : [];
    const to = sentTo ?? String(event.target ?? params[0] ?? '');
    // A raw line still has its CTCP framing.
    let text = String(event.message ?? params[1] ?? '');
    if (text.startsWith('\x01')) text = text.slice(1);
    if (text.endsWith('\x01')) text = text.slice(0, -1);
    // The innermost reading: `+#room` is #room's voiced, so an -except for #room applies.
    const channel = channelReadings(to).at(-1);
    return this.ignoreHides(nick, event, {
      target: channel ?? nick,
      text,
      type: 'ctcp-request',
      isDm: !channel,
    });
  }

  // The user's ignore verdict for something from `nick` that is no stored row.
  private ignoreHides(
    nick: string,
    event: Record<string, unknown>,
    as: { target: string; text: string; type: string; isDm: boolean },
  ): boolean {
    try {
      return evaluateIgnores(
        ignoreRulesService.getCompiled(this.conn.network.user_id, this.conn.network.id),
        { nick, userhost: buildUserhost(event), ...as },
      ).hide;
    } catch (e) {
      console.warn('[irc] ignore check failed:', (e as Error)?.message || e);
      return false;
    }
  }

  // A solicited reply always shows; an unsolicited one is rate-limited per peer.
  handleInboundCtcpReply(event: Record<string, unknown>): void {
    if (this.conn.disposed) return;
    const nick = event.nick as string | undefined;
    if (!nick || this.conn.isSelfNick(nick)) return;
    const { type, args } = parseCtcp(String(event.message ?? ''));
    if (!type) return;
    const now = Date.now();
    this.pruneCtcpOutstanding(now);
    const key = this.ctcpKey(nick, type);
    const queue = this.ctcpOutstanding.get(key);
    const pending = queue?.shift();
    if (queue && queue.length === 0) this.ctcpOutstanding.delete(key);
    const line = formatCtcpReplyLine(nick, type, args, now);
    if (pending) {
      // ctcp.msgbuffer governs only unsolicited CTCP.
      this.surfaceCtcp(this.ctcpIssuingBuffer(pending.issuingTarget), line);
      return;
    }
    if (this.ctcpSenderIgnored(nick, event)) return;
    if (!this.ctcpLimiter.allowIncoming(this.ctcpPeerKey(event))) return;
    this.routeCtcpStatus(event, line);
  }

  // A CTCP request line through the outbound queue (#1149). A function payload is built when
  // the line's turn comes.
  writeCtcp(
    target: string,
    type: string,
    payload: string | null | (() => string),
    opts: WriteOptions = {},
  ): void {
    const line = (p: string | null) =>
      this.conn.wireLine('PRIVMSG', target, `\x01${p ? `${type} ${p}` : type}\x01`);
    this.conn.sendPacer.write(
      typeof payload === 'function' ? () => line(payload()) : line(payload),
      opts,
    );
  }

  sendCtcpRequest(issuingTarget: string, target: string, type: string, args: string): void {
    if (this.conn.disposed) return;
    const issuing = issuingTarget || this.conn.serverTarget();
    // A CTCP type is one token on the wire. Callers other than the web /ctcp may pass more
    // words; they become args, as parseCtcp would split them.
    const trimmedType = type.trim();
    const sp = trimmedType.indexOf(' ');
    const t = (sp === -1 ? trimmedType : trimmedType.slice(0, sp)).toUpperCase();
    const spilled = sp === -1 ? '' : trimmedType.slice(sp + 1).trim();
    let payload = [spilled, args.trim()].filter(Boolean).join(' ');
    // A bare PING's payload is its send time, made when the line goes (#1149), for latency.
    const built = t === 'PING' && !payload ? () => String(Date.now()) : payload || null;
    this.writeCtcp(target, t, built, {
      // Recorded when the line goes (#1149): the reply window and move order are the wire's.
      onSent: () => {
        const sentAt = Date.now();
        const seq = ++this.conn.moveSeq;
        // Non-conversational: a 531 surfaces in `issuing` without opening a query.
        this.conn.noteUserSend(target, false);
        this.pruneCtcpOutstanding(sentAt);
        const key = this.ctcpKey(target, t);
        const queue = this.ctcpOutstanding.get(key) ?? [];
        queue.push({ issuingTarget: issuing, sentAt, seq });
        this.ctcpOutstanding.set(key, queue);
      },
      onDropped: () =>
        this.surfaceCtcp(issuing, `CTCP ${t} to ${target} not sent: the connection dropped`),
    });
    this.surfaceCtcp(issuing, `→ CTCP ${t} to ${target}`);
  }

  queueBatchedAnswerer(batchRef: string, answerer: CtcpAnswerer): void {
    let queue = this.batchedCtcpAnswerers.get(batchRef);
    if (!queue) {
      // Past the cap the oldest batch goes, likely one the server never ended.
      if (this.batchedCtcpAnswerers.size >= 100) {
        const oldest = this.batchedCtcpAnswerers.keys().next().value;
        if (oldest !== undefined) this.batchedCtcpAnswerers.delete(oldest);
      }
      queue = [];
      this.batchedCtcpAnswerers.set(batchRef, queue);
    }
    queue.push(answerer);
  }

  // Routing and limit state is per-socket (#263).
  resetForSocket(): void {
    this.batchedCtcpAnswerers.clear();
    this.ctcpOutstanding.clear();
    this.ctcpLimiter = new RateLimiter();
  }

  allowIncoming(event: Record<string, unknown>): boolean {
    return this.ctcpLimiter.allowIncoming(this.ctcpPeerKey(event));
  }
}
