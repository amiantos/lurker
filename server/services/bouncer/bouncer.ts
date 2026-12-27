// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Built-in IRC bouncer (ZNC- and soju-compatible): a TCP/TLS listener speaking
// the IRC server protocol, so an IRC client can attach to a user's connection.
//
// A login naming no network registers as a control connection (soju parity),
// unless the client lacks bouncer-networks and the account has exactly one
// network, which is attached (ZNC parity).
// Upstream lines are relayed raw and trimmed to each client's caps
// (bouncerClientFilter.ts), so Lurker ignore rules do not apply to live relay.
// A FiSH line is not raw: it is relayed as what it says (fishManager.relayLine).

import net from 'net';
import tls from 'tls';
import fs from 'fs';
import { StringDecoder } from 'node:string_decoder';
import ircManager from '../irc/ircManager.js';
import type { AwayChange, ReadMarkerMove } from '../irc/ircManager.js';
import type { IrcConnection } from '../irc/ircConnection.js';
import * as systemLog from '../systemLog.js';
import { findUserById, type User } from '../../db/users.js';
import { verifyBouncerLogin } from './bouncerLogin.js';
import { bouncerAuthThrottle } from '../../middleware/rateLimit.js';
import { getNetwork, listNetworksForUser, type Network } from '../../db/networks.js';
import { foldTargetFor } from '../../db/buffers.js';
import { readMarkerTime, newestIdAtOrBefore, findReplyParent } from '../../db/messages.js';
import { getReadState } from '../../db/bufferReads.js';
import { resolveBuffer, resolveBufferIdByNetwork } from '../../db/bufferResolve.js';
import { findReactionParent } from '../../db/reactions.js';
import { broadcastReadState, sendReaction } from '../ws/wsHub.js';
import { evaluatePresence, setPresenceSource } from '../presence.js';
import { setAttachedIrcClientCounter } from '../attachedIrcClients.js';
import { changedSettings } from '../settingsService.js';
import { CTCP_ANSWER_SETTINGS, ctcpAnsweredBySettings, ctcpVersionVia } from '../irc/ctcp.js';
import {
  getNetworkAwayState,
  isAwayRow,
  listNetworkAwayStates,
} from '../../db/networkAwayState.js';
import fishManager from '../fish/manager.js';
import { fishCommand, fishCommandArgs } from '../fish/commands.js';
import { APP_NAME, APP_VERSION } from '../../utils/userAgent.js';
import {
  loadOrCreateSelfSignedCert,
  certFingerprint,
  keyMatchesCert,
} from '../../utils/bouncerCert.js';
import { channelReadings, isChannelTarget, isDccChatTarget } from '../../../shared/channels.js';
import { stripFormatting } from '../textMatch.js';
import {
  bouncerBindHost,
  bouncerPort,
  bouncerTlsDisabled,
  setBouncerTlsState,
} from '../../utils/bouncerConfig.js';
import {
  ClientLineFilter,
  EXTENDED_MONITOR_CAPS,
  parseLine,
  restrictTags,
  withoutUpstreamFilehost,
} from './bouncerClientFilter.js';
import type { MonitorHolder } from '../irc/monitorList.js';
import { METADATA_CAP, isValidMetadataKey } from '../irc/ircMetadata.js';
import { reassembleMultiline, splitSay } from '../irc/messageSplit.js';
import { IRC_LINE_BYTES, MIN_TEXT_BUDGET } from '../../../shared/wireBudget.js';
import { CHANNEL_RENAME_CAP } from '../../../shared/channelRename.js';
import { isServicesNick } from '../../utils/servicesNick.js';
import type { ReplyClient } from '../irc/replyRouter.js';
import {
  SERVER_NAME,
  SUPPORTED_CAPS,
  PASSTHROUGH_CAPS,
  METADATA_LINE_RE,
  CAP_BOUNCER_NETWORKS,
  CAP_BOUNCER_NETWORKS_NOTIFY,
  CAP_CHATHISTORY,
  CAP_READ_MARKER,
  MAX_CHATHISTORY,
  SASL_MECHANISMS,
  capLsList,
  REGISTRATION_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_PING_AFTER_MS,
  HEARTBEAT_REAP_AFTER_MS,
  MAX_INPUT_BUFFER,
  CERT_RELOAD_INTERVAL_MS,
  MAX_SASL_RESPONSE,
} from './constants.js';
import {
  type ParsedClientLine,
  parseClientLine,
  rebuildLine,
  unmarshalLogin,
  parseBouncerCredentials,
} from './clientLine.js';
import {
  rewriteNumericTarget,
  SELF_NICK_HINT,
  RENAME_HINT,
  channelRename,
  selfNickChange,
  filterRelayLine,
  lineHead,
  DEFAULT_PREFIXES,
  memberPrefixSymbols,
  buildNamesLines,
  clampToBudget,
  withNetworkList,
} from './relayLines.js';
import {
  toIrcTime,
  serverTimeMs,
  filehostToken,
  UNSENT_ECHO_TTL_MS,
  isChannelName,
  escapeTagValue,
  clientTagMap,
  clientReplyMsgid,
  networkMsgid,
  type ReplayTags,
  replyTags,
  storedTags,
} from './lineTags.js';
import {
  bouncerNetworkState,
  networkAttrs,
  formatNetworkAttrs,
  networkAttrsUpdate,
} from './networkAttrs.js';

export {
  parseClientLine,
  rebuildLine,
  unmarshalLogin,
  parseBouncerCredentials,
} from './clientLine.js';
export {
  rewriteNumericTarget,
  channelRename,
  filterRelayLine,
  memberPrefixSymbols,
  buildNamesLines,
  clampToBudget,
  withNetworkList,
} from './relayLines.js';
export { isValidServerTime, escapeTagValue } from './lineTags.js';
export { bouncerNetworkState, buildNetworkAttrs } from './networkAttrs.js';
export { maxTotalPlaybackLines } from './playbackController.js';

export {
  isBouncerEnabled,
  bouncerPort,
  bouncerBindHost,
  bouncerPublicAddress,
  bouncerTerminatesTls,
  bouncerTlsInfo,
} from '../../utils/bouncerConfig.js';
import { PlaybackController, type PlaybackHost } from './playbackController.js';

