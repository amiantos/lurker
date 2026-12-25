// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Client as IrcClient } from 'irc-framework';
import type { Network } from '../../db/networks.js';
import { isClosed as isBufferClosed } from '../../db/buffers.js';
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
import { isChannelTarget, channelReadings } from '../../../shared/channels.js';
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

  // The raw listener's decisions for CTCP requests inside a batch, in arrival
  // order per batch reference. irc-framework runs a batch's lines only when it
  // ends, after ctcpAnswerer is cleared, so each request's handler takes its
  // line's decision from here instead of deciding, and spending the peer's
  // allowance, a second time. Capped, and cleared with the socket.
  readonly batchedCtcpAnswerers: Map<string, CtcpAnswerer[]>;

  // Per-peer rate limiter for inbound CTCP (requests AND replies). Being
  // per-peer, one flooding peer can't make the cell spew NOTICEs, spam the
  // buffer, OR suppress CTCP from everyone else — it only exhausts its own
  // bucket.
  private ctcpLimiter: RateLimiter;

  // Outstanding outbound CTCP requests we sent, so a reply routes back to the
  // buffer the /ctcp was issued from. Key = `${nick-lc} ${TYPE}` → a FIFO queue
  // of issuing buffers, so two concurrent same-type queries to one nick route
  // their replies back in order. Bounded + TTL-pruned on access.
  readonly ctcpOutstanding: Map<
    string,
    Array<{ issuingTarget: string; sentAt: number; seq: number }>
  >;

  // A CTCP reply: irc-framework routes a NOTICE whose body is CTCP-framed
  // (`\x01…\x01`) to 'ctcp response', with the inner body in `.message` and
  // the first word in `.type`.
  onCtcpResponse(event: Record<string, unknown>): void {
    // Under echo-message the server reflects our own CTCP-framed NOTICEs
    // back to us.
    if (this.conn.isSelfNick(event.nick as string | undefined)) return;
    // A receiver declining a file we offered (#1086). Response `event.type`
    // is raw-case (the library uppercases request types, not response types).
    if (String(event.type).toUpperCase() === 'DCC' && this.conn.dcc.handleDccRejectSend(event))
      return;
    if (isRpe2eCtcp(event)) return;
    // A standard CTCP reply (VERSION/PING/TIME/…): someone answered a query
    // we sent.
    this.handleInboundCtcpReply(event);
  }

  // Inbound CTCP request (a peer probed us over PRIVMSG, e.g. VERSION/PING).
  // ACTION never reaches here — irc-framework emits it as an 'action' message.
  onCtcpRequest(event: Record<string, unknown>): void {
    if (isRpe2eCtcp(event)) return;
    this.handleInboundCtcpRequest(event);
  }

  // --- CTCP (#263) -----------------------------------------------------------

  // Map key for an outstanding outbound CTCP request, so its reply routes back
  // to the buffer it was issued from.
  private ctcpKey(nick: string, type: string): string {
    return `${nick.toLowerCase()} ${type.toUpperCase()}`;
  }

  ctcpPeerKey(event: Record<string, unknown>): string {
    const ident = (event.ident as string) || '';
    const host = (event.hostname as string) || '';
    const nick = (event.nick as string) || '';
    return (ident && host ? `${ident}@${host}` : nick).toLowerCase();
  }

  // The user's CTCP auto-reply preferences (settings registry, per-user). Read
  // fresh per inbound request — they're rare + rate-limited, so a /set takes
  // effect immediately with no cache to invalidate. A missing key resolves to
  // the registry default (all on), so out of the box behavior is unchanged.
  private ctcpReplyConfig(): CtcpReplyConfig {
    // One settings read for the whole cluster (not one per key) — this runs on
    // every inbound probe.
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

  // Live values for the `${...}` placeholders a CTCP reply template can use.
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
    // Backstop: evict the OLDEST keys (Map preserves insertion order) rather than
    // flushing everything, so a burst past the cap doesn't lose ALL routing.
    while (this.ctcpOutstanding.size > CTCP_OUTSTANDING_MAX_KEYS) {
      const oldest = this.ctcpOutstanding.keys().next().value;
      if (oldest === undefined) break;
      this.ctcpOutstanding.delete(oldest);
    }
  }

  // A CTCP status line (request probe, reply, or outbound echo). Transient
  // status like /help output — never persisted (NON_PERSISTED_TYPES).
  surfaceCtcp(target: string, text: string): void {
    this.conn.publishEphemeral({ type: 'ctcp', level: 'info', target, text });
  }

  // Where an outcome for a /ctcp issued in `issuingTarget` can actually be
  // shown. The buffer may have been closed since the request went out, and
  // wsHub drops an ephemeral event aimed at a closed buffer — so the exchange
  // would end in silence rather than in the server buffer.
  private ctcpIssuingBuffer(issuingTarget: string): string {
    return isBufferClosed(this.conn.network.user_id, this.conn.network.id, issuingTarget)
      ? this.conn.serverTarget()
      : issuingTarget;
  }

  // The buffer a FAILED /ctcp to `nick` belongs in — the one it was issued from,
  // the same place its echo and its reply go (#821). Returns null when no
  // request to that nick is outstanding, which is what keeps this off every
  // unrelated 401.
  //
  // ⚠ CONSUMES the entry, on the "one command, one bounce" discipline
  // takeCommandIntent had to learn in #815: a spent CTCP left lying around is
  // exactly the shape that lies in wait and claims a later unrelated failure.
  //
  // ⚠ ctcpOutstanding is keyed by nick AND type, but a 401 names only the nick,
  // so this scans every type for that nick and takes the OLDEST outstanding
  // request. Each CTCP is its own PRIVMSG and draws its own numeric back, so
  // oldest-first pairs a burst of failures with the requests in the order they
  // were sent — the same FIFO discipline handleInboundCtcpReply uses per type.
  // Follow a renamed peer, so a request we sent to their old nick still matches
  // the reply that comes back from the new one — and so a failure naming them
  // still finds the buffer it was issued from.
  //
  // ⚠ Keys are `<nick-lc> <TYPE>`, not the bare nick. The re-key this replaces
  // read `ctcpOutstanding.get(oldNick)`, a key that cannot exist, so the queue
  // never followed a rename at all. A rename ONTO a nick we already have
  // requests out to merges rather than clobbers, re-sorted by move sequence so
  // the FIFO pairing both consumers rely on still holds.
  rekeyCtcpOutstanding(oldNick: string, newNick: string): void {
    const oldLower = oldNick.toLowerCase();
    const newLower = newNick.toLowerCase();
    if (oldLower === newLower) return;
    // Collected before mutating: the loop below both deletes and inserts keys,
    // and a Map iterator walks entries added mid-iteration.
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

  //
  // `newerMoveSeq` is the move sequence of a non-send move on this nick (a
  // /whois), which the lastUserSendAt gate above is blind to. A request
  // sequenced before it is no longer the user's last move, so it must not claim
  // this numeric — see the 401 bucket. Per-entry rather than a blanket refusal:
  // with two requests outstanding and the whois between them, the NEWER one is
  // still the answer, whether or not they share a type.
  //
  // Null from the send-rejection path on purpose: a 531/404/477 answers a
  // SEND, and the only sends lastNickIntent knows are /raw PRIVMSG lines.
  // Weighing a /whois there would skip a refused /ctcp into the recentUserSend
  // bucket beneath it, which conjures a DM for the failure — the #817 anti-goal.
  //
  // Known and unchanged: takeCommandIntent consumes the whois with the FIRST
  // numeric, so when the server answers both commands (bob is gone and the
  // whois lands inside the PRIVMSG's round trip) the rule swaps them — the
  // request's own 401 falls through, and the whois's is presented as the
  // request's. Both lines show; the buffers are transposed.
  takeCtcpIssuer(nick: string, newerMoveSeq: number | null = null): string | null {
    const now = Date.now();
    this.pruneCtcpOutstanding(now);
    const lower = nick.toLowerCase();
    // ⚠ Claim only while the CTCP is still the user's LAST move on this target
    // — the #434 rule, and for the same reason it had to be learned there: a
    // nick's failure numeric is ambiguous the moment you do two things with the
    // nick. sendCtcpRequest records a NON-conversational send, and say / action /
    // notice / multiline overwrite that with a conversational one, so this reads
    // "the last thing sent here was a probe, not a message". Without it a real
    // /msg to a nick who quit mid-probe would have its 401 pulled into the CTCP's
    // buffer as transient status, losing the persisted row #817 puts in the query
    // — and a plain message refused in a channel we'd CTCP'd would lose the
    // inline error #283 puts there.
    const lastSend = this.conn.lastUserSendAt.get(lower);
    if (!lastSend || lastSend.conversational) return null;
    // ⚠ And only inside the SEND window, not the 60s reply TTL. A reply may
    // legitimately be slow; a refusal comes back on the same round trip, so a
    // numeric arriving a minute later is not this request's answer. The entry
    // lives longer than the claim on purpose: a peer that silently ignores an
    // unsupported type leaves one sitting there, and it must stop being able to
    // catch an unrelated failure long before it stops being able to catch a reply.
    if (now - lastSend.at > SEND_REJECTION_ATTRIBUTION_MS) return null;
    let bestKey: string | null = null;
    let bestIndex = -1;
    let bestSeq = Infinity;
    for (const [key, queue] of this.ctcpOutstanding) {
      // Keys are `<nick-lc> <TYPE>`; sendCtcpRequest guarantees the type is a
      // single token, so the last space splits them unambiguously.
      if (key.slice(0, key.lastIndexOf(' ')) !== lower) continue;
      // Each queue is oldest-first. Its candidate is the first entry still
      // inside the send window and not outranked. The ones before it stay put:
      // past the window or outranked, each can still catch its own late reply,
      // which handleInboundCtcpReply pairs from the head.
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

  // Route an INCOMING CTCP status line (a probe, or an unsolicited reply) per
  // the user's ctcp.msgbuffer setting — WeeChat's irc.msgbuffer.ctcp:
  //   server  → this network's server buffer (default)
  //   system  → the durable app-wide system buffer (persists, like other logs)
  //   private → the DM with the sender, or the channel for a channel CTCP
  // (A reply to a /ctcp the USER sent is routed to its issuing buffer by the
  // caller, not here — this governs unsolicited CTCP only.)
  routeCtcpStatus(event: Record<string, unknown>, text: string): void {
    const mode = effectiveSetting(this.conn.network.user_id, 'ctcp.msgbuffer');
    if (mode === 'system') {
      this.conn.logNet(text);
      return;
    }
    if (mode === 'private') {
      const evTarget = (event.target as string) || '';
      if (isChannelTarget(evTarget)) {
        this.surfaceCtcp(evTarget, text);
        return;
      }
      const nick = (event.nick as string) || '';
      this.surfaceCtcp(nick || this.conn.serverTarget(), text);
      return;
    }
    this.surfaceCtcp(this.conn.serverTarget(), text); // 'server' (default)
  }

  // Auto-answer an inbound CTCP request (VERSION/PING/TIME/CLIENTINFO/SOURCE)
  // and show the user they were probed. Self-echoes ignored; rate-limited
  // per-peer so a flood from one nick can't spew NOTICEs, spam the buffer, or
  // starve replies to other peers.
  handleInboundCtcpRequest(event: Record<string, unknown>): void {
    if (this.conn.disposed) return;
    const nick = event.nick as string | undefined;
    // Our own outbound CTCP echoed back by an echo-message server — not a probe.
    if (!nick || this.conn.isSelfNick(nick)) return;
    const { type, args } = parseCtcp(String(event.message ?? ''));
    // Parse + validate BEFORE the rate-limit check so a malformed/empty CTCP
    // can't burn a peer's budget and suppress its legitimate probes.
    if (!type) return;
    // Who answers a type Lurker can answer was decided in the raw listener,
    // before any bouncer client's relay passed the request on. A batched
    // request's decision waited for irc-framework to run its line at the
    // batch's end. Only a request that came through no raw line is decided
    // here, so the peer's allowance goes once.
    const answerer = isAnswerableCtcp(type)
      ? (this.conn.ctcpAnswerer ??
        this.takeBatchedCtcpAnswerer(event) ??
        this.ctcpAnswererFor(type, event))
      : null;
    if (answerer === 'nobody') return;
    // DCC rides CTCP but is never an auto-reply type. When DCC is enabled for
    // this user, hand the offer to the download manager instead of the generic
    // probe path; when disabled, fall through so it surfaces as an ordinary
    // unsupported CTCP ("requested CTCP DCC (no reply)"), unchanged from today.
    //
    // ⚠⚠ Ahead of the shared incoming-CTCP limiter, and with a bucket of its
    // own. That limiter exists to stop us ANSWERING a VERSION/PING storm, and
    // its budget is 3 per minute per peer followed by a five-minute silent
    // backoff — fine for noise nobody asked for, ruinous for a DCC offer, which
    // is a user-facing action the peer will naturally retry while getting their
    // own client configured. Sharing the bucket meant a fourth `/dcc chat` in a
    // minute vanished with no trace on either side, which is exactly how it
    // presented in QA.
    const dcc = type === 'DCC' ? parseDcc(args) : null;
    // Someone whose DMs the user hides can't offer them anything: no offer row,
    // no line in their DM (which would open one), no toast. irssi drops DCC
    // requests from an ignored nick the same way (ignore_check at MSGLEVEL_DCC).
    // Unsolicited only — an answer to something we started, or a bot's SEND
    // for a pack the user asked it for, is something the user asked for.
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
      // Say why, rather than letting it fall through to the generic
      // "requested CTCP DCC (no reply)". Only reached when DCC is otherwise
      // enabled for this user, so nobody who never had DCC sees a new line.
      if (this.conn.dcc.dccBlockedByProxy()) {
        this.conn.publish({
          type: 'error',
          target: this.conn.serverTarget(),
          text: `Ignored a DCC offer from ${nick}: DCC does not go through this network's proxy, and accepting it would connect directly from this server.`,
        });
        return;
      }
      // Still bounded — a DCC offer flood is a real nuisance vector — but on its
      // own key, and NEVER silently: a dropped offer the user can't see is
      // indistinguishable from a broken feature. Not an answer to something we
      // started (a RESUME, a passive reply, an ACCEPT): those are handshakes
      // the user asked for, and a few sends to one peer would use up the bucket.
      if (
        !this.conn.dcc.answersOurDcc(nick, dcc) &&
        !this.ctcpLimiter.allowIncoming(`dcc:${this.ctcpPeerKey(event)}`)
      ) {
        this.conn.dcc.warnDccFlood(nick, event);
        return;
      }
      // DCC handling (parse + DB writes + socket setup) must never throw out of
      // the CTCP event path and disrupt the connection.
      try {
        this.conn.dcc.handleInboundDccRequest(nick, dcc, event);
      } catch (e) {
        // ⚠ Swallowed so a malformed offer can't kill the connection, but say
        // SOMETHING — a bare catch here made a bug in the DCC path look
        // identical to the offer never arriving.
        this.routeCtcpStatus(
          event,
          `Couldn't handle a DCC request from ${nick}: ${(e as Error)?.message || e}`,
        );
      }
      return;
    }
    // Nothing for a sender the user ignores, a type Lurker has no answer for
    // included: no line saying they asked (#430). An answerable one was turned
    // away where its answerer was chosen. After DCC, which has its own rule.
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

  // Who answers a server line's CTCP request, for the raw listener: null for a
  // line that isn't a request Lurker could answer, and for our own.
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

  // Whether a server line is a CTCP request from a sender the user ignores
  // (ctcpFromIgnored). Not an ACTION, which is a message, nor DCC, which has
  // its own rule (dccSenderIgnored).
  ctcpLineFromIgnored(msg: { nick?: string; params?: string[] }): boolean {
    const ctcp = ctcpInText(String(msg.params?.[1] ?? ''));
    if (!ctcp?.type || !msg.nick || this.conn.isSelfNick(msg.nick)) return false;
    const type = ctcp.type.toUpperCase();
    if (type === 'ACTION' || type === 'DCC') return false;
    return this.ctcpSenderIgnored(msg.nick, msg);
  }

  // Who answers a CTCP request of `type` from this peer (#932), or null for a
  // type Lurker has no answer for. One side answers, as in ZNC
  // (IRCSock.cpp:550):
  // - nobody, for a peer the user ignores (#430), which also keeps the request
  //   from the attached clients, who would answer it;
  // - nobody, once the peer is over its limit;
  // - Lurker, once the user changed that type's reply or turned replies off;
  // - the IRC clients attached through the bouncer, while one counts as the
  //   user on this network;
  // - Lurker, otherwise.
  // Each call takes one of the peer's allowance.
  private ctcpAnswererFor(type: string, peer: Record<string, unknown>): CtcpAnswerer | null {
    if (!isAnswerableCtcp(type)) return null;
    // Before the allowance: requests nobody answered must not leave the peer
    // in backoff for when the rule comes off.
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

  // The raw listener's decision for a CTCP request inside a batch, which
  // irc-framework runs only when the batch ends (batchedCtcpAnswerers).
  private takeBatchedCtcpAnswerer(event: Record<string, unknown>): CtcpAnswerer | null {
    const ref = (event.tags as Record<string, string> | undefined)?.batch;
    const queue = ref ? this.batchedCtcpAnswerers.get(ref) : undefined;
    if (!ref || !queue) return null;
    const answerer = queue.shift() ?? null;
    if (queue.length === 0) this.batchedCtcpAnswerers.delete(ref);
    return answerer;
  }

  // Whether the user's ignores cover CTCP from this sender (#430): what Lurker
  // would send them on its own (the answer to a CTCP request, a FiSH key
  // exchange), and the line saying they asked. A rule at CTCPS or ALL does, as
  // irssi's CTCPS level stops its replies, and `-except` lifts it like any
  // other. Without this an ignored nick still drew a NOTICE with our client
  // version and clock, and a line in the server buffer, for every CTCP it cared
  // to send: rate-limited, which is not the same as ignored.
  //
  // Judged where it was sent: a channel rule covers a CTCP to that channel
  // (to its ops included, `@#chan`), and one sent to us is judged as their DM.
  // `event` is irc-framework's, or the raw line's own fields (`params`) where
  // the raw listener asks; `sentTo` overrides both for a handshake, which comes
  // to our nick and names its channel inside.
  ctcpSenderIgnored(nick: string, event: Record<string, unknown>, sentTo?: string): boolean {
    const params = Array.isArray(event.params) ? (event.params as unknown[]) : [];
    const to = sentTo ?? String(event.target ?? params[0] ?? '');
    // Without the CTCP framing a raw line still wears.
    let text = String(event.message ?? params[1] ?? '');
    if (text.startsWith('\x01')) text = text.slice(1);
    if (text.endsWith('\x01')) text = text.slice(0, -1);
    // The innermost reading: `+#room` is #room's voiced, and one verdict has
    // to stand for it. Any reading would let a rule for the unlikely channel
    // `+#room` override an -except written for #room.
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

  // Surface an inbound CTCP reply (a peer answered a query we sent), routed back
  // to the buffer the /ctcp was issued from. A SOLICITED reply (matches an
  // outstanding request) always shows; an UNSOLICITED one is rate-limited
  // per-peer so a NOTICE flood can't spam the buffer.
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
    const pending = queue?.shift(); // FIFO: the oldest matching query
    if (queue && queue.length === 0) this.ctcpOutstanding.delete(key);
    const line = formatCtcpReplyLine(nick, type, args, now);
    if (pending) {
      // Solicited: route back to the buffer the /ctcp was issued from (server
      // buffer if it has since been closed — a wsHub guard would otherwise drop
      // an ephemeral event to a closed buffer). ctcp.msgbuffer governs only
      // UNSOLICITED CTCP, never a reply the user explicitly asked for.
      this.surfaceCtcp(this.ctcpIssuingBuffer(pending.issuingTarget), line);
      return;
    }
    // Unsolicited reply: nothing from a sender the user ignores (#430), then
    // rate-limit per-peer and route per ctcp.msgbuffer.
    if (this.ctcpSenderIgnored(nick, event)) return;
    if (!this.ctcpLimiter.allowIncoming(this.ctcpPeerKey(event))) return;
    this.routeCtcpStatus(event, line);
  }

  // Send an outbound CTCP request (/ctcp, /ping). `issuingTarget` is the buffer
  // the command was typed in: the local echo lands there and the reply routes
  // back to it. A bare PING gets an epoch-ms payload so the reply yields a
  // round-trip latency.
  // A CTCP request line as irc-framework's ctcpRequest builds it, through the
  // outbound queue (#1149). `live` is asked when the line's turn comes: an
  // offer withdrawn while it waited sends nothing.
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
    // A CTCP type is a single token on the wire — parseCtcp splits the inbound
    // side at the first space. Only the web client's own /ctcp guarantees that
    // shape; iOS and MCP hand us whatever was typed, and a type of "PING FOO"
    // used to build the key `bob PING FOO`, which no lookup could ever match —
    // silently costing the reply AND the failure their routing. Split it the
    // same way the receiving side does, so the extra words become args rather
    // than being dropped.
    const trimmedType = type.trim();
    const sp = trimmedType.indexOf(' ');
    const t = (sp === -1 ? trimmedType : trimmedType.slice(0, sp)).toUpperCase();
    const spilled = sp === -1 ? '' : trimmedType.slice(sp + 1).trim();
    let payload = [spilled, args.trim()].filter(Boolean).join(' ');
    // A bare PING's payload is the time it went, read back from the reply as
    // the round trip: made when the line goes (#1149).
    const built = t === 'PING' && !payload ? () => String(Date.now()) : payload || null;
    this.writeCtcp(target, t, built, {
      // Recorded as the request goes (#1149): its reply window and its place
      // among the user's moves on this nick are the wire's, not the queue's.
      onSent: () => {
        const sentAt = Date.now();
        const seq = ++this.conn.moveSeq;
        // Real enough for the rejection handler to surface a 531, but not a
        // conversation: the outcome belongs in `issuing`, not in a new query.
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

  // A batched request's answerer waits, in line order, for its handler.
  queueBatchedAnswerer(batchRef: string, answerer: CtcpAnswerer): void {
    let queue = this.batchedCtcpAnswerers.get(batchRef);
    if (!queue) {
      // Past the cap the oldest batch goes, most likely one the server never
      // ended. Its requests are decided again if they ever run.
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

  // Whether this peer may have another answer from us now.
  allowIncoming(event: Record<string, unknown>): boolean {
    return this.ctcpLimiter.allowIncoming(this.ctcpPeerKey(event));
  }
}