// Throttled addresses are refused before scrypt runs (#1039).
function throttledMessage(ip: string): string | null {
  const retryAfter = bouncerAuthThrottle.retryAfter(ip);
  if (retryAfter === null) return null;
  const minutes = Math.ceil(retryAfter / 60);
  return `Too many failed logins — try again in ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

// Test-only.
export function resetAuthThrottle(): void {
  bouncerAuthThrottle.clear();
}

export { isServicesNick };

const sessions = new Set<BouncerSession>();
const registry = new Map<string, Set<BouncerSession>>();

function registryKey(userId: number, networkId: number): string {
  return `${userId}:${networkId}`;
}

function attachToRegistry(session: BouncerSession): void {
  const key = registryKey(session.userId, session.networkId);
  let set = registry.get(key);
  if (!set) {
    set = new Set();
    registry.set(key, set);
  }
  set.add(session);
}

function detachFromRegistry(session: BouncerSession): void {
  const key = registryKey(session.userId, session.networkId);
  const set = registry.get(key);
  if (!set) return;
  set.delete(session);
  if (set.size === 0) registry.delete(key);
}

export function attachedSessionCount(userId?: number, networkId?: number): number {
  if (userId == null) return sessions.size;
  if (networkId == null) {
    let n = 0;
    for (const s of sessions) if (s.userId === userId && s.isRegistered()) n += 1;
    return n;
  }
  return registry.get(registryKey(userId, networkId))?.size ?? 0;
}

class BouncerSession implements MonitorHolder, ReplyClient {
  readonly caps = new Set<string>();
  // Folded nick → the nick as the client sent it. Merged into the network's one
  // MONITOR list (monitorList.ts), as in soju.
  private readonly monitored = new Map<string, string>();
  // Folded channels whose NAMES the attach burst held back until the connection
  // has heard them (onNamesHeard).
  private readonly namesPending = new Set<string>();
  // Folded channels this client was sent a JOIN for. An engine re-attach replays
  // every JOIN; only those not in here reach the client.
  private readonly joinsSent = new Set<string>();
  // Set by the attach burst or any live line. The rest of an engine re-attach's
  // replay (LUSERS, MOTD) reaches only a client without it.
  private welcomed = false;
  // SUPPORTED_CAPS plus the pass-through caps that apply (updateSupportedCaps).
  private readonly availableCaps = new Set<string>(SUPPORTED_CAPS);
  // Highest CAP LS version the client sent.
  private capVersion = 301;
  userId = 0;
  // null when authenticated by password.
  apiTokenId: number | null = null;
  networkId = 0;
  lastActivityAt = Date.now();

  private readonly socket: net.Socket;
  private readonly remoteIp: string;
  private buf = '';
  // A multi-byte UTF-8 character can be split across TCP segments.
  private readonly decoder = new StringDecoder('utf8');
  private readonly clientFilter: ClientLineFilter;
  private capNegotiating = false;
  // saslBuffer accumulates base64 payloads that arrive in 400-byte chunks.
  // saslNetwork is consumed at CAP END.
  private saslMechanism: string | null = null;
  private saslBuffer = '';
  private saslAuthenticated = false;
  private saslNetwork: string | null = null;
  private passRaw: string | null = null;
  private clientNick: string | null = null;
  private clientUser: string | null = null;
  private registered = false;
  private closed = false;
  private conn: IrcConnection | null = null;
  private network: Network | null = null;
  // Registered without binding a network (no conn/networkId): can only
  // enumerate and manage networks via BOUNCER.
  private isControl = false;
  // AWAY sent before registration (draft/pre-away). null for none, '' for a
  // bare AWAY.
  private pendingAway: string | null = null;
  // A pre-registration AWAY was already answered with 305/306, so the attach
  // burst doesn't repeat it.
  private awayAnswered = false;
  // The client said `AWAY *`: it doesn't count as the user being present
  // (presence.ts).
  private notPresent = false;
  // The last 305 (false) or 306 (true) sent. A control connection is away when
  // every network is (allNetworksAway), which a network added or deleted can
  // change as well as an away, so it is reconciled against this.
  private reportedAway = false;
  // Pre-registration `BOUNCER BIND <id>`. Takes precedence over a network name
  // in the username.
  private boundNetId: number | null = null;
  private batchSeq = 0;
  // The bound network's state last sent to this client in a notice.
  private noticedState: string | null = null;
  // The reason sent with it; a new reason for the same state is sent again.
  private noticedError = '';
  // Attributes last sent to this client per network. Notifications are diffs
  // against this.
  private networksSent = new Map<number, Map<string, string>>();
  // Sends awaiting their self-echo, so a client without echo-message doesn't
  // get its own message back. Keyed per wire chunk; entries expire so a stale
  // key can't suppress an identical later message.
  private pendingEcho: Array<{ key: string; at: number; since: number }> = [];
  private onRawUpstream: ((event: { from_server: boolean; line: string }) => void) | null = null;
  // draft/metadata-2 keys this client subscribed to (#607), merged into the
  // network's one list through IrcConnection.addMetadataKeys.
  private readonly metadataSubs = new Set<string>();
  private metadataBatchSeq = 0;
  private onUpstreamCaps: (() => void) | null = null;
  private onUpstreamMetadata: ((change: Record<string, unknown>) => void) | null = null;
  // The upstream registering again under an attached client (#1202). Armed by
  // its 001, consumed at the end of that burst by sendRegistrationUpdate.
  private onUpstreamRegistered: (() => void) | null = null;
  private onUpstreamMotd: (() => void) | null = null;
  private burstPending = false;
  // The nick this client was last told is its own. The upstream's can differ:
  // a 433 fallback comes with no NICK line.
  private toldNick: string | null = null;
  private regTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(socket: net.Socket) {
    this.socket = socket;
    this.remoteIp = socket.remoteAddress || 'unknown';
    this.clientFilter = new ClientLineFilter({
      caps: this.caps,
      serverName: SERVER_NAME,
      nick: () => this.currentNick() || this.clientNick,
      prefixes: () => this.isupportPrefixes(),
      sharedChannels: (nick) => this.sharedChannels(nick),
      monitors: (nick) => this.monitored.has(nick.toLowerCase()),
    });
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', () => this.destroy());
    socket.on('close', () => this.destroy());
    this.regTimer = setTimeout(() => {
      this.closeWithError('Registration timeout');
    }, REGISTRATION_TIMEOUT_MS);
    this.regTimer.unref?.();
  }

  isRegistered(): boolean {
    return this.registered;
  }

  isControlSession(): boolean {
    return this.isControl;
  }

  // `relayedAt` marks a line the network sent.
  private write(line: string, relayedAt?: Date): void {
    if (this.closed) return;
    try {
      // A CR/LF/NUL in interpolated text would inject a second command.
      // eslint-disable-next-line no-control-regex
      const scrubbed = line.replace(/[\r\n\u0000]/g, ' ');
      // Single exit point: the client gets only what its caps allow (#926).
      for (const out of this.clientFilter.apply(scrubbed, relayedAt))
        this.socket.write(out + '\r\n');
    } catch {
      this.destroy();
    }
  }

  private numeric(code: string, params: string): void {
    const nick = this.currentNick() || this.clientNick || '*';
    this.write(`:${SERVER_NAME} ${code} ${nick} ${params}`);
  }

  // Text bytes that fit on one line after `:<server> NOTICE <nick> :`. 480 leaves
  // headroom for CRLF and prefix drift, as in buildNamesLines.
  private wireTextBudget(): number {
    const nick = this.currentNick() || this.clientNick || '*';
    return Math.max(64, 480 - Buffer.byteLength(`:${SERVER_NAME} NOTICE ${nick} :`));
  }

  private notice(text: string): void {
    const nick = this.currentNick() || this.clientNick || '*';
    // Server-supplied text (a ban reason) can pass 512 bytes, which a client
    // truncates or drops.
    this.write(`:${SERVER_NAME} NOTICE ${nick} :${clampToBudget(text, this.wireTextBudget())}`);
  }

  private isOwnNick(nick: string): boolean {
    const own = this.currentNick();
    return !!own && foldTargetFor(this.networkId, nick) === foldTargetFor(this.networkId, own);
  }

  private currentNick(): string | null {
    return this.conn?.currentNick || null;
  }

  private selfPrefix(): string {
    const nick = this.currentNick() || this.clientNick || '*';
    const user = this.conn?.client.user?.username || 'lurker';
    const host = this.conn?.client.user?.host || SERVER_NAME;
    return `${nick}!${user}@${host}`;
  }

  private isReflectedSelfLine(line: string): boolean {
    const selfNick = this.currentNick();
    if (!selfNick) return false;
    let s = line;
    if (s.startsWith('@')) {
      const sp = s.indexOf(' ');
      if (sp === -1) return false;
      s = s.slice(sp + 1);
    }
    if (!s.startsWith(':')) return false;
    const sp = s.indexOf(' ');
    if (sp === -1) return false;
    const nick = s.slice(1, sp).split('!')[0];
    if (nick.toLowerCase() !== selfNick.toLowerCase()) return false;
    const cmd = s
      .slice(sp + 1)
      .split(' ', 1)[0]
      .toUpperCase();
    return cmd === 'PRIVMSG' || cmd === 'NOTICE';
  }

  private onData(chunk: Buffer | string): void {
    this.lastActivityAt = Date.now();
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (this.buf.length > MAX_INPUT_BUFFER) {
      this.closeWithError('Input buffer exceeded');
      return;
    }
    let idx: number;
    while (!this.closed && (idx = this.buf.indexOf('\n')) !== -1) {
      const raw = this.buf.slice(0, idx).replace(/\r$/, '');
      this.buf = this.buf.slice(idx + 1);
      if (!raw) continue;
      try {
        this.onLine(raw);
      } catch (e) {
        console.warn('[bouncer] error handling line:', (e as Error)?.message || e);
      }
    }
  }

  private onLine(raw: string): void {
    const parsed = parseClientLine(raw);
    if (!parsed) return;
    if (!this.registered) this.handlePreRegistration(parsed);
    else this.handleCommand(parsed);
  }

  private handlePreRegistration(msg: ParsedClientLine): void {
    switch (msg.command) {
      case 'CAP':
        this.handleCap(msg);
        break;
      case 'PASS':
        this.passRaw = msg.params[0] ?? '';
        break;
      case 'NICK':
        if (msg.params[0]) this.clientNick = msg.params[0];
        break;
      case 'USER':
        if (msg.params[0]) this.clientUser = msg.params[0];
        break;
      case 'AUTHENTICATE':
        this.handleSasl(msg);
        break;
      case 'BOUNCER':
        this.handleBouncerPreReg(msg);
        break;
      case 'AWAY':
        // draft/pre-away, accepted without the cap as soju does: goguma sends
        // it ahead of CAP END.
        this.handleAway(msg);
        break;
      case 'PING':
        // Strict clients treat a missing PONG during registration as a ping
        // timeout.
        this.write(`:${SERVER_NAME} PONG ${SERVER_NAME} :${msg.params[0] ?? ''}`);
        break;
      case 'QUIT':
        this.destroy();
        return;
      default:
        this.write(`:${SERVER_NAME} 451 * :You have not registered`);
        break;
    }
    this.maybeFinishRegistration();
  }

  private handleCap(msg: ParsedClientLine): void {
    const sub = (msg.params[0] || '').toUpperCase();
    const nick = this.currentNick() || this.clientNick || '*';
    switch (sub) {
      case 'LS': {
        if (!this.registered) this.capNegotiating = true;
        // 302 advertises cap values; a bare LS is 301.
        const version = Number(msg.params[1]);
        const capVersion = Number.isFinite(version) && version >= 302 ? 302 : 301;
        this.capVersion = Math.max(this.capVersion, capVersion);
        if (capVersion >= 302) {
          // The network isn't known before registration, so a 302 client is
          // shown the pass-through caps and binding withdraws the missing ones
          // with CAP DEL (soju parity). 302 implies cap-notify, which carries it.
          if (!this.registered) for (const cap of PASSTHROUGH_CAPS) this.availableCaps.add(cap);
          this.caps.add('cap-notify');
        }
        this.write(
          `:${SERVER_NAME} CAP ${nick} LS :${capLsList(this.availableCaps, capVersion, (cap) =>
            this.networkCapValue(cap),
          )}`,
        );
        break;
      }
      case 'LIST':
        this.write(`:${SERVER_NAME} CAP ${nick} LIST :${[...this.caps].join(' ')}`);
        break;
      case 'REQ': {
        if (!this.registered) this.capNegotiating = true;
        const requested = (msg.params[1] || '')
          .split(' ')
          .map((c) => c.trim())
          .filter(Boolean);
        const supported = requested.every((c) => this.availableCaps.has(c.replace(/^-/, '')));
        // cap-notify can't be turned off once CAP LS 302 has turned it on.
        const dropsCapNotify = this.capVersion >= 302 && requested.includes('-cap-notify');
        if (!supported || dropsCapNotify || requested.length === 0) {
          this.write(`:${SERVER_NAME} CAP ${nick} NAK :${requested.join(' ')}`);
          break;
        }
        for (const cap of requested) {
          if (cap.startsWith('-')) this.caps.delete(cap.slice(1));
          else this.caps.add(cap);
        }
        // Dropping batch abandons every open batch, even if batch is requested
        // again before one ends.
        if (requested.includes('-batch')) this.clientFilter.forgetSentBatches();
        this.write(`:${SERVER_NAME} CAP ${nick} ACK :${requested.join(' ')}`);
        break;
      }
      case 'END':
        this.capNegotiating = false;
        break;
      default:
        this.write(`:${SERVER_NAME} 410 ${nick} ${sub || '*'} :Invalid CAP command`);
        break;
    }
  }

  // soju's updateSupportedCaps: pass-through caps follow the bound network. A cap
  // the network lacks leaves both sets, or the client would wait for lines that
  // never come. `nick` is the one the client knows itself by at that moment.
  private updateSupportedCaps(nick: string): void {
    const upstream = new Set<string>(
      !this.isControl && this.conn?.state === 'connected'
        ? (this.conn.client.network?.cap?.enabled ?? [])
        : [],
    );
    const added: string[] = [];
    const removed: string[] = [];
    const networkHas = (cap: string) =>
      EXTENDED_MONITOR_CAPS.includes(cap)
        ? EXTENDED_MONITOR_CAPS.some((name) => upstream.has(name))
        : upstream.has(cap);
    for (const cap of PASSTHROUGH_CAPS) {
      if (networkHas(cap) && !this.availableCaps.has(cap)) {
        this.availableCaps.add(cap);
        added.push(cap);
      } else if (!networkHas(cap) && this.availableCaps.has(cap)) {
        this.availableCaps.delete(cap);
        this.caps.delete(cap);
        removed.push(cap);
      }
    }
    if (!this.caps.has('cap-notify')) return;
    if (added.length > 0) this.write(`:${SERVER_NAME} CAP ${nick} NEW :${added.join(' ')}`);
    if (removed.length > 0) this.write(`:${SERVER_NAME} CAP ${nick} DEL :${removed.join(' ')}`);
  }

  // Success stashes the user and network; the attach happens at CAP END.
  private handleSasl(msg: ParsedClientLine): void {
    const nick = this.clientNick || '*';
    const arg = msg.params[0] ?? '';
    if (!this.caps.has('sasl')) {
      this.write(`:${SERVER_NAME} 904 ${nick} :You must request the sasl capability first`);
      return;
    }
    if (this.saslMechanism === null) {
      const mech = arg.toUpperCase();
      if (!SASL_MECHANISMS.includes(mech)) {
        this.write(
          `:${SERVER_NAME} 908 ${nick} ${SASL_MECHANISMS.join(',')} :are available SASL mechanisms`,
        );
        this.write(`:${SERVER_NAME} 904 ${nick} :SASL authentication failed`);
        return;
      }
      this.saslMechanism = mech;
      this.saslBuffer = '';
      this.write('AUTHENTICATE +');
      return;
    }
    if (arg === '*') {
      this.saslMechanism = null;
      this.saslBuffer = '';
      this.write(`:${SERVER_NAME} 906 ${nick} :SASL authentication aborted`);
      return;
    }
    // The base64 response comes in 400-byte chunks; a shorter one, or a bare `+`, ends it.
    if (arg !== '+') {
      this.saslBuffer += arg;
      // MAX_INPUT_BUFFER caps one line; saslBuffer spans lines.
      if (this.saslBuffer.length > MAX_SASL_RESPONSE) {
        this.saslBuffer = '';
        this.saslMechanism = null;
        this.write(`:${SERVER_NAME} 904 ${nick} :SASL message too long`);
        return;
      }
      if (arg.length === 400) return;
    }
    const payload = this.saslBuffer;
    this.saslBuffer = '';
    this.saslMechanism = null;
    this.finishSaslPlain(payload, nick);
  }

  private finishSaslPlain(b64: string, nick: string): void {
    const fail = () => this.write(`:${SERVER_NAME} 904 ${nick} :SASL authentication failed`);
    const throttled = throttledMessage(this.remoteIp);
    if (throttled) {
      this.write(`:${SERVER_NAME} 904 ${nick} :${throttled}`);
      return;
    }
    // `authzid \0 authcid \0 passwd`; the login (and optional /network) rides
    // authcid, falling back to authzid.
    const parts = Buffer.from(b64, 'base64').toString('utf8').split('\u0000');
    const [authzid, authcid, passwd] = parts.length === 3 ? parts : ['', '', ''];
    const login = unmarshalLogin(authcid || authzid);
    if (parts.length !== 3 || !login.username || !passwd) {
      // Malformed responses count toward the per-IP throttle too.
      bouncerAuthThrottle.recordFailure(this.remoteIp);
      return fail();
    }
    const verified = verifyBouncerLogin(login.username, passwd);
    if (!verified) {
      bouncerAuthThrottle.recordFailure(this.remoteIp);
      return fail();
    }
    bouncerAuthThrottle.reset(this.remoteIp);
    const { user } = verified;
    // Before 903, so the client isn't told auth succeeded and then killed at CAP END.
    if (user.is_paused) {
      this.write(`:${SERVER_NAME} 904 ${nick} :Account is paused`);
      return;
    }
    // The session is the account's from here, not from CAP END: a pause, recovery,
    // deletion or token revocation in between closes it (#914).
    this.userId = user.id;
    this.apiTokenId = verified.apiTokenId;
    this.saslAuthenticated = true;
    this.saslNetwork = login.network;
    this.write(
      `:${SERVER_NAME} 900 ${nick} ${nick}!${user.username}@${SERVER_NAME} ${user.username} :You are now logged in as ${user.username}`,
    );
    this.write(`:${SERVER_NAME} 903 ${nick} :SASL authentication successful`);
  }

  private maybeFinishRegistration(): void {
    if (this.registered || this.closed) return;
    if (!this.clientNick || !this.clientUser || this.capNegotiating) return;
    this.authenticate();
  }

  private failRegistration(text: string): void {
    // Clients often hide the 464/ERROR lines, so the reason is logged server-side.
    console.warn(`[bouncer] registration failed from ${this.remoteIp}: ${text}`);
    this.write(`:${SERVER_NAME} 464 ${this.clientNick || '*'} :${text}`);
    this.closeWithError(text);
  }

  // Runs at CAP END or registration completion; without SASL, falls back to
  // ZNC-style PASS.
  private authenticate(): void {
    if (this.saslAuthenticated) {
      // The network selector rides the SASL authcid, falling back to the USER
      // field (`USER user/network …`).
      const networkSel = this.saslNetwork ?? unmarshalLogin(this.clientUser || '').network;
      this.completeAttach(this.userId, networkSel);
      return;
    }
    const throttled = throttledMessage(this.remoteIp);
    if (throttled) {
      this.closeWithError(throttled);
      return;
    }
    if (!this.passRaw) {
      this.failRegistration('Password required: PASS <username>[/<network>]:<password-or-token>');
      return;
    }
    const creds = parseBouncerCredentials(this.passRaw, this.clientUser);
    if (!creds) {
      this.failRegistration('Invalid credentials format: PASS <username>[/<network>]:<secret>');
      return;
    }
    const verified = verifyBouncerLogin(creds.username, creds.secret);
    if (!verified) {
      bouncerAuthThrottle.recordFailure(this.remoteIp);
      this.failRegistration('Invalid username or password/token');
      return;
    }
    bouncerAuthThrottle.reset(this.remoteIp);
    this.userId = verified.user.id;
    this.apiTokenId = verified.apiTokenId;
    this.completeAttach(verified.user.id, creds.network);
  }

  private clearRegTimer(): void {
    if (this.regTimer) {
      clearTimeout(this.regTimer);
      this.regTimer = null;
    }
  }

  // Network precedence: BIND id > username selector > capless single-network
  // default; none named means control mode. The account is re-read: a SASL login
  // may be a minute old (soju reads its live user at attach too).
  private completeAttach(userId: number, networkSel: string | null): void {
    const user = findUserById(userId);
    if (!user) {
      this.failRegistration('Account removed');
      return;
    }
    if (user.is_paused) {
      this.failRegistration('Account is paused');
      return;
    }
    // soju removed its multi-upstream `*` mode; rejected explicitly rather than
    // as an unknown network.
    if (networkSel === '*') {
      this.failRegistration(
        'Multi-upstream (*) attach is not supported — attach one network per connection',
      );
      return;
    }
    // A valid login could otherwise open unbounded connections. Bound and control
    // connections both count toward the per-account cap.
    if (attachedSessionCount(user.id) >= maxSessionsPerUser()) {
      this.failRegistration(
        `Too many bouncer connections for this account (max ${maxSessionsPerUser()})`,
      );
      return;
    }

    // Control (unbound) mode. soju parity: a client that named no network still
    // registers (Goguma's first run negotiates only sasl and names none). Exception:
    // the ZNC floor (one network, no bouncer-networks cap) auto-binds it, since
    // control mode carries no channel traffic and is no use to such a client.
    const hasSelector = this.boundNetId !== null || !!networkSel;
    const networks = listNetworksForUser(user.id);
    if (!hasSelector && (this.caps.has(CAP_BOUNCER_NETWORKS) || networks.length !== 1)) {
      this.registerControl(user, networks);
      return;
    }

    if (networks.length === 0) {
      this.failRegistration('No IRC networks configured — add one in the web UI first');
      return;
    }
    let network: Network | undefined;
    if (this.boundNetId !== null) {
      // BIND failures use the bouncer-networks FAIL vocabulary, not a 464.
      network = networks.find((n) => n.id === this.boundNetId);
      if (!network) {
        this.write(
          `:${SERVER_NAME} FAIL BOUNCER INVALID_NETID ${this.boundNetId} :Unknown network ID`,
        );
        this.closeWithError('Unknown network ID');
        return;
      }
    } else if (networkSel) {
      const sel = networkSel.toLowerCase();
      network = networks.find((n) => n.name.toLowerCase() === sel || String(n.id) === sel);
      if (!network) {
        this.failRegistration(
          withNetworkList(
            `Unknown network '${networkSel}' — available: `,
            networks.map((n) => n.name),
            this.wireTextBudget(),
          ),
        );
        return;
      }
    } else {
      // Selector-less and capless: the guard above leaves exactly one network.
      network = networks[0];
    }
    this.bindNetwork(user, network);
  }

  private bindNetwork(user: User, network: Network): void {
    // Attaching to a stopped or dead network (re)connects it, as ZNC does. The
    // restart is safe: this session has no listeners on the conn yet.
    // A restart supersedes the error recorded before it, but one the restart records
    // synchronously (proxy or certificate refusal) stands. Compared by seq: the text can repeat.
    const errorBefore = ircManager.connectionErrorSeqFor(user.id, network.id);
    let conn = ircManager.getConnection(user.id, network.id);
    let restarted = false;
    // Attaching to a down network is the user asking to connect: it ends an earlier
    // requested disconnect, so the next restart brings it back too (#1588).
    if (!conn || conn.state === 'disconnected') ircManager.connectAsked(user.id, network.id);
    if (!conn) {
      conn = ircManager.startNetwork(user.id, network.id);
      restarted = true;
    } else if (conn.state === 'disconnected') {
      conn = ircManager.restartNetwork(user.id, network.id, 'bouncer client attached');
      restarted = true;
    }
    const superseded = restarted ? errorBefore : 0;
    if (!conn) {
      this.failRegistration('Network is unavailable');
      return;
    }

    this.userId = user.id;
    this.networkId = network.id;
    this.network = network;
    this.conn = conn;
    this.noticedState = conn.state;
    this.noticedError = ircManager.connectionError(user.id, network.id) || '';
    this.registered = true;
    this.clearRegTimer();
    attachToRegistry(this);
    // Before the burst, so everything in it already follows the settled caps.
    this.updateSupportedCaps(this.clientNick || '*');
    // Before the burst too, so its 306 follows an AWAY sent before registration.
    this.applyPendingAway();
    this.sendAttachBurst(superseded);
    // An attached client is the user being here, unless it said `AWAY *`.
    evaluatePresence(this.userId);
    systemLog.log({
      userId: this.userId,
      scope: 'bouncer',
      fields: { networkId: this.networkId },
      text: `IRC client attached from ${this.remoteIp} (${attachedSessionCount(this.userId, this.networkId)} attached to ${network.name})`,
    });
  }

  // BIND needs the base cap, but either cap means the client can read the BOUNCER
  // NETWORK lines and needs no prose explanation.
  private knowsBouncerNetworks(): boolean {
    return this.caps.has(CAP_BOUNCER_NETWORKS) || this.caps.has(CAP_BOUNCER_NETWORKS_NOTIFY);
  }

  // A control connection lives only in the global `sessions` set; state
  // notifications reach it via the user-scoped fan-out in dispatchIrcEvent.
  private registerControl(user: User, networks: Network[]): void {
    this.userId = user.id;
    this.isControl = true;
    this.registered = true;
    this.clearRegTimer();
    this.updateSupportedCaps(this.clientNick || '*');
    this.applyPendingAway();
    this.sendControlBurst(user, networks);
    // For an operator debugging "it connects but shows nothing".
    const reason =
      networks.length === 0
        ? 'no networks configured'
        : this.caps.has(CAP_BOUNCER_NETWORKS)
          ? 'client picks a network itself'
          : `no network named, ${networks.length} available`;
    systemLog.log({
      userId: this.userId,
      scope: 'bouncer',
      text: `Bouncer control connection from ${this.remoteIp} (${reason})`,
    });
  }

  private sendAttachBurst(superseded = 0): void {
    const conn = this.conn!;
    const requested = this.clientNick || conn.currentNick || 'user';
    const liveNick = conn.currentNick || requested;

    // ZNC's welcome shape: numerics target the nick the client asked for, then a
    // NICK line moves it onto the real one. The network's own 001–005 are replayed
    // when available, for the real ISUPPORT tokens (CHANTYPES/PREFIX/NETWORK).
    if (conn.state === 'connected' && conn.registrationLines.length > 0) {
      for (const line of conn.registrationLines) this.replayBurstLine(line, requested);
    } else {
      this.writeWelcomeNumerics(requested);
    }
    if (requested !== liveNick) this.writeSelfNick(requested, liveNick);
    this.toldNick = liveNick;
    this.writeExtraIsupport(liveNick);
    this.write(`:${SERVER_NAME} 422 ${liveNick} :MOTD File is missing`);

    if (conn.state !== 'connected') {
      // soju also says why on attach (user.go:823). An error this attach's own
      // restart superseded is skipped: it would contradict the retry under way.
      const current = ircManager.connectionError(this.userId, this.networkId) || '';
      const stale = ircManager.connectionErrorSeqFor(this.userId, this.networkId) === superseded;
      const why = stale ? '' : current;
      this.notice(
        `Network '${this.network?.name}' is ${conn.state}; channels will appear once it registers.` +
          (why ? ` ${why}` : ''),
      );
    } else {
      this.sendJoinBurst();
      this.playback.sendPlayback();
    }

    // soju sends a -notify client the full list at registration, bound or control.
    if (this.caps.has(CAP_BOUNCER_NETWORKS_NOTIFY)) this.sendNetworkList();

    // An away network says so, as ZNC does on attach (IRCNetwork.cpp:708), but after
    // the channels: halloy keeps its own away state on each channel's member list.
    if (!this.awayAnswered && isAwayRow(getNetworkAwayState(this.networkId))) {
      this.sendAwayReply(true);
    }

    // Attached after playback so history and the live stream don't interleave.
    this.onRawUpstream = (event) => {
      if (this.closed || !event?.from_server || typeof event.line !== 'string') return;
      // A disposed connection acts on nothing its socket still delivers (#936);
      // owner and answerer below would read null and let a reply to Lurker through.
      if (conn.disposed) return;
      // An engine re-attach replays the registration burst, LUSERS, MOTD and a
      // JOIN per channel into the connection; what reaches this client is decided below.
      const replaying = !!conn.restoring;
      if (!replaying) this.welcomed = true;
      // A line of a batch open when the engine link dropped comes again with the
      // backlog (#1286); this client already got it.
      if (conn.lineKept) return;
      // A reply goes only to whoever asked for it (replyRouter.ts). The
      // connection's own raw listener runs first and sets the owner.
      const owner = conn.replyOwner;
      if (owner != null && owner !== 'unasked' && owner !== this) return;
      // A CTCP request Lurker answers, or nobody does, never reaches a client (#932).
      if (conn.ctcpAnswerer === 'lurker' || conn.ctcpAnswerer === 'nobody') return;
      // Nor one from an ignored sender (#430): a client would answer the FINGER
      // that Lurker has no reply for.
      if (conn.ctcpFromIgnored) return;
      // Some upstreams (Ergo always-on, chained bouncers, echo-message relays)
      // reflect own PRIVMSG/NOTICE back; dispatchIrcEvent already synthesizes the echo.
      if (this.isReflectedSelfLine(event.line)) return;
      // A line without server-time goes out with its stored row's time.
      const relayedAt = conn.lineArrivedAt ?? new Date();
      const monitorReplies = this.monitorRelay(event.line);
      if (monitorReplies) {
        for (const line of monitorReplies) this.write(line, relayedAt);
        return;
      }
      // An unasked metadata line goes only to clients subscribed to its key that
      // can see its target; a reply to this client's own query comes through whole.
      if (owner !== this && !this.wantsMetadataLine(event.line)) return;
      const filtered = filterRelayLine(event.line);
      if (!filtered) return;
      // FiSH (#1607): clients get the plaintext, never the key exchange Lurker
      // answers itself.
      const out = fishManager.relayLine(this.userId, this.networkId, filtered, (target, nick) =>
        isChannelTarget(target)
          ? target
          : (conn.statusTarget(target)?.channel ?? (this.isOwnNick(nick) ? target : nick)),
      );
      if (!out) return;
      // `out`, not event.line: irc-framework's raw line keeps its CRLF, which
      // would end up on the channel name.
      const joined = selfJoinChannel(out, this.currentNick());
      // Cheap test before parsing: almost no relayed line is a NICK.
      const renamed = SELF_NICK_HINT.test(out)
        ? selfNickChange(out, this.toldNick, this.networkId)
        : null;
      // A replayed line is relayed only if it's news: a JOIN for a channel not yet
      // sent (irssi rebuilds a channel on a second self-JOIN), a self-NICK off the
      // nick the client was told, or anything else when it hasn't had a welcome.
      // The replayed 001 carries the nick the socket registered with and the NICK
      // behind it the live one; a client that attached between the two was told the first.
      if (replaying) {
        const news = joined
          ? !this.joinsSent.has(foldTargetFor(this.networkId, joined))
          : renamed
            ? true
            : !this.welcomed;
        if (!news) return;
      }
      // Channel rename (#858). The connection's own raw listener ran first, so it
      // already has the new name.
      const moved = RENAME_HINT.test(` ${out}`) ? channelRename(out) : null;
      if (moved) {
        if (moved !== 'ignored') this.relayChannelRename(moved, out, relayedAt);
        return;
      }
      this.write(out, relayedAt);
      if (renamed) this.toldNick = renamed;
      // Left in the set, a later rename onto that name would be taken for a
      // channel the client already has open (relayChannelRename).
      const left = selfLeftChannel(out, this.currentNick());
      if (left) this.joinsSent.delete(foldTargetFor(this.networkId, left));
      // The network's own NAMES for a channel the burst held back.
      if (this.namesPending.size > 0) {
        const names = parseClientLine(out);
        if (names?.command === '366' && names.params[1]) {
          this.namesPending.delete(foldTargetFor(this.networkId, names.params[1]));
        }
      }
      if (joined) {
        this.joinsSent.add(foldTargetFor(this.networkId, joined));
        // A replayed JOIN brings no NAMES: the restore's NAMES replies are Lurker's.
        // They follow once the connection has them.
        if (replaying && conn.membersPending(joined)) {
          this.namesPending.add(foldTargetFor(this.networkId, joined));
        }
        // The spec wants MARKREAD after the JOIN and before the channel's 366.
        if (this.caps.has(CAP_READ_MARKER)) this.sendReadMarker(joined);
      }
    };
    // eventemitter3 has no listener-count cap.
    conn.client.on('raw', this.onRawUpstream);
    // Caps can change on a live connection: CAP NEW/DEL, or a REQ Lurker sends
    // after registration (#888).
    this.onUpstreamCaps = () => {
      if (!this.closed && !conn.disposed) this.updateSupportedCaps(this.currentNick() || '*');
    };
    conn.client.on('cap ack', this.onUpstreamCaps);
    conn.client.on('cap del', this.onUpstreamCaps);
    // Armed at the 001, sent at the end of the burst: 'connected' fires at the
    // 001, before any 005. A restore replays an old burst, not a new registration.
    this.onUpstreamRegistered = () => {
      if (!this.closed && !conn.disposed && !conn.restoring) this.burstPending = true;
    };
    this.onUpstreamMotd = () => {
      if (!this.burstPending) return;
      this.burstPending = false;
      if (!this.closed && !conn.disposed) this.sendRegistrationUpdate();
    };
    conn.client.on('registered', this.onUpstreamRegistered);
    conn.client.on('motd', this.onUpstreamMotd);
    // Attached between the 001 and the end of its burst: the 001 that would have
    // armed this is past.
    this.burstPending = conn.state === 'connected' && !conn.isupportComplete && !conn.restoring;
    // A metadata change that came as somebody else's reply (#607) went to its
    // asker alone; the other subscribers who can see the target get it here.
    this.onUpstreamMetadata = (change) => {
      const { owner } = change;
      const target = String(change.target ?? '');
      const key = String(change.key ?? '');
      const value = change.value == null ? null : String(change.value);
      if (this.closed || conn.disposed || owner === this || !target || !key) return;
      const line =
        value === null
          ? `:${SERVER_NAME} 766 * ${target} ${key} :Key deleted`
          : `:${SERVER_NAME} 761 * ${target} ${key} * :${value}`;
      if (this.wantsMetadataLine(line)) this.write(line);
    };
    conn.client.on('lurker metadata', this.onUpstreamMetadata);
  }

  // Tokens the upstream's 005 can't carry.
  private writeExtraIsupport(nick: string): void {
    const extraIsupport: string[] = [];
    if (this.caps.has(CAP_BOUNCER_NETWORKS)) extraIsupport.push(`BOUNCER_NETID=${this.networkId}`);
    if (this.caps.has(CAP_CHATHISTORY)) {
      extraIsupport.push(`CHATHISTORY=${MAX_CHATHISTORY}`, 'MSGREFTYPES=timestamp');
    }
    const filehost = filehostToken(this.userId);
    if (filehost) extraIsupport.push(filehost);
    if (extraIsupport.length > 0) {
      this.write(
        `:${SERVER_NAME} 005 ${nick} ${extraIsupport.join(' ')} :are supported by this server`,
      );
    }
  }

  // As ZNC does (IRCNetwork.cpp:677): the client's own hostmask, not the network's.
  private writeSelfNick(from: string, to: string): void {
    const user = this.conn?.client.user?.username || 'lurker';
    this.write(`:${from}!${user}@${SERVER_NAME} NICK :${to}`);
  }

  // The upstream registered again under this client (#1202). The relay drops
  // 001–005, so the new 004 and 005s are sent here, whole: a client replaces a
  // token it is told again. 004 goes first since the server name can differ
  // (#1503); 001–003 are not resent, as a second welcome reads as a second connect.
  // A 433 fallback during registration renames without a NICK line, so the
  // client is sent one first.
  private sendRegistrationUpdate(): void {
    const conn = this.conn!;
    const live = conn.currentNick;
    if (live && this.toldNick && live !== this.toldNick) {
      this.writeSelfNick(this.toldNick, live);
      this.toldNick = live;
    }
    const nick = this.toldNick || live || this.clientNick || '*';
    // Two passes: registrationLines is in arrival order, and a line the network
    // repeats is recorded again at the end.
    for (const numeric of ['004', '005']) {
      for (const line of conn.registrationLines) {
        if (parseClientLine(line)?.command === numeric) this.replayBurstLine(line, nick);
      }
    }
    this.writeExtraIsupport(nick);
  }

  // The saved tags are stale; like ZNC, the replay keeps at most `time` (#892).
  // The network's FILEHOST is dropped: clients upload with Lurker credentials.
  private replayBurstLine(line: string, nick: string): void {
    const tagged = restrictTags(line, (key) => key === 'time');
    const out = tagged && withoutUpstreamFilehost(tagged);
    if (out) this.write(rewriteNumericTarget(out, nick));
  }

  private writeWelcomeNumerics(nick: string): void {
    this.write(`:${SERVER_NAME} 001 ${nick} :Welcome to the ${APP_NAME} bouncer, ${nick}`);
    this.write(
      `:${SERVER_NAME} 002 ${nick} :Your host is ${SERVER_NAME}, running ${APP_NAME} ${APP_VERSION}`,
    );
    this.write(`:${SERVER_NAME} 003 ${nick} :This server was created for you`);
    this.write(`:${SERVER_NAME} 004 ${nick} ${SERVER_NAME} ${APP_NAME}-${APP_VERSION} o o`);
  }

  // A control connection binds no network. Omitting BOUNCER_NETID from ISUPPORT
  // is how a client detects control mode.
  private sendControlBurst(user: User, networks: Network[]): void {
    const nick = this.clientNick || 'user';
    this.writeWelcomeNumerics(nick);
    const filehost = filehostToken(user.id);
    this.write(
      `:${SERVER_NAME} 005 ${nick} NETWORK=${APP_NAME} CASEMAPPING=ascii${filehost ? ` ${filehost}` : ''} :are supported by this server`,
    );
    if (networks.length === 0) {
      this.notice('No IRC networks configured yet — add one in the web UI, then reconnect.');
    } else if (!this.knowsBouncerNetworks()) {
      this.notice(
        withNetworkList(
          `Not attached to a network — log in as ${user.username}/<network> to attach. Available: `,
          networks.map((n) => n.name),
          this.wireTextBudget(),
        ),
      );
    }
    this.write(`:${SERVER_NAME} 422 ${nick} :MOTD File is missing`);
    if (this.caps.has(CAP_BOUNCER_NETWORKS_NOTIFY)) this.sendNetworkList();
    if (!this.awayAnswered && allNetworksAway(this.userId)) this.sendAwayReply(true);
  }

  // Only BIND is legal before registration (soju parity); the netid resolves at
  // completeAttach.
  private handleBouncerPreReg(msg: ParsedClientLine): void {
    if (!this.caps.has(CAP_BOUNCER_NETWORKS)) {
      this.write(
        `:${SERVER_NAME} FAIL BOUNCER UNKNOWN_COMMAND :Negotiate the soju.im/bouncer-networks capability first`,
      );
      return;
    }
    const sub = (msg.params[0] || '').toUpperCase();
    if (sub !== 'BIND') {
      this.write(`:${SERVER_NAME} FAIL BOUNCER UNKNOWN_COMMAND ${sub || '*'} :Unknown subcommand`);
      return;
    }
    // Authenticated: SASL succeeded, or a PASS waits to be verified at CAP END.
    if (!this.saslAuthenticated && !this.passRaw) {
      this.write(
        `:${SERVER_NAME} FAIL BOUNCER ACCOUNT_REQUIRED BIND :Authentication needed to bind to bouncer network`,
      );
      return;
    }
    const raw = msg.params[1] || '';
    const id = Number(raw);
    if (!raw || !Number.isInteger(id) || id <= 0) {
      this.write(`:${SERVER_NAME} FAIL BOUNCER INVALID_NETID BIND ${raw} :Invalid network ID`);
      return;
    }
    this.boundNetId = id;
  }

  private handleBouncer(msg: ParsedClientLine): void {
    if (!this.caps.has(CAP_BOUNCER_NETWORKS)) {
      this.write(
        `:${SERVER_NAME} FAIL BOUNCER UNKNOWN_COMMAND :Negotiate the soju.im/bouncer-networks capability first`,
      );
      return;
    }
    const sub = (msg.params[0] || '').toUpperCase();
    switch (sub) {
      case 'LISTNETWORKS':
        this.sendNetworkList();
        return;
      case 'BIND':
        this.write(
          `:${SERVER_NAME} FAIL BOUNCER REGISTRATION_IS_COMPLETED BIND :Cannot bind to a network after registration`,
        );
        return;
      case 'ADDNETWORK':
      case 'CHANGENETWORK':
      case 'DELNETWORK':
        // Managed in the web UI; the code stays within soju's error vocabulary.
        this.write(
          `:${SERVER_NAME} FAIL BOUNCER UNKNOWN_COMMAND ${sub} :Manage networks in the ${APP_NAME} web UI`,
        );
        return;
      default:
        this.write(
          `:${SERVER_NAME} FAIL BOUNCER UNKNOWN_COMMAND ${sub || '*'} :Unknown subcommand`,
        );
        return;
    }
  }

  // `ref` is null without the `batch` cap: no tags to clients that didn't ask.
  // Mirrors soju's SendBatch.
  private withBatch(type: string, params: string[], fn: (ref: string | null) => void): void {
    const ref = this.caps.has('batch') ? `lb${++this.batchSeq}` : null;
    if (ref) this.write(`:${SERVER_NAME} BATCH +${ref} ${[type, ...params].join(' ')}`);
    fn(ref);
    if (ref) this.write(`:${SERVER_NAME} BATCH -${ref}`);
  }

  // Later notifications diff against this list.
  private sendNetworkList(): void {
    this.networksSent.clear();
    this.withBatch('soju.im/bouncer-networks', [], (ref) => {
      const tag = ref ? `@batch=${ref} ` : '';
      for (const network of listNetworksForUser(this.userId)) {
        const attrs = this.currentNetworkAttrs(network);
        this.networksSent.set(network.id, attrs);
        this.write(
          `${tag}:${SERVER_NAME} BOUNCER NETWORK ${network.id} ${formatNetworkAttrs(attrs)}`,
        );
      }
    });
  }

  private currentNetworkAttrs(network: Network): Map<string, string> {
    const conn = ircManager.getConnection(this.userId, network.id);
    return networkAttrs(network, {
      state: bouncerNetworkState(conn?.state),
      nickname: conn?.currentNick || network.nick,
      error: ircManager.connectionError(this.userId, network.id),
    });
  }

  // `network` is undefined once deleted. A -notify client hears only what
  // changed since it was last told; `*` for a deleted one it knew (soju's
  // deleteNetwork).
  onNetworkChanged(networkId: number, network: Network | undefined): void {
    if (this.closed) return;
    if (network && this.networkId === networkId) this.network = network;
    // A network added beside away ones, or the last one not away deleted.
    this.reconcileControlAway();
    if (!this.caps.has(CAP_BOUNCER_NETWORKS_NOTIFY)) return;
    const sent = this.networksSent.get(networkId);
    if (!network) {
      if (!sent) return;
      this.networksSent.delete(networkId);
      this.write(`:${SERVER_NAME} BOUNCER NETWORK ${networkId} *`);
      return;
    }
    const now = this.currentNetworkAttrs(network);
    const update = networkAttrsUpdate(sent, now);
    this.networksSent.set(networkId, now);
    if (update) this.write(`:${SERVER_NAME} BOUNCER NETWORK ${networkId} ${update}`);
  }

  private readonly playback = new PlaybackController(BouncerSession.playbackHost(this));

  private static playbackHost(session: BouncerSession): PlaybackHost {
    return {
      caps: session.caps,
      get networkId() {
        return session.networkId;
      },
      get clientNick() {
        return session.clientNick;
      },
      get conn() {
        return session.conn;
      },
      get network() {
        return session.network;
      },
      get isControl() {
        return session.isControl;
      },
      write: (...args) => session.write(...args),
      numeric: (code, params) => session.numeric(code, params),
      currentNick: () => session.currentNick(),
      withBatch: (type, params, fn) => session.withBatch(type, params, fn),
      formatTags: (opts) => session.formatTags(opts),
      messageLines: (...args) => session.messageLines(...args),
      wantsSelfMessages: () => session.wantsSelfMessages(),
    };
  }

  private isupportPrefixes(): Array<{ mode: string; symbol: string }> {
    const raw = this.conn?.client.network?.options?.PREFIX as unknown;
    if (
      Array.isArray(raw) &&
      raw.length > 0 &&
      raw.every(
        (p) =>
          p &&
          typeof (p as { mode?: unknown }).mode === 'string' &&
          typeof (p as { symbol?: unknown }).symbol === 'string',
      )
    ) {
      return raw as Array<{ mode: string; symbol: string }>;
    }
    return DEFAULT_PREFIXES;
  }

  // For the client filter's CHGHOST fallback. Members are keyed by lowercased
  // nick.
  private sharedChannels(
    nick: string,
  ): Array<{ channel: string; modes: string[]; account?: string | null }> {
    const key = nick.toLowerCase();
    const shared: Array<{ channel: string; modes: string[]; account?: string | null }> = [];
    for (const ch of this.conn?.channels.values() ?? []) {
      const member = ch.members.get(key);
      if (member) {
        shared.push({ channel: ch.name, modes: member.modes || [], account: member.account });
      }
    }
    return shared;
  }

  // Built in the fullest form (extended-join, every prefix, hostmasks); write()
  // trims to what the client negotiated.
  private sendJoinBurst(): void {
    const conn = this.conn!;
    this.welcomed = true;
    const nick = this.currentNick() || '*';
    const realname = conn.client.user?.gecos || this.network?.realname || nick;
    for (const ch of conn.channels.values()) this.sendChannelBurst(conn, ch, nick, realname);
    // The spec has a server send metadata after a JOIN (#607).
    this.replayMetadata();
  }

  // Also stands in for a RENAME for a client that cannot take one.
  private sendChannelBurst(
    conn: IrcConnection,
    ch: { name: string; topic: string | null; members: Map<string, { account?: string | null }> },
    nick: string,
    realname: string,
  ): void {
    const account = ch.members.get(nick.toLowerCase())?.account;
    const accountParam = typeof account === 'string' ? account : '*';
    this.write(`:${this.selfPrefix()} JOIN ${ch.name} ${accountParam} :${realname}`);
    this.joinsSent.add(foldTargetFor(this.networkId, ch.name));
    if (ch.topic) this.write(`:${SERVER_NAME} 332 ${nick} ${ch.name} :${ch.topic}`);
    // After the topic and before NAMES, where soju sends it (forwardChannel).
    this.sendReadMarker(ch.name);
    // NAMES not heard yet: onNamesHeard sends them. An empty list would stick,
    // since irssi takes a channel's members from the first NAMES only.
    if (conn.membersPending(ch.name)) {
      this.namesPending.add(foldTargetFor(this.networkId, ch.name));
      return;
    }
    this.sendNames(ch.name);
  }

  // draft/channel-rename (#858). Without the cap, the spec's fallback in ergo's
  // words: a PART of the old name with the reason, then the new channel as if
  // just joined.
  private relayChannelRename(
    moved: { from: string; to: string; reason: string },
    line: string,
    relayedAt: Date,
  ): void {
    const conn = this.conn;
    if (!conn) return;
    const fromFolded = foldTargetFor(this.networkId, moved.from);
    const toFolded = foldTargetFor(this.networkId, moved.to);
    // The client was never told it is in this channel.
    if (!this.joinsSent.delete(fromFolded)) return;
    const why = moved.reason ? `Channel renamed: ${moved.reason}` : 'Channel renamed';
    // An engine replay already joined it to the new name. A RENAME or a second
    // JOIN there makes irssi rebuild the window, so only the PART is sent.
    if (fromFolded !== toFolded && this.joinsSent.has(toFolded)) {
      this.namesPending.delete(fromFolded);
      this.write(`:${this.selfPrefix()} PART ${moved.from} :${why}`, relayedAt);
      return;
    }
    if (this.namesPending.delete(fromFolded)) this.namesPending.add(toFolded);
    if (this.caps.has(CHANNEL_RENAME_CAP)) {
      this.joinsSent.add(toFolded);
      this.write(line, relayedAt);
      return;
    }
    // Case-only change: the spec sends no fallback.
    if (fromFolded === toFolded) {
      this.joinsSent.add(toFolded);
      return;
    }
    this.write(`:${this.selfPrefix()} PART ${moved.from} :${why}`, relayedAt);
    const ch = conn.channelState(moved.to);
    if (!ch) return;
    const nick = this.currentNick() || '*';
    const realname = conn.client.user?.gecos || this.network?.realname || nick;
    this.sendChannelBurst(conn, ch, nick, realname);
  }

  // The value the network advertised for a pass-through cap, for CAP LS 302.
  private networkCapValue(cap: string): string | undefined {
    if (cap !== METADATA_CAP) return undefined;
    const available = this.conn?.client?.network?.cap?.available as Map<string, string> | undefined;
    const value = available?.get(cap);
    return value || undefined;
  }

  // soju has no downstream METADATA; this follows the MONITOR shape. SUB, UNSUB
  // and SUBS answer from this client's list, and the network's one subscription
  // is the union of every client's keys and Lurker's. SYNC is answered from
  // the connection's state; the rest relays.
  private handleMetadata(conn: IrcConnection, msg: ParsedClientLine): void {
    const nick = this.currentNick() || this.clientNick || '*';
    if (!this.caps.has(METADATA_CAP) || !conn.metadataLimits()) {
      this.numeric('421', 'METADATA :Unknown command');
      return;
    }
    const sub = (msg.params[1] || '').toUpperCase();
    if (!msg.params[0] || !sub) {
      this.numeric('461', 'METADATA :Not enough parameters');
      return;
    }
    switch (sub) {
      case 'SUB': {
        const keys = msg.params.slice(2).map((k) => k.toLowerCase());
        for (const key of keys) {
          if (!isValidMetadataKey(key)) {
            this.write(`:${SERVER_NAME} FAIL METADATA KEY_INVALID ${key} :Invalid key name`);
            return;
          }
        }
        // Per spec: a 770 for what fit, TOO_MANY_SUBS naming the first key that
        // didn't.
        const { accepted, refused } = conn.addMetadataKeys(keys, this);
        const fresh = accepted.filter((key) => !this.metadataSubs.has(key));
        for (const key of accepted) this.metadataSubs.add(key);
        if (accepted.length > 0) this.write(`:${SERVER_NAME} 770 ${nick} ${accepted.join(' ')}`);
        if (refused.length > 0) {
          this.write(
            `:${SERVER_NAME} FAIL METADATA TOO_MANY_SUBS ${refused[0]} :Too many subscriptions`,
          );
        }
        // The spec has a server send current values on a SUB.
        if (fresh.length > 0) this.replayMetadata(new Set(fresh));
        return;
      }
      case 'UNSUB': {
        const keys = msg.params.slice(2).map((k) => k.toLowerCase());
        for (const key of keys) this.metadataSubs.delete(key);
        conn.removeMetadataKeys(keys, this);
        if (keys.length > 0) this.write(`:${SERVER_NAME} 771 ${nick} ${keys.join(' ')}`);
        return;
      }
      case 'SYNC': {
        // Answered locally for this client's keys: relaying would return every
        // client's keys. `*ALL` is ergo's everything.
        const target = msg.params[0] === '*' ? nick : msg.params[0];
        const ref = `lm${++this.metadataBatchSeq}`;
        this.write(`:${SERVER_NAME} BATCH +${ref} metadata ${target}`);
        const targets: string[] = [];
        if (target === '*ALL') {
          targets.push(nick);
          for (const ch of conn.channels.values()) {
            targets.push(ch.name, ...[...ch.members.values()].map((m) => m.nick));
          }
        } else if (isChannelTarget(target)) {
          const ch = conn.channelState(target);
          if (ch) targets.push(ch.name, ...[...ch.members.values()].map((m) => m.nick));
        } else {
          targets.push(target);
        }
        this.replayMetadata(undefined, targets, ref);
        this.write(`:${SERVER_NAME} BATCH -${ref}`);
        return;
      }
      case 'SUBS': {
        const ref = `lm${++this.metadataBatchSeq}`;
        this.write(`:${SERVER_NAME} BATCH +${ref} metadata-subs`);
        if (this.metadataSubs.size > 0) {
          this.write(
            `@batch=${ref} :${SERVER_NAME} 772 ${nick} ${[...this.metadataSubs].join(' ')}`,
          );
        }
        this.write(`:${SERVER_NAME} BATCH -${ref}`);
        return;
      }
      default:
        this.relayRaw(conn, msg);
        return;
    }
  }

  // An unasked metadata line is wanted for a subscribed key on a channel (every
  // client is in all of the connection's channels), on self, or on a nick it
  // shares a channel with or monitors. The 770, 771, 772 and 774 replies
  // answer Lurker's own commands and are never wanted. Any other line: true.
  private wantsMetadataLine(line: string): boolean {
    // Hot path: test before parsing.
    if (!METADATA_LINE_RE.test(line)) return true;
    const msg = parseClientLine(line);
    if (!msg) return true;
    const { command, params } = msg;
    if (command === '770' || command === '771' || command === '772' || command === '774') {
      return false;
    }
    let target: string | undefined;
    let key: string | undefined;
    if (command === 'METADATA') [target, key] = params;
    else if (command === '761' || command === '766' || command === '760') [, target, key] = params;
    else return true;
    if (!target || !key || !this.metadataSubs.has(key.toLowerCase())) return false;
    if (isChannelTarget(target)) return true;
    const self = this.currentNick();
    if (self && target.toLowerCase() === self.toLowerCase()) return true;
    if (this.monitored.has(target.toLowerCase())) return true;
    return this.sharedChannels(target).length > 0;
  }

  // The connection's metadata as 761s for this client's keys (or `only`), for
  // everything it can see or just `targets`, tagged into batch `ref`.
  private replayMetadata(only?: Set<string>, targets?: string[], ref?: string): void {
    const conn = this.conn;
    if (!conn || !this.caps.has(METADATA_CAP) || this.metadataSubs.size === 0) return;
    const nick = this.currentNick() || '*';
    const head = ref ? `@batch=${ref} :${SERVER_NAME}` : `:${SERVER_NAME}`;
    const wanted = (key: string) => this.metadataSubs.has(key) && (!only || only.has(key));
    const say = (target: string, record: Record<string, string> | null | undefined) => {
      for (const [key, value] of Object.entries(record ?? {})) {
        if (wanted(key)) this.write(`${head} 761 ${nick} ${target} ${key} * :${value}`);
      }
    };
    const seen = new Set<string>();
    const sayTarget = (t: string) => {
      const lower = t.toLowerCase();
      if (seen.has(lower)) return;
      seen.add(lower);
      if (isChannelTarget(t)) say(conn.channelState(t)?.name ?? t, conn.channelState(t)?.metadata);
      else say(t, conn.userMetadataRecord(t));
    };
    if (targets) {
      for (const t of targets) sayTarget(t);
      return;
    }
    sayTarget(nick);
    for (const ch of conn.channels.values()) {
      sayTarget(ch.name);
      for (const member of ch.members.values()) sayTarget(member.nick);
    }
    for (const watched of this.monitored.values()) sayTarget(watched);
  }

  private sendNames(channel: string): void {
    // Folded the network's way: a restored channel can come back spelled
    // differently under RFC1459 casemapping.
    const ch = this.conn?.channelState(channel);
    if (!ch) return;
    const nick = this.currentNick() || '*';
    const prefixes = this.isupportPrefixes();
    const names = Array.from(ch.members.values()).map((m) => {
      const mask = m.user && m.host ? `!${m.user}@${m.host}` : '';
      return memberPrefixSymbols(m.modes || [], prefixes) + m.nick + mask;
    });
    for (const line of buildNamesLines(nick, ch.name, names)) this.write(line);
  }

  // Sends the NAMES the burst held back, unless the network's own 353/366
  // already reached this client.
  onNamesHeard(channel: string): void {
    if (this.closed || !this.namesPending.delete(foldTargetFor(this.networkId, channel))) return;
    this.sendNames(channel);
  }

  // `time` needs server-time; `msgid` and client-only tags need message-tags.
  private formatTags(opts: ReplayTags): string {
    const tags: string[] = [];
    if (opts.batchRef) tags.push(`batch=${opts.batchRef}`);
    if (opts.time && this.caps.has('server-time')) tags.push(`time=${toIrcTime(opts.time)}`);
    if (this.caps.has('message-tags')) {
      if (opts.msgid) tags.push(`msgid=${escapeTagValue(opts.msgid)}`);
      for (const [name, value] of opts.clientTags ?? []) {
        tags.push(`${name}=${escapeTagValue(value)}`);
      }
    }
    return tags.length > 0 ? `@${tags.join(';')} ` : '';
  }

  // Blank lines are skipped and only the first line carries the msgid: halloy
  // drops a later line repeating an id as a duplicate. `everyLine` tags go on
  // each piece (#1614).
  private messageLines(
    head: string,
    bodies: string[],
    tags: ReplayTags,
    everyLine?: Array<[string, string]>,
  ): string[] {
    const out: string[] = [];
    // A stored draft/multiline message can exceed the 512-byte line and the
    // bouncer never offers the cap, so it is cut word-greedy. Tags are not in
    // the 512.
    const budget = Math.max(MIN_TEXT_BUDGET, IRC_LINE_BYTES - Buffer.byteLength(`${head} :`) - 2);
    for (const body of bodies) {
      if (body === '') continue;
      for (const piece of splitSay(body, budget)) {
        const block = this.formatTags(
          out.length === 0
            ? { ...tags, clientTags: [...(tags.clientTags ?? []), ...(everyLine ?? [])] }
            : { ...tags, msgid: undefined, clientTags: everyLine },
        );
        out.push(`${block}${head} :${piece}`);
      }
    }
    return out;
  }

  private liveConn(): IrcConnection | null {
    const live = ircManager.getConnection(this.userId, this.networkId);
    if (live && this.conn && live !== this.conn) {
      // The IrcConnection was replaced (network edit, reconnect), so the relay
      // listeners point at a dead client. The IRC client's reconnect reattaches.
      this.closeWithError('Upstream connection was reset — reconnect to reattach');
      return null;
    }
    return live;
  }

  // As soju's handler (downstream.go:3271). The read pointer is a message id, so
  // a time moves it to the newest message at or before it. A time that moves
  // nothing, and a MARKREAD without one, get the stored marker back.
  private handleMarkRead(msg: ParsedClientLine): void {
    const target = msg.params[0] ?? '';
    if (!target) {
      this.write(`:${SERVER_NAME} FAIL MARKREAD NEED_MORE_PARAMS :Missing parameters`);
      return;
    }
    if (this.isControl || !this.networkId) {
      this.write(
        `:${SERVER_NAME} FAIL MARKREAD INTERNAL_ERROR ${target} :Cannot set read markers on the bouncer connection`,
      );
      return;
    }
    const lastReadId = getReadState(this.userId, this.networkId, target);
    const bound = msg.params[1];
    if (bound !== undefined) {
      const iso = readMarkerBoundTime(bound);
      if (!iso) {
        this.write(`:${SERVER_NAME} FAIL MARKREAD INVALID_PARAMS ${bound} :Invalid timestamp`);
        return;
      }
      const id = newestIdAtOrBefore(this.networkId, target, lastReadId, iso);
      const lastRead =
        id > 0 ? ircManager.markRead(this.userId, this.networkId, target, id) : lastReadId;
      if (lastRead > lastReadId) {
        // IRC clients, this one included, heard the move through ircManager's
        // 'read-marker' event.
        const buffer = resolveBuffer(this.userId, this.networkId, target);
        if (buffer) {
          broadcastReadState(this.userId, this.networkId, buffer.target, lastRead, buffer.id);
        }
        return;
      }
    }
    this.write(
      `:${SERVER_NAME} MARKREAD ${target} ${readMarkerParam(this.networkId, target, lastReadId)}`,
    );
  }

  // `param` is `timestamp=…` or `*`; without it the account's marker is looked up.
  sendReadMarker(target: string, param?: string): void {
    if (this.closed || !this.caps.has(CAP_READ_MARKER)) return;
    const marker =
      param ??
      readMarkerParam(this.networkId, target, getReadState(this.userId, this.networkId, target));
    this.write(`:${SERVER_NAME} MARKREAD ${target} ${marker}`);
  }

  private handleCommand(msg: ParsedClientLine): void {
    switch (msg.command) {
      case 'PING':
        this.write(`:${SERVER_NAME} PONG ${SERVER_NAME} :${msg.params[0] ?? SERVER_NAME}`);
        return;
      case 'PONG':
        return;
      case 'QUIT':
        // Detach only: the upstream connection stays up.
        this.destroy();
        return;
      case 'CAP':
        this.handleCap(msg);
        return;
      case 'USER':
        this.numeric('462', ':You may not reregister');
        return;
      case 'AUTHENTICATE':
        // The bouncer owns the upstream's SASL. Relayed, this would send the
        // client's credentials to the network and drive an upstream re-auth.
        this.write(`:${SERVER_NAME} 904 ${this.currentNick() || '*'} :Already authenticated`);
        return;
      case 'BOUNCER':
        this.handleBouncer(msg);
        return;
      case 'SETKEY':
      case 'DELKEY':
      case 'SHOWKEY':
      case 'KEYX': {
        // FiSH (#1607). A client without FiSH sends `/setkey #chan key` on as an
        // unknown command; relayed, the key would reach the network.
        // Above the liveConn() gate: a key is set with the network down too.
        const parsed = fishCommandArgs(msg.command, msg.params, '');
        if ('usage' in parsed) {
          this.notice(parsed.usage);
          return;
        }
        fishCommand(this.userId, this.networkId, parsed.action, parsed.name, parsed.key, (text) =>
          this.notice(text),
        );
        return;
      }
      case 'CHATHISTORY':
        // Answered from the message store, so above the liveConn() gate: it
        // works with the upstream disconnected.
        this.playback.handleChatHistory(msg);
        return;
      case 'MARKREAD':
        // Lurker's own state, so it works with the network down.
        this.handleMarkRead(msg);
        return;
      case 'AWAY':
        // The account's state, so it works on a control connection and with the
        // network down.
        this.handleAway(msg);
        return;
    }

    // A control connection has no upstream; network commands are refused, as in soju.
    if (this.isControl) {
      this.notice(
        'Cannot interact with channels and users on the bouncer connection — bind a network.',
      );
      return;
    }

    const conn = this.liveConn();
    if (this.closed) return;
    if (!conn) {
      this.notice(`Not connected to '${this.network?.name}' — connect it from the web UI.`);
      return;
    }
    this.conn = conn;

    switch (msg.command) {
      case 'PRIVMSG':
      case 'NOTICE':
        this.handleClientMessage(msg);
        return;
      case 'JOIN': {
        const first = msg.params[0] || '';
        if (!first) return;
        if (first === '0') {
          conn.raw('JOIN 0');
          return;
        }
        const channels = first.split(',').filter(Boolean);
        const keys = (msg.params[1] || '').split(',');
        channels.forEach((channel, i) => {
          const key = (keys[i] || '').trim();
          ircManager.joinChannel(this.userId, this.networkId, channel, key || undefined);
        });
        return;
      }
      case 'PART': {
        const channels = (msg.params[0] || '').split(',').filter(Boolean);
        const reason = msg.params[1];
        for (const channel of channels) {
          ircManager.partChannel(this.userId, this.networkId, channel, reason);
        }
        return;
      }
      case 'MONITOR':
        this.handleMonitor(conn, msg);
        return;
      case 'METADATA':
        this.handleMetadata(conn, msg);
        return;
      case 'TAGMSG':
        this.handleClientTagmsg(conn, msg);
        return;
      case 'REDACT':
        this.handleClientRedact(conn, msg);
        return;
      default:
        this.relayRaw(conn, msg);
        return;
    }
  }

  // `AWAY *` (draft/pre-away) says this connection isn't the user (goguma's
  // background sync): it stops counting for auto-away and no network is touched.
  // The 305 or 306 is always sent, before registration too: irssi takes its away
  // state from them alone, and goguma waits for one.
  private handleAway(msg: ParsedClientLine): void {
    const message = (msg.params[0] || '').trim();
    if (!this.registered) {
      this.pendingAway = message;
      this.awayAnswered = true;
    } else {
      const counted = this.countsAsPresent();
      this.setAway(message);
      if (this.countsAsPresent() !== counted) evaluatePresence(this.userId);
    }
    this.sendAwayReply(message !== '');
  }

  // A client's AWAY sets the network it's attached to (#994), as in ZNC and
  // soju. away.all_networks doesn't apply: the IRC client has its own scope
  // (irssi sends /away to every network). A control connection sets every one.
  private setAway(message: string): void {
    this.notPresent = message === '*';
    if (this.notPresent) return;
    const scope = this.isControl ? 'all' : this.networkId;
    if (message) ircManager.setAway(this.userId, scope, message, { origin: this });
    else ircManager.clearAway(this.userId, scope, { origin: this });
  }

  private applyPendingAway(): void {
    const pending = this.pendingAway;
    this.pendingAway = null;
    if (pending !== null) this.setAway(pending);
  }

  // A control connection doesn't count as presence, as in soju; goguma keeps one
  // open beside its networks.
  countsAsPresent(): boolean {
    return this.registered && !this.closed && !this.isControl && !this.notPresent;
  }

  // Re-sends 305/306 to a control connection when "every network is away" has
  // changed since its last one.
  reconcileControlAway(allAway?: boolean): void {
    if (!this.isControl || !this.registered || this.closed) return;
    const away = allAway ?? allNetworksAway(this.userId);
    if (away !== this.reportedAway) this.sendAwayReply(away);
  }

  // RPL_NOWAWAY or RPL_UNAWAY.
  sendAwayReply(away: boolean): void {
    this.reportedAway = away;
    if (away) this.numeric('306', ':You have been marked as being away');
    else this.numeric('305', ':You are no longer marked as being away');
  }

  // A client's MONITOR changes its own list, not the network's, which Lurker and
  // every attached client share. Follows soju's downstream MONITOR handler.
  private handleMonitor(conn: IrcConnection, msg: ParsedClientLine): void {
    const sub = (msg.params[0] || '').toUpperCase();
    if (!sub) {
      this.numeric('461', 'MONITOR :Not enough parameters');
      return;
    }
    // 421 on a network without MONITOR, as in soju. That's known only after the
    // registration burst (005 follows 001); until then the list is kept.
    if (conn.state === 'connected' && conn.isupportComplete && !conn.useMonitor) {
      this.numeric('421', 'MONITOR :Unknown command');
      return;
    }
    const nick = this.currentNick() || this.clientNick || '*';
    switch (sub) {
      case '+': {
        const targets = (msg.params[1] || '').split(',').filter(Boolean);
        const cap = maxMonitorPerClient();
        const overCap: string[] = [];
        for (const target of targets) {
          const key = target.toLowerCase();
          if (this.monitored.has(key)) continue;
          if (this.monitored.size >= cap) overCap.push(target);
          else this.monitored.set(key, target);
        }
        if (overCap.length > 0) this.onMonitorDropped(overCap, cap);
        conn.monitor.addHolder(this);
        conn.syncMonitor();
        // The network won't answer for a nick it already watched, so answer
        // from its last known status. One past the limit already got a 734.
        let unanswered = false;
        for (const target of targets) {
          if (!this.monitored.has(target.toLowerCase())) continue;
          const online = conn.monitor.status(target);
          if (online === true) this.write(`:${SERVER_NAME} 730 ${nick} :${target}`);
          else if (online === false) this.write(`:${SERVER_NAME} 731 ${nick} :${target}`);
          else if (online === null) unanswered = true;
        }
        // A network needn't answer MONITOR + for a nick it already lists, so
        // ask about any still without an answer (#302).
        if (unanswered) conn.monitor.requestStatus();
        return;
      }
      case '-':
        for (const target of (msg.params[1] || '').split(',')) {
          this.monitored.delete(target.toLowerCase());
        }
        conn.syncMonitor();
        return;
      case 'C':
        this.monitored.clear();
        conn.syncMonitor();
        return;
      case 'L':
        // One nick per line: halloy reads a 732 as a single nick.
        for (const target of this.monitored.values()) {
          this.write(`:${SERVER_NAME} 732 ${nick} :${target}`);
        }
        this.write(`:${SERVER_NAME} 733 ${nick} :End of MONITOR list`);
        return;
      case 'S':
        // A nick the network hasn't answered for counts as offline, as in soju.
        for (const target of this.monitored.values()) {
          const code = conn.monitor.status(target) === true ? '730' : '731';
          this.write(`:${SERVER_NAME} ${code} ${nick} :${target}`);
        }
        return;
      default:
        return;
    }
  }

  monitorTargets(): Iterable<string> {
    return this.monitored.values();
  }

  // Nicks over the network's limit or maxMonitorPerClient.
  onMonitorDropped(nicks: string[], limit: number): void {
    const nick = this.currentNick() || this.clientNick || '*';
    for (const target of nicks) {
      this.monitored.delete(target.toLowerCase());
      this.write(`:${SERVER_NAME} 734 ${nick} ${limit} ${target} :Monitor list is full`);
    }
  }

  // The network's MONITOR replies cut down to this client's nicks, one per line
  // as soju sends them; null for any other line. A 732/733 answers a MONITOR L
  // no client sent upstream, so it's dropped.
  private monitorRelay(line: string): string[] | null {
    if (!/(^| )73[0-4] /.test(line)) return null;
    const msg = parseClientLine(line);
    if (!msg) return null;
    const { command, params } = msg;
    if (command === '732' || command === '733') return [];
    if (command !== '730' && command !== '731' && command !== '734') return null;
    const head = lineHead(line);
    const out: string[] = [];
    if (command === '734') {
      // The network refused these nicks, so the client isn't watching them.
      const [nick = '*', limit = '', targets = '', text = 'Monitor list is full'] = params;
      for (const target of targets.split(',')) {
        if (!this.monitored.delete(target.toLowerCase())) continue;
        out.push(`${head}734 ${nick} ${limit} ${target} :${text}`);
      }
      return out;
    }
    const [nick = '*', targets = ''] = params;
    for (const target of targets.split(',')) {
      const name = target.split('!')[0];
      if (name && this.monitored.has(name.toLowerCase())) {
        out.push(`${head}${command} ${nick} :${target}`);
      }
    }
    return out;
  }

  // Client-only tags are dropped unless the network has message-tags: a server
  // without them parses a leading `@+tag …` as the command and answers 421.
  private relayRaw(conn: IrcConnection, msg: ParsedClientLine): void {
    const forward =
      msg.clientTags && !conn.supportsMessageTags() ? { ...msg, clientTags: undefined } : msg;
    // A query's reply comes back to this client alone (replyRouter.ts).
    conn.raw(rebuildLine(forward), this);
  }

  // A TAGMSG is dropped on a network without message-tags, as ZNC does
  // (Client.cpp, HasMessageTagCap): bare, it draws a 421 per typing keystroke.
  // Reactions and typing go through sendReaction and ircManager.typing so
  // the web app's rules apply to them.
  private handleClientTagmsg(conn: IrcConnection, msg: ParsedClientLine): void {
    if (!msg.clientTags) return;
    const target = msg.params[0] || '';
    // `=nick` is a DCC chat, never an IRC target, not even inside a target list.
    if (!target || target.split(',').some(isDccChatTarget)) return;
    const tags = clientTagMap(msg.clientTags);
    const react = tags.get('+draft/react');
    const unreact = tags.get('+draft/unreact');
    const reaction = react !== undefined || unreact !== undefined;
    if (!conn.supportsMessageTags()) {
      // Typing stays quiet: a notice would fire on every keystroke.
      if (reaction) this.notice(`Reaction not sent to ${target}`);
      return;
    }
    if (reaction) {
      // A target list or a STATUSMSG target names no buffer, so no line either.
      const parentMsgid = tags.get('+reply') || tags.get('+draft/reply');
      const bufferId = resolveBufferIdByNetwork(this.networkId, target);
      const parent =
        parentMsgid && bufferId !== undefined && (react === undefined || unreact === undefined)
          ? findReactionParent(this.networkId, bufferId, parentMsgid)
          : null;
      const value = (react ?? unreact) as string;
      if (!parent || !sendReaction(this.userId, parent.id, value, unreact !== undefined)) {
        this.notice(`Reaction not sent to ${target}`);
      }
      return;
    }
    const typing = tags.get('+typing');
    if (typing !== undefined) {
      ircManager.typing(this.userId, this.networkId, target, typing);
      return;
    }
    this.relayRaw(conn, msg);
  }

  // `REDACT <target> <msgid> [:reason]` (#1013), sent through ircManager.redact
  // so the web app's rules apply. The network's REDACT comes back through the
  // relay to every client with the cap, its FAIL to every client: a REDACT isn't
  // a query the reply router owns.
  private handleClientRedact(conn: IrcConnection, msg: ParsedClientLine): void {
    const target = msg.params[0] || '';
    const msgid = msg.params[1] || '';
    const reason = msg.params[2];
    if (!target || !msgid || isDccChatTarget(target)) return;
    if (!conn.supportsRedaction()) {
      this.notice(`Message not deleted: ${this.network?.name} doesn't support deleting messages`);
      return;
    }
    const bufferId = resolveBufferIdByNetwork(this.networkId, target);
    const line =
      bufferId !== undefined ? findReactionParent(this.networkId, bufferId, msgid) : null;
    if (!line || !ircManager.redact(this.userId, line.id, reason)) {
      this.notice(`Message not deleted in ${target}`);
    }
  }

  // A client's VERSION reply gets " via Lurker <version>", as ZNC adds itself
  // (Client.cpp:1378). Not when the user changed the VERSION reply or turned
  // replies off: the suffix would give away the version they chose not to send.
  private outgoingCtcp(command: string, text: string): string {
    if (command !== 'NOTICE') return text;
    const withVia = ctcpVersionVia(text, `${APP_NAME} ${APP_VERSION}`);
    if (withVia === text) return text;
    const changed = changedSettings(this.userId, CTCP_ANSWER_SETTINGS);
    return ctcpAnsweredBySettings('VERSION', changed) ? text : withVia;
  }

  // Answers a query (MODE #chan) from the network's cached reply, as soju and
  // ZNC do. The cached tags belonged to another delivery, so all are stripped.
  replyFromCache(lines: string[]): void {
    const nick = this.currentNick() || '*';
    for (const line of lines) {
      const out = restrictTags(line, () => false);
      if (out) this.write(rewriteNumericTarget(out, nick));
    }
  }

  // The query's end numeric, sent when the network went away or never answered,
  // so a client waiting on it moves on (irssi's channel sync, gamja's WHO queue).
  replyAborted(numeric: string, params: string[]): void {
    this.numeric(numeric, [...params, ':Command aborted'].join(' '));
  }

  private handleClientMessage(msg: ParsedClientLine): void {
    const conn = this.conn!;
    const targets = (msg.params[0] || '').split(',').filter(Boolean);
    const text = msg.params[1] ?? '';
    if (targets.length === 0) {
      this.numeric('411', `:No recipient given (${msg.command})`);
      return;
    }
    if (!text) {
      this.numeric('412', ':No text to send');
      return;
    }
    // ircManager refuses a write during reconnect backoff (#809). Checked before
    // registerEcho, whose keys would sit pending until they time out. Asked
    // through ircManager so the test can't drift from the one send applies.
    if (!ircManager.writableConnection(this.userId, this.networkId)) {
      this.notice(`Upstream '${this.network?.name}' is ${conn.state} — message not sent.`);
      return;
    }
    const replyMsgid = msg.clientTags ? clientReplyMsgid(msg.clientTags) : undefined;
    for (const target of targets) {
      const isAction = text.startsWith('\u0001ACTION ') || text.startsWith('\u0001ACTION\u0001');
      if (text.startsWith('\u0001') && !isAction) {
        // Non-ACTION CTCP is forwarded and not persisted.
        this.relayRaw(conn, { ...msg, params: [target, this.outgoingCtcp(msg.command, text)] });
        continue;
      }
      // A reply is named by the line it answers (#483), so ircManager tags,
      // stores and echoes it as one. ircManager.notice takes no reply.
      const replyTo =
        replyMsgid && msg.command === 'PRIVMSG'
          ? this.clientReplyTo(replyMsgid, target)
          : undefined;
      // Split as ircManager will, to the network's line budget (#1043). A line
      // the client already fitted goes up as it is, as soju and ZNC relay it, so
      // its echoes come back on the boundaries it sent (#1041).
      const body = isAction
        ? // eslint-disable-next-line no-control-regex
          text.replace(/^\u0001ACTION ?/, '').replace(/\u0001$/, '')
        : text;
      const chunks = isAction
        ? conn.actionChunks(target, body)
        : conn.sayChunks(msg.command === 'NOTICE' ? 'NOTICE' : 'PRIVMSG', target, text);
      // Nothing would reach the wire (an empty /me, or only spaces).
      if (chunks.length === 0) {
        this.numeric('412', ':No text to send');
        continue;
      }
      const kind = isAction ? 'action' : msg.command === 'PRIVMSG' ? 'message' : 'notice';
      // Echo keys match the self events ircManager will publish: one per wire
      // chunk, or for a line too long for the wire on a network with
      // draft/multiline, one per batch (the reassembled text);
      // ircManager.send takes the same conn.outboundBatches gate. With a FiSH
      // key (#1607) it is neither: the text cut to fit its ciphertext, a `+p `
      // taken off, or the client's own `+OK` line read.
      const fishEchoes = ircManager.fishSelfTexts(
        conn,
        this.userId,
        this.networkId,
        target,
        kind,
        isAction ? body : text,
      );
      const batches = kind === 'message' && !fishEchoes ? conn.outboundBatches(target, text) : null;
      const echoes = fishEchoes ?? (batches ? batches.map(reassembleMultiline) : chunks);
      const registered: string[] = [];
      for (const echo of echoes) registered.push(this.registerEcho(kind, target, echo));
      // Each echo's clock starts when its line is sent, which behind a backlog
      // is later than now (#1149).
      // A line Lurker took back from the queue (`why`: a kick, a /flushq) is
      // answered once, to this client alone, as a server would (#1330): 404 for
      // a channel, 531 (ERR_CANTSENDTOUSER in UnrealIRCd and InspIRCd) for a
      // nick. A line lost with its socket stays unanswered, as in ZNC and soju.
      let refused = false;
      const lineHooks = {
        sent: (line: string) => this.stampEcho(kind, target, line),
        dropped: (line: string, why?: string) => {
          this.forgetEcho(kind, target, line);
          if (!why || refused) return;
          refused = true;
          // A target that can't be a middle parameter (`:bob`, from
          // `PRIVMSG ,:bob`) would begin the trailing text early.
          const named = /^[^:\s][^\s]*$/.test(target) ? target : '*';
          if (channelReadings(target).length) {
            this.numeric('404', `${named} :Cannot send to channel (${why})`);
          } else {
            this.numeric('531', `${named} :Cannot send to user (${why})`);
          }
        },
      };
      let accepted: boolean;
      if (isAction) {
        accepted = ircManager.action(this.userId, this.networkId, target, body, {
          replyTo,
          lineHooks,
        });
      } else if (msg.command === 'PRIVMSG') {
        accepted = ircManager.send(this.userId, this.networkId, target, text, {
          replyTo,
          lineHooks,
        });
      } else {
        accepted = ircManager.notice(this.userId, this.networkId, target, text, { lineHooks });
      }
      // Refused (not writable, too long to encrypt): nothing is coming back.
      if (!accepted) for (const key of registered) this.forgetEchoKey(key);
    }
  }

  // The stored line a client's reply names, in the buffer the message goes to.
  // A line not held, from someone ignored, or from another buffer sends a plain
  // line: #b must not be told about a line only #a saw.
  private clientReplyTo(msgid: string, target: string): number | undefined {
    const bufferId = resolveBufferIdByNetwork(this.networkId, target);
    if (bufferId === undefined) return undefined;
    return findReplyParent(this.networkId, bufferId, msgid)?.id;
  }

  // `at` is 0 until the line is on the wire (stampEcho); the 30 s window counts
  // from then. A line neither sent nor dropped is pruned on `since`.
  private registerEcho(type: string, target: string, text: string): string {
    this.prunePendingEcho();
    const key = echoKey(type, target, text);
    this.pendingEcho.push({ key, at: 0, since: Date.now() });
    if (this.pendingEcho.length > 500) this.pendingEcho.splice(0, this.pendingEcho.length - 500);
    return key;
  }

  private stampEcho(type: string, target: string, text: string): void {
    const key = echoKey(type, target, text);
    const entry = this.pendingEcho.find((e) => e.key === key && e.at === 0);
    if (entry) entry.at = Date.now();
  }

  private forgetEcho(type: string, target: string, text: string): void {
    this.forgetEchoKey(echoKey(type, target, text));
  }

  private forgetEchoKey(key: string): void {
    const idx = this.pendingEcho.findIndex((e) => e.key === key && e.at === 0);
    if (idx !== -1) this.pendingEcho.splice(idx, 1);
  }

  private prunePendingEcho(): void {
    const now = Date.now();
    const stale = (e: { at: number; since: number }) =>
      e.at === 0 ? e.since < now - UNSENT_ECHO_TTL_MS : e.at < now - 30_000;
    if (this.pendingEcho.some(stale)) this.pendingEcho = this.pendingEcho.filter((e) => !stale(e));
  }

  private wantsSelfMessages(): boolean {
    return this.caps.has('znc.in/self-message') || this.caps.has('echo-message');
  }

  deliverSelfEcho(
    type: string,
    target: string,
    text: string,
    time: string | null,
    msgid?: string,
    replyMsgid?: string,
    kept: Array<[string, string]> = [],
  ): void {
    if (this.closed) return;
    this.prunePendingEcho();
    const key = echoKey(type, target, text);
    const idx = this.pendingEcho.findIndex((e) => e.key === key);
    if (idx !== -1) {
      this.pendingEcho.splice(idx, 1);
      // This session sent it; only echo-message clients want it back.
      if (!this.caps.has('echo-message')) return;
    }
    // Without znc.in/self-message or echo-message a client renders a DM
    // self-line as an incoming PM from itself. Channel self-lines always sync.
    if (!isChannelName(target) && !this.wantsSelfMessages()) return;
    const cmd = type === 'notice' ? 'NOTICE' : 'PRIVMSG';
    // A multiline message arrives as one event; a raw newline would split the
    // wire line into a bogus second command.
    const bodies =
      type === 'action' ? [`\u0001ACTION ${text.replace(/\n/g, ' ')}\u0001`] : text.split('\n');
    const head = `:${this.selfPrefix()} ${cmd} ${target}`;
    const tags: ReplayTags = {
      time: time ?? undefined,
      msgid,
      // As in CHATHISTORY, or a client shows the reply threaded only after a reload.
      clientTags: [...(replyMsgid ? replyTags(replyMsgid) : []), ...kept],
    };
    for (const line of this.messageLines(head, bodies, tags)) {
      this.write(line);
    }
  }

  onUpstreamState(state: string, error: string): void {
    if (this.closed) return;
    // Batches the old upstream connection left open will never close.
    this.clientFilter.resetBatches();
    // liveConn() closes the session if the connection object was swapped out.
    if (!this.liveConn() || this.closed) return;
    // A connect brings the network's caps; a disconnect takes them away.
    this.updateSupportedCaps(this.currentNick() || '*');
    // A state repeats without a change ('socket close', then 'close'); only a
    // new reason re-notices (soju dedupes on the error text alone, user.go:741).
    if (state === this.noticedState && (!error || error === this.noticedError)) return;
    this.noticedState = state;
    this.noticedError = error;
    const name = this.network?.name;
    if (state === 'connected') this.notice(`Upstream connected to '${name}'.`);
    else if (state === 'reconnecting') this.notice(`Upstream reconnecting to '${name}'.`);
    else if (state === 'disconnected') {
      // No promise of a retry: a ban, failed SASL, a policy stop and a manual
      // disconnect all end here, and a coming retry says 'reconnecting'.
      this.notice(
        error
          ? `Upstream disconnected from '${name}': ${error}`
          : `Upstream disconnected from '${name}'.`,
      );
    }
  }

  heartbeat(now: number): void {
    if (this.closed) return;
    const idle = now - this.lastActivityAt;
    if (idle > HEARTBEAT_REAP_AFTER_MS) {
      this.closeWithError('Ping timeout');
    } else if (idle > HEARTBEAT_PING_AFTER_MS) {
      this.write(`PING :${SERVER_NAME}`);
    }
  }

  closeWithError(reason: string): void {
    this.write(`ERROR :${reason}`);
    // socket.destroy() would discard the unflushed 464/ERROR bytes (especially
    // over TLS). end() flushes and FINs; a timer backstops a peer that never closes.
    this.destroy(reason, { graceful: true });
  }

  destroy(reason?: string, opts: { graceful?: boolean } = {}): void {
    if (this.closed) return;
    this.closed = true;
    if (this.regTimer) {
      clearTimeout(this.regTimer);
      this.regTimer = null;
    }
    if (this.onRawUpstream && this.conn) {
      try {
        this.conn.client.off('raw', this.onRawUpstream);
        if (this.onUpstreamCaps) {
          this.conn.client.off('cap ack', this.onUpstreamCaps);
          this.conn.client.off('cap del', this.onUpstreamCaps);
        }
        if (this.onUpstreamMetadata) {
          this.conn.client.off('lurker metadata', this.onUpstreamMetadata);
        }
        if (this.onUpstreamRegistered) {
          this.conn.client.off('registered', this.onUpstreamRegistered);
        }
        if (this.onUpstreamMotd) this.conn.client.off('motd', this.onUpstreamMotd);
        this.conn.releaseMetadataHolder(this);
      } catch {
        /* ignore */
      }
    }
    this.onRawUpstream = null;
    this.onUpstreamCaps = null;
    this.onUpstreamRegistered = null;
    this.onUpstreamMotd = null;
    if (this.conn?.monitor.removeHolder(this)) this.conn.syncMonitor();
    this.conn?.replies.dropClient(this);
    sessions.delete(this);
    if (this.registered && !this.isControl) evaluatePresence(this.userId);
    if (this.registered && this.isControl) {
      systemLog.log({
        userId: this.userId,
        scope: 'bouncer',
        text: `Bouncer control connection closed${reason ? ` (${reason})` : ''}`,
      });
    } else if (this.registered) {
      detachFromRegistry(this);
      systemLog.log({
        userId: this.userId,
        scope: 'bouncer',
        fields: { networkId: this.networkId },
        text: `IRC client detached${reason ? ` (${reason})` : ''} (${attachedSessionCount(this.userId, this.networkId)} still attached)`,
      });
    }
    try {
      if (opts.graceful) {
        this.socket.end();
        const backstop = setTimeout(() => {
          try {
            this.socket.destroy();
          } catch {
            /* ignore */
          }
        }, 3000);
        backstop.unref?.();
      } else {
        this.socket.destroy();
      }
    } catch {
      /* ignore */
    }
  }
}

// Keyed without formatting codes (#612): a strip-formatting channel mode
// (UnrealIRCd +S, InspIRCd stripcolor) echoes the text with the codes gone.
// A key nothing consumes (a refused send) swallows the next same-worded line
// from any surface; the 30 s window bounds that, so it must not be lengthened.
function echoKey(type: string, target: string, text: string): string {
  return `${type}\u0000${target.toLowerCase()}\u0000${stripFormatting(text)}`;
}

// `timestamp=` and the time of the message the read pointer names (or of the
// one below it, if that row is gone), or `*` for none.
function readMarkerParam(networkId: number, target: string, lastReadId: number): string {
  const time = readMarkerTime(networkId, target, lastReadId);
  return time ? `timestamp=${toIrcTime(time)}` : '*';
}

// null when malformed. The fraction is optional: HexDroid formats with Java's
// Instant.toString(), which drops a `.000`.
function readMarkerBoundTime(bound: string): string | null {
  const match = /^timestamp=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)$/.exec(bound);
  const ms = match ? serverTimeMs(match[1]) : NaN;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

// The channel `line` takes `nick` out of: its own PART, or a KICK that names it.
function selfLeftChannel(line: string, nick: string | null): string | null {
  if (!nick || !/^(PART|KICK) /i.test(line.slice(lineHead(line).length))) return null;
  const msg = parseLine(line);
  if (!msg) return null;
  const who = msg.command === 'KICK' ? msg.params[1] : msg.source?.split('!')[0];
  if (!who || who.toLowerCase() !== nick.toLowerCase()) return null;
  return msg.params[0] || null;
}

function selfJoinChannel(line: string, nick: string | null): string | null {
  if (!nick || !/^JOIN /i.test(line.slice(lineHead(line).length))) return null;
  const msg = parseLine(line);
  const source = msg?.source?.split('!')[0];
  if (!msg || !source || source.toLowerCase() !== nick.toLowerCase()) return null;
  return msg.params[0] || null;
}

// Every client on the network with read markers hears a move, the one whose
// MARKREAD moved it included (the spec's reply). The :server: and system
// buffers and `=nick` DCC chats are not IRC targets and are never named to a client.
function dispatchReadMarker(move: ReadMarkerMove): void {
  const { networkId, target } = move;
  if (networkId == null || target.startsWith(':') || isDccChatTarget(target)) return;
  const set = registry.get(registryKey(move.userId, networkId));
  if (!set) return;
  // The apps mark read on every line into a focused buffer, so the time is
  // looked up only once a client here can take it.
  let param: string | undefined;
  for (const session of set) {
    if (!session.caps.has(CAP_READ_MARKER)) continue;
    param ??= readMarkerParam(networkId, target, move.lastReadId);
    session.sendReadMarker(target, param);
  }
}

// A control connection's view of away: it is bound to no network.
function allNetworksAway(userId: number): boolean {
  const away = new Set(
    listNetworkAwayStates(userId)
      .filter(isAwayRow)
      .map((r) => r.network_id),
  );
  const networks = listNetworksForUser(userId);
  return networks.length > 0 && networks.every((n) => away.has(n.id));
}

// Clients attached to a changed network hear a 305 or 306, so irssi and halloy
// stay in step; a control connection is reconciled with allNetworksAway. The
// client whose AWAY made the change sends its own reply.
function dispatchAway(change: AwayChange): void {
  const networks = new Set(change.networkIds);
  let allAway: boolean | undefined;
  for (const session of sessions) {
    if (session.userId !== change.userId || !session.isRegistered()) continue;
    if (session === change.origin) continue;
    if (session.isControlSession()) {
      allAway ??= allNetworksAway(change.userId);
      session.reconcileControlAway(allAway);
    } else if (networks.has(session.networkId)) {
      session.sendAwayReply(change.active);
    }
  }
}

// Clients that count as the user being here: on any network for auto-away
// (presence.ts), or on one, which is then left its CTCP requests
// (attachedIrcClients.ts).
function presentClientCount(userId: number, networkId?: number): number {
  let n = 0;
  for (const session of sessions) {
    if (session.userId !== userId || !session.countsAsPresent()) continue;
    if (networkId === undefined || session.networkId === networkId) n += 1;
  }
  return n;
}

// Clients bound to a deleted network are closed, as soju and ZNC close theirs;
// the user's other clients hear of the change.
function dispatchNetworkChange(userId: number, networkId: number): void {
  let network: Network | undefined;
  let read = false;
  for (const session of sessions) {
    if (session.userId !== userId || !session.isRegistered()) continue;
    if (!read) {
      network = getNetwork(networkId, userId);
      read = true;
    }
    if (!network && session.networkId === networkId) session.closeWithError('Network removed');
    else session.onNetworkChanged(networkId, network);
  }
}

function dispatchIrcEvent(event: Record<string, unknown>): void {
  const userId = Number(event.userId);
  const networkId = Number(event.networkId);
  if (!userId || !networkId) return;
  const type = String(event.type || '');
  // The engine link dropped or came back while the IRC socket stayed open
  // (IrcConnection's `engineLink`): the network never moved, so no client hears it.
  if (type === 'state' && event.engineLink) return;
  // A -notify client tracks all of the user's networks, attached or not, so
  // this precedes the per-network return below.
  if (type === 'state') dispatchNetworkChange(userId, networkId);
  const set = registry.get(registryKey(userId, networkId));
  if (!set || set.size === 0) return;
  if (type === 'state') {
    const state = String(event.state || '');
    const error = typeof event.error === 'string' ? event.error : '';
    // Deleting from a Set mid-iteration is safe; handlers only ever remove.
    for (const session of set) session.onUpstreamState(state, error);
    return;
  }
  // A client whose attach burst held NAMES back gets them now. A list published
  // while members are still pending is not it.
  if (type === 'names' && !event.membersPending) {
    const target = typeof event.target === 'string' ? event.target : '';
    if (target) for (const session of set) session.onNamesHeard(target);
    return;
  }
  // The upstream never echoes a self-originated line (web UI, MCP, another
  // attached client), so it is synthesized.
  if (!event.self) return;
  // A history backfill's batch is kept from the clients, own lines included (#1283).
  if (event.replay) return;
  if (type !== 'message' && type !== 'action' && type !== 'notice') return;
  // A notice stored in the server buffer (chat.notice_buffer, #1174) carries
  // the line as sent; clients are given that.
  const sentTo = event.sentTo as { target?: unknown; text?: unknown } | undefined;
  if (typeof sentTo?.target === 'string' && typeof sentTo.text === 'string') {
    event = { ...event, target: sentTo.target, text: sentTo.text };
  }
  // A STATUSMSG line (#1408) is stored on the channel; clients are given the
  // target it went to (`@#chan`), which also keys the sender's echo.
  if (typeof event.statusmsg === 'string' && typeof event.target === 'string') {
    event = { ...event, target: event.statusmsg + event.target };
  }
  const target = typeof event.target === 'string' ? event.target : '';
  // `=nick` is a DCC chat buffer, not an IRC target: echoed, a client would open
  // a query named `=alice` and a reply typed there would go onto the wire.
  if (!target || target.startsWith(':server:') || isDccChatTarget(target)) return;
  const text = typeof event.text === 'string' ? event.text : '';
  if (!text) return;
  const time = typeof event.time === 'string' ? event.time : null;
  // The msgid from the network's echo (echo-message), so the client has the id
  // history will give it.
  const msgid = networkMsgid(event);
  // No reply tag on an E2E line: its reply went out without tags, and history
  // does not replay one there (!row.e2e).
  const replyTo = event.replyTo as { msgid?: unknown } | undefined;
  const replyMsgid =
    !event.e2e && typeof replyTo?.msgid === 'string' && replyTo.msgid ? replyTo.msgid : undefined;
  const kept = storedTags(event.tags);
  for (const session of set) {
    session.deliverSelfEcho(type, target, text, time, msgid, replyMsgid, kept);
  }
}

/**
 * For account recovery (#855): a session authenticates once at login, so an
 * attached client would otherwise keep sending as the recovered account.
 */
export function dropSessionsForUser(userId: number, reason: string): void {
  for (const session of sessions) {
    // Not gated on isRegistered(): a SASL login sets userId before CAP END, and
    // a stalled session could finish registering after the recovery (#914).
    if (session.userId === userId) session.closeWithError(reason);
  }
}

/**
 * Closes the sessions that authenticated with the token, registered or not, so
 * a revoked token stops working on connections already open (#914).
 */
export function dropSessionsForApiToken(tokenId: number, reason: string): void {
  for (const session of sessions) {
    if (session.apiTokenId === tokenId) session.closeWithError(reason);
  }
}

let server: net.Server | tls.Server | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let certReloadTimer: ReturnType<typeof setInterval> | null = null;
// Paths and fingerprint of the live TLS cert, for the reload poll. null =
// plaintext listener.
let bouncerTlsState: {
  certPath: string;
  keyPath: string;
  fingerprint: string;
  source: 'configured' | 'self-signed';
} | null = null;

let onIrcEvent: ((event: Record<string, unknown>) => void) | null = null;
let onReadMarker: ((move: ReadMarkerMove) => void) | null = null;
let onAway: ((change: AwayChange) => void) | null = null;
let onUserDisposed: ((payload: { userId: number }) => void) | null = null;
let onUserSuspended: ((payload: { userId: number }) => void) | null = null;
let onNetworkChanged: ((payload: { userId: number; networkId: number }) => void) | null = null;

// MONITOR list ceiling, as soju has. The network's own limit trims the list
// sooner while it is up; this bounds it while the network is down.
export function maxMonitorPerClient(): number {
  const n = Number(process.env.LURKER_BOUNCER_MAX_MONITOR);
  if (!Number.isFinite(n) || n <= 0) return 1000;
  return Math.floor(n);
}

// Backstop against fd/memory exhaustion: a valid login can otherwise open
// arbitrarily many sessions. Per-user counts across all networks.
export function maxSessionsPerUser(): number {
  const n = Number(process.env.LURKER_BOUNCER_MAX_SESSIONS_PER_USER);
  if (!Number.isFinite(n) || n <= 0) return 32;
  return Math.floor(n);
}

export function maxSessionsTotal(): number {
  const n = Number(process.env.LURKER_BOUNCER_MAX_SESSIONS);
  if (!Number.isFinite(n) || n <= 0) return 512;
  return Math.floor(n);
}

function isLoopbackBind(host: string | undefined): boolean {
  const h = (host ?? bouncerBindHost() ?? '').trim();
  return h === '127.0.0.1' || h === '::1' || h === 'localhost';
}

interface ResolvedTls {
  cert: Buffer;
  key: Buffer;
  certPath: string;
  keyPath: string;
  source: 'configured' | 'self-signed';
  fingerprint: string;
}

// The operator's cert (LURKER_BOUNCER_TLS_CERT/KEY), else a self-signed one
// persisted in the data dir. null only when TLS is disabled.
async function resolveBouncerTls(): Promise<ResolvedTls | null> {
  if (bouncerTlsDisabled()) return null;
  const envCert = (process.env.LURKER_BOUNCER_TLS_CERT || '').trim();
  const envKey = (process.env.LURKER_BOUNCER_TLS_KEY || '').trim();
  // One of the pair set is likely a typo: warn before falling back to self-signed.
  if (Boolean(envCert) !== Boolean(envKey)) {
    fallbackWarn(
      'LURKER_BOUNCER_TLS_CERT and LURKER_BOUNCER_TLS_KEY must BOTH be set to use your own certificate — only one is set',
    );
  } else if (envCert && envKey) {
    // An unreadable or mismatched pair would start a listener whose every
    // handshake fails; fall back to self-signed.
    try {
      const cert = fs.readFileSync(envCert);
      const key = fs.readFileSync(envKey);
      if (keyMatchesCert(cert, key)) {
        return {
          cert,
          key,
          certPath: envCert,
          keyPath: envKey,
          source: 'configured',
          fingerprint: certFingerprint(cert),
        };
      }
      fallbackWarn('the configured TLS certificate and key do not match');
    } catch (e) {
      fallbackWarn(`could not read the configured TLS certificate/key (${(e as Error).message})`);
    }
  }
  const { certPath, keyPath } = await loadOrCreateSelfSignedCert();
  const cert = fs.readFileSync(certPath);
  const key = fs.readFileSync(keyPath);
  return {
    cert,
    key,
    certPath,
    keyPath,
    source: 'self-signed',
    fingerprint: certFingerprint(cert),
  };
}

function fallbackWarn(reason: string): void {
  const msg = `${reason} — falling back to a self-signed certificate.`;
  console.warn(`[bouncer] ${msg}`);
  systemLog.log({ scope: 'bouncer', text: msg });
}

// Hot-swaps a renewed cert into the running server. Polled rather than
// fs.watch: a fingerprint check survives certbot's atomic symlink renames.
export function reloadBouncerTls(): 'reloaded' | 'unchanged' | 'skipped' | 'error' {
  if (!server || !bouncerTlsState || !('setSecureContext' in server)) return 'skipped';
  try {
    const cert = fs.readFileSync(bouncerTlsState.certPath);
    const fingerprint = certFingerprint(cert);
    if (fingerprint === bouncerTlsState.fingerprint) return 'unchanged';
    const key = fs.readFileSync(bouncerTlsState.keyPath);
    // A poll can land after the cert was replaced but before the key, and
    // setSecureContext does not validate the pair. The fingerprint is left alone
    // so the next poll retries.
    if (!keyMatchesCert(cert, key)) {
      console.warn(
        '[bouncer] new TLS cert does not match the key on disk yet — keeping current cert',
      );
      return 'error';
    }
    (server as tls.Server).setSecureContext({ cert, key });
    bouncerTlsState.fingerprint = fingerprint;
    // Settings → Bouncer shows the fingerprint for members to pin, so a renewal
    // has to move it.
    setBouncerTlsState({ selfSigned: bouncerTlsState.source === 'self-signed', fingerprint });
    console.log(`[bouncer] reloaded TLS certificate (SHA-256 ${fingerprint})`);
    systemLog.log({
      scope: 'bouncer',
      text: `Reloaded TLS certificate — new fingerprint: ${fingerprint}`,
    });
    return 'reloaded';
  } catch (e) {
    // A partial write mid-renewal, say; the next poll retries.
    console.warn(
      `[bouncer] TLS cert reload check failed (keeping current): ${(e as Error).message}`,
    );
    return 'error';
  }
}

export async function startBouncer(
  port: number = bouncerPort(),
  host?: string,
): Promise<net.Server | tls.Server | null> {
  // null when already running: a caller awaiting 'listening' on a returned
  // server would wait forever.
  if (server) return null;
  const tlsInfo = await resolveBouncerTls();
  // Another call may have started the server during the await.
  if (server) return null;
  const onConnection = (socket: net.Socket) => {
    // An unauthenticated flood is otherwise bounded only by the registration
    // timeout and the OS.
    if (sessions.size >= maxSessionsTotal()) {
      socket.end('ERROR :Bouncer connection limit reached\r\n');
      return;
    }
    sessions.add(new BouncerSession(socket));
  };
  if (tlsInfo) {
    server = tls.createServer({ cert: tlsInfo.cert, key: tlsInfo.key }, onConnection);
    bouncerTlsState = {
      certPath: tlsInfo.certPath,
      keyPath: tlsInfo.keyPath,
      fingerprint: tlsInfo.fingerprint,
      source: tlsInfo.source,
    };
    setBouncerTlsState({
      selfSigned: tlsInfo.source === 'self-signed',
      fingerprint: tlsInfo.fingerprint,
    });
    certReloadTimer = setInterval(() => reloadBouncerTls(), CERT_RELOAD_INTERVAL_MS);
    certReloadTimer.unref?.();
  } else {
    server = net.createServer(onConnection);
    bouncerTlsState = null;
    setBouncerTlsState(null);
  }
  server.on('error', (err) => {
    console.warn(`[bouncer] listener error: ${(err as Error).message}`);
  });
  server.listen(port, host, () => {
    const mode = tlsInfo ? `TLS (${tlsInfo.source})` : 'PLAINTEXT';
    console.log(`[bouncer] IRC bouncer listening on ${host || '0.0.0.0'}:${port} — ${mode}`);
    systemLog.log({ scope: 'bouncer', text: `IRC bouncer listening on port ${port} — ${mode}` });
    if (tlsInfo) {
      const pin =
        tlsInfo.source === 'self-signed'
          ? ' (self-signed — verify/pin this fingerprint in your IRC client)'
          : '';
      console.log(`[bouncer] TLS certificate SHA-256: ${tlsInfo.fingerprint}${pin}`);
      systemLog.log({
        scope: 'bouncer',
        text: `TLS certificate fingerprint (SHA-256): ${tlsInfo.fingerprint}${pin}`,
      });
    } else if (!isLoopbackBind(host)) {
      const warning =
        'SECURITY: bouncer is running WITHOUT TLS on a non-loopback address — login credentials travel in the clear. Remove LURKER_BOUNCER_TLS=off, or bind to 127.0.0.1 behind a tunnel/VPN.';
      console.warn(`[bouncer] ${warning}`);
      systemLog.log({ scope: 'bouncer', text: warning });
    }
  });

  onIrcEvent = (event) => dispatchIrcEvent(event as Record<string, unknown>);
  ircManager.on('event', onIrcEvent);
  onReadMarker = (move) => dispatchReadMarker(move);
  ircManager.on('read-marker', onReadMarker);
  onAway = (change) => dispatchAway(change);
  ircManager.on('away', onAway);
  setPresenceSource('irc', presentClientCount);
  setAttachedIrcClientCounter(presentClientCount);
  onUserDisposed = ({ userId }) => dropSessionsForUser(userId, 'Account removed');
  onUserSuspended = ({ userId }) => dropSessionsForUser(userId, 'Account paused');
  ircManager.on('user-disposed', onUserDisposed);
  ircManager.on('user-suspended', onUserSuspended);
  onNetworkChanged = ({ userId, networkId }) => dispatchNetworkChange(userId, networkId);
  ircManager.on('network-changed', onNetworkChanged);

  heartbeatTimer = setInterval(() => {
    const now = Date.now();
    for (const session of sessions) session.heartbeat(now);
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();
  return server;
}

export function stopBouncer(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (certReloadTimer) {
    clearInterval(certReloadTimer);
    certReloadTimer = null;
  }
  bouncerTlsState = null;
  setBouncerTlsState(null);
  if (onIrcEvent) {
    ircManager.off('event', onIrcEvent);
    onIrcEvent = null;
  }
  if (onReadMarker) {
    ircManager.off('read-marker', onReadMarker);
    onReadMarker = null;
  }
  if (onAway) {
    ircManager.off('away', onAway);
    onAway = null;
  }
  setPresenceSource('irc', null);
  setAttachedIrcClientCounter(null);
  if (onUserDisposed) {
    ircManager.off('user-disposed', onUserDisposed);
    onUserDisposed = null;
  }
  if (onUserSuspended) {
    ircManager.off('user-suspended', onUserSuspended);
    onUserSuspended = null;
  }
  if (onNetworkChanged) {
    ircManager.off('network-changed', onNetworkChanged);
    onNetworkChanged = null;
  }
  for (const session of sessions) session.destroy('Server shutting down');
  if (server) {
    try {
      server.close();
    } catch {
      /* ignore */
    }
    server = null;
  }
}
