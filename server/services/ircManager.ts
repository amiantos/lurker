// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { EventEmitter } from 'events';
import { planChannelRejoins } from './channelRejoins.js';
export { planChannelRejoins };
import { IrcConnection, TYPING_STATES } from './ircConnection.js';
import type { SendHooks } from './ircConnection.js';
import {
  EngineLink,
  engineConfigured,
  engineConnectionId,
  isOurConnectionId,
} from './engineLink.js';
import * as systemLog from './systemLog.js';
import connectScheduler from './connectScheduler.js';
import restoreGate from './restoreGate.js';
import { listNetworksForUser, getNetwork, setNetworkUserDisconnected } from '../db/networks.js';
import { listUserMetadataCache } from '../db/userMetadataCache.js';
import { userMetadataView, METADATA_ABSENT_SNAPSHOT_DAYS } from './ircMetadata.js';
import { avatarClientUrl } from './avatarProxy.js';
import type { Network } from '../db/networks.js';
import {
  ensureOpen as ensureOpenBuffer,
  getBuffer,
  setAutojoin as setBufferAutojoin,
  setChannelKey as setBufferChannelKey,
  deleteBuffer,
  listAutojoinChannels,
  networkCasemapping,
} from '../db/buffers.js';
import { redactSendTarget, hasMessageForTarget, replySendMsgid } from '../db/messages.js';
import {
  DCC_ACTIVE_STATES,
  deleteQueuedXdcc,
  getDccTransfer,
  removeXdccPacks,
  markDccCancelled,
  updateDccTransferState,
  type DccTransferRow,
} from '../db/dccTransfers.js';
import { dccFileBytes } from './dccPaths.js';
import { findUserById, restrictionsOf } from '../db/users.js';
import { ACCOUNT_REFUSAL, PROXY_REFUSAL, networkRefusal } from './networkPolicy.js';
import {
  foldHost,
  UNRESTRICTED,
  type AccountRestrictions,
} from '../../shared/accountRestrictions.js';
import { effectiveSetting } from './settingsService.js';
import {
  getNetworkAwayState,
  listNetworkAwayStates,
  isAwayRow,
  writeAwayMarker,
  writeBackMarker,
} from '../db/networkAwayState.js';
import { getReadState, setReadState } from '../db/bufferReads.js';
import { listPinnedForUser } from '../db/pinnedBuffers.js';
import { listCollapsedForUser } from '../db/nicklistCollapsed.js';
import { listChannelNotifyForUser } from '../db/channelNotify.js';
import { listAllRulesForUser } from '../db/ignoredMasks.js';
import type { IgnoreRuleRow, IgnoreRuleInput } from '../db/ignoredMasks.js';
import ignoreRulesService from './ignoreRulesService.js';
import {
  listForUserGrouped as listNickNotesGrouped,
  setNote as setNickNoteRow,
  getNote as getNickNoteRow,
} from '../db/nickNotes.js';
import type { NoteResult } from '../db/nickNotes.js';
import {
  listNickMetadataGrouped,
  setNickMetadata as setNickMetadataRow,
  resetNickMetadata as resetNickMetadataRow,
} from '../db/nickMetadata.js';
import type { NickMetadataValues } from '../../shared/nickMetadata.js';
import {
  listForUserGrouped as listRelayBotsGrouped,
  setRelayBot as setRelayBotRow,
  removeRelayBot as removeRelayBotRow,
} from '../db/relayBots.js';
import type { RelayBotResult } from '../db/relayBots.js';
import { unfavoriteBuffer } from '../db/favoriteBuffers.js';
import { e2eManager } from './e2e/manager.js';
import { contextKey, isChannelContext } from './e2e/context.js';
import { e2eDbg } from './e2e/debug.js';
import fishManager from './fish/manager.js';
import type { FishKey } from '../db/fishKeys.js';
import { splitAction, splitSay } from './messageSplit.js';
import db from '../db/index.js';
import { reactionSendTarget } from '../db/reactions.js';
import { isDccChatTarget, dccChatPeer } from '../../shared/channels.js';
import {
  dccChatHostFor,
  dccChatHostsFor,
  dccChatHostsForUser,
  dccChatKey,
  type DccChatHost,
} from './dccChatSessions.js';

// A buffer's read pointer moved forward: what markRead emits as 'read-marker'.
export interface ReadMarkerMove {
  userId: number;
  networkId: number | null;
  target: string;
  lastReadId: number;
}

// Which networks an /away or /back covers: one network, or every network the
// account has (#994).
export type AwayScope = number | 'all';

// The scope an /away or /back asked for. `networkId` is the network it was
// typed on, if any; `all` is the -all (true) or -one (false) flag, if given.
// No flag follows the away.all_networks setting, and no network means every
// network: an older app, or luir, sends its away frame without one.
export function resolveAwayScope(
  userId: number,
  networkId: number | null | undefined,
  all?: boolean,
): AwayScope {
  if (networkId == null) return 'all';
  const everywhere = all ?? !!effectiveSetting(userId, 'away.all_networks');
  return everywhere ? 'all' : networkId;
}

// Away turned on or off on some of the account's networks: what setAway and
// clearAway emit as 'away'. `networkIds` are the networks whose state flipped.
// `origin` is whatever asked for the change, if it passed itself.
export interface AwayChange {
  userId: number;
  networkIds: number[];
  active: boolean;
  origin?: unknown;
}

// RPE2E is wired for real IRC channels only in this phase (#382). DM
// pseudochannels (`@ident@host`) need the peer's server-stamped handle resolved
// at send time, which the outbound path doesn't have yet — they're a fast-follow.

// The part of a network_away_state row the in-memory shape is made from.
interface AwayStateRow {
  away_datetime: string | null;
  back_datetime: string | null;
  away_message: string | null;
  auto_set: number | null;
}

// Translate a network_away_state row into the in-memory shape IrcConnection
// holds. Used both for seeding a brand-new connection on construction and
// when a returning client triggers a snapshot.
function awayStateFromRow(row: AwayStateRow | null) {
  if (!row || !row.away_datetime) {
    return { active: false, message: null, since: null, autoSet: false, backAt: null };
  }
  return {
    active: !row.back_datetime,
    message: row.away_message,
    since: row.away_datetime,
    autoSet: !!row.auto_set,
    backAt: row.back_datetime,
  };
}

// Where an away change landed, for the system log: " on Libera" for one
// network, " on N networks" for several.
function awayWhere(networks: Network[]): string {
  if (networks.length === 1) return ` on ${networks[0].name}`;
  return networks.length > 1 ? ` on ${networks.length} networks` : '';
}

/**
 * What a sender wants to know about each wire line of a message (#1149): that
 * it went (`sent`), or that it never will (`dropped`): lost with its socket,
 * or not sent by Lurker's own decision, which alone comes with a reason. The
 * text is the line's body as the sender's chunking cut it — what the bouncer
 * keys its echoes by — or, for an E2E message, the whole plaintext.
 */
export interface LineHooks {
  sent?: (text: string) => void;
  /** `why`: set when Lurker itself decided not to send it (SendHooks.onDropped). */
  dropped?: (text: string, why?: string) => void;
}

// `row`: publishes the sender's own row when the line goes (SendHooks.row);
// none where the server's echo will be the row.
function lineHooks(
  hooks: LineHooks | undefined,
  text: string,
  row?: () => void,
): SendHooks | undefined {
  if (!hooks && !row) return undefined;
  return {
    onSent: () => hooks?.sent?.(text),
    onDropped: (why) => hooks?.dropped?.(text, why),
    row,
  };
}

/**
 * Whether a network is one the bulk paths bring up on their own: at boot, when
 * an account is un-paused, when a restriction lifts. "Reconnect automatically"
 * says yes; a disconnect the user asked for says no until they connect again
 * (#1588), because that setting is about restarts and outages, not about
 * overruling them.
 */
function comesBackUnasked(network: Network): boolean {
  return !!network.autoconnect && !network.user_disconnected;
}

function engineHolds(userId: number, networkId: number): boolean {
  return engineConfigured() && EngineLink.shared().holds(engineConnectionId(userId, networkId));
}

// The cached records of a network with no live connection, as its snapshot
// shows them (#1246): IrcConnection.metadataInSnapshot's window, from the rows.
function offlineUserMetadata(networkId: number): Record<string, unknown> {
  const cutoff = new Date(Date.now() - METADATA_ABSENT_SNAPSHOT_DAYS * 86_400_000).toISOString();
  const out: Record<string, unknown> = {};
  try {
    for (const row of listUserMetadataCache(networkId, { absentSinceAfter: cutoff })) {
      out[row.nickLower] = userMetadataView(row.record, avatarClientUrl);
    }
  } catch (e) {
    console.warn('[metadata] cache read failed:', (e as Error)?.message || e);
  }
  return out;
}

class IrcManager extends EventEmitter {
  byUser: Map<number, Map<number, IrcConnection>>;
  // The link whose 'ready' and 'held' events reconcile listens on — held so a
  // link replaced under us (tests rebuild the singleton) is hooked afresh
  // rather than left to the listeners on its predecessor.
  private reconcileHookedLink: EngineLink | null = null;
  // Why each network's last connection attempt failed, until it next connects:
  // the `error` a failing attempt's state event carries (IrcConnection.setState),
  // read off the event stream.
  // Held here rather than on the connection, because a connect refused over the
  // network's settings drops its connection from the map as it reports why.
  // `seq` counts the times a reason was recorded, so a caller can tell a fresh
  // failure from the one it already knew — the same host refusing the same
  // certificate twice reads identically.
  private connectionErrors = new Map<number, Map<number, { text: string; seq: number }>>();
  private connectionErrorSeq = 0;

  constructor() {
    super();
    this.byUser = new Map();
    // The first listener, so an error is recorded before anyone reading it
    // hears the event.
    this.on('event', (event) => this.noteConnectionError(event));
  }

  connectionError(userId: number, networkId: number): string | null {
    return this.connectionErrors.get(userId)?.get(networkId)?.text ?? null;
  }

  /** Which recording the current reason is, or 0 for none. Only identity matters. */
  connectionErrorSeqFor(userId: number, networkId: number): number {
    return this.connectionErrors.get(userId)?.get(networkId)?.seq ?? 0;
  }

  private noteConnectionError(event: {
    type: string;
    userId: number;
    networkId: number;
    [key: string]: unknown;
  }): void {
    if (event.type !== 'state') return;
    const { userId, networkId } = event;
    if (typeof event.error === 'string' && event.error) {
      let errors = this.connectionErrors.get(userId);
      if (!errors) {
        errors = new Map();
        this.connectionErrors.set(userId, errors);
      }
      this.connectionErrorSeq += 1;
      errors.set(networkId, { text: event.error, seq: this.connectionErrorSeq });
    } else if (event.state === 'connected') {
      this.forgetConnectionError(userId, networkId);
    }
  }

  // Drops the account's entry with its last error, so an account whose errors
  // have all cleared holds nothing.
  private forgetConnectionError(userId: number, networkId: number): void {
    const errors = this.connectionErrors.get(userId);
    if (!errors?.delete(networkId)) return;
    if (errors.size === 0) this.connectionErrors.delete(userId);
  }

  // A network row was created, edited or deleted. The bouncer tells its
  // bouncer-networks-notify clients; call it once the row is written (or gone).
  networkChanged(userId: number, networkId: number): void {
    const network = getNetwork(networkId, userId);
    if (!network) this.forgetConnectionError(userId, networkId);
    // Most of a network edit waits for the next connect (host, nick, the
    // credentials); what can apply to the live connection does so here.
    else this.getConnection(userId, networkId)?.networkEdited(network);
    this.emit('network-changed', { userId, networkId });
  }

  connectionsForUser(userId: number): Map<number, IrcConnection> {
    let m = this.byUser.get(userId);
    if (!m) {
      m = new Map();
      this.byUser.set(userId, m);
    }
    return m;
  }

  getConnection(userId: number, networkId: number): IrcConnection | null {
    return this.byUser.get(userId)?.get(networkId) || null;
  }

  // Resolve a connection we may actually WRITE to. `getConnection() !== null` is
  // a different question: since the auto-reconnect overhaul a dropped network
  // keeps its IrcConnection in the map for the whole outage while the retry
  // controller backs off, so the object outlives the socket. irc-framework's
  // Connection.write() then returns false and DROPS the line, which is invisible
  // from here — so anything that reports success (or worse, persists a self row)
  // off a non-null connection is lying about a message that never left the
  // process (#809).
  //
  // Reads of already-materialised state (topic, membership) deliberately do NOT
  // go through here: last-known state is stale, not a lie, and refusing it
  // mid-reconnect would be strictly less useful. See verbs/liveConn.ts, which
  // delegates here so the writable test has one definition.
  writableConnection(userId: number, networkId: number): IrcConnection | null {
    const conn = this.getConnection(userId, networkId);
    return conn && conn.state === 'connected' ? conn : null;
  }

  listConnections(userId: number): IrcConnection[] {
    return Array.from(this.connectionsForUser(userId).values());
  }

  initForUser(userId: number): void {
    // Bulk path — cold-start autoconnect (via initAll) and un-pause resume. The
    // herd of connects this fans out is exactly what issue #236 throttles, so
    // route it through the per-host scheduler. Interactive single-network
    // connect/reconnect routes call startNetwork directly (deferrable omitted)
    // and stay immediate.
    for (const network of listNetworksForUser(userId)) {
      if (!comesBackUnasked(network)) continue;
      this.startNetwork(userId, network.id, { deferrable: true });
    }
  }

  initAll(): void {
    const userIds = db
      .prepare('SELECT DISTINCT user_id AS id FROM networks')
      .all()
      .map((r) => (r as { id: number }).id);
    for (const id of userIds) this.initForUser(id);
    if (engineConfigured()) {
      this.reconcileEngine();
      // Again whenever the link (re)connects — an engine that answered after
      // the boot-time wait, or came back from an outage, reports a fresh held
      // list — and whenever the engine offers a session after that: one whose
      // previous link was still on the books at hello and has since let go.
      const link = EngineLink.shared();
      if (this.reconcileHookedLink !== link) {
        this.reconcileHookedLink = link;
        link.on('ready', () => this.reconcileEngine());
        link.on('held', (id: string) => this.reconcileHeld(link, id));
      }
    }
  }

  // Engine mode: every socket the engine holds that no connection here speaks
  // for. The previous process had it open — manually, or before the network was
  // deleted or the account paused — and a held socket is a stronger statement
  // of intent than the autoconnect flag, so it is ADOPTED (startNetwork, which
  // attaches) whenever policy still allows, and closed when it doesn't: a
  // paused account must not stay on IRC because the engine held the door.
  reconcileEngine(): void {
    const link = EngineLink.shared();
    if (link.state !== 'ready') return;
    for (const id of link.held) this.reconcileHeld(link, id);
  }

  // One held session: adopt it, close it, or leave it to the connection that
  // already speaks for it.
  private reconcileHeld(link: EngineLink, id: string): void {
    // The engine only offers us our own instance's sessions, but this is
    // where a foreign id would do its damage — parsed into someone else's
    // rowids and adopted as ours — so check the prefix here too rather than
    // trusting the other side to have filtered.
    if (!isOurConnectionId(id)) {
      console.warn(`[lurker] engine offered ${id}, which is not this instance's — ignoring`);
      return;
    }
    const m = /^[0-9a-f]+:(\d+):(\d+)$/.exec(id);
    if (!m) return;
    const userId = Number(m[1]);
    const networkId = Number(m[2]);
    if (this.getConnection(userId, networkId)) return;
    const gate = this.connectGate(userId, networkId);
    if (gate.ok && gate.network.user_disconnected) {
      // The user disconnected this network, but the QUIT never reached the
      // engine: the link was down when they asked. Adopting the socket would
      // put them back on IRC against what they asked for (#1588).
      systemLog.log({
        userId,
        scope: `net:${gate.network.name}`,
        fields: { networkId },
        text: 'Closing the connection the engine kept open: you disconnected this network',
      });
      link.requestClose(id);
    } else if (gate.ok) {
      systemLog.log({
        userId,
        scope: `net:${gate.network.name}`,
        fields: { networkId },
        text: 'Adopting the connection the engine kept open',
      });
      this.startNetwork(userId, networkId);
    } else {
      console.warn(`[lurker] engine holds ${id} but ${gate.reason} — closing it`);
      // requestClose, not a bare send: the link can drop between the check
      // above and here, and a policy close that silently evaporates leaves a
      // paused account on IRC. The queue is also what makes this decision
      // stick — EngineLink flushes pending closes before it emits 'ready',
      // i.e. before anything can decide those sockets are worth adopting.
      link.requestClose(id);
    }
  }

  /**
   * May this user hold a live IRC connection to this network, right now?
   *
   * THE connect gate. Every path that opens a socket clears it here rather than
   * repeating the checks:
   *
   * - The network still exists and belongs to this user. (A retry's backoff can
   *   outlive the row it was scheduled for.)
   * - Paused accounts never hold a live IRC connection. This is the linchpin of
   *   the pause feature — it covers boot-time autoconnect (initForUser →
   *   initAll), the explicit connect/reconnect routes, restartNetwork, and
   *   (since #616) the auto-reconnect controller's own retries. The boundary
   *   guards (REST/WS) exist only to return a clean "account paused" instead of
   *   a silent no-op.
   * - The instance network lockdown (#298). Gating only the create route would
   *   leave it trivially bypassable by anyone who already had the network — and
   *   would do nothing at all on the next restart, when initAll reconnects it.
   *
   * The refusal reason is human-readable because auto-reconnect shows it to the
   * user: a connection that stops retrying has to say why, or it reads as a bug.
   *
   * Hands back the network row it had to read anyway. startNetwork needs the same
   * row immediately afterwards, and re-reading would double the synchronous
   * SQLite work on every connect and autoconnect — the boot-time fan-out across
   * every network of every user is exactly the path #460 showed can starve the
   * event loop.
   */
  connectGate(
    userId: number,
    networkId: number,
  ): { ok: true; network: Network } | { ok: false; reason: string } {
    const user = findUserById(userId);
    if (user?.is_paused) return { ok: false, reason: 'this account is paused' };
    const network = getNetwork(networkId, userId);
    if (!network) return { ok: false, reason: 'this network no longer exists' };
    // The row just read, not the id: this runs once per network at boot.
    const refusal = networkRefusal(network.host, user ? restrictionsOf(user) : userId);
    if (refusal) {
      return {
        ok: false,
        reason:
          refusal === ACCOUNT_REFUSAL
            ? `${network.host} is not permitted for this account`
            : `${network.host} is not permitted by this instance`,
      };
    }
    return { ok: true, network };
  }

  /**
   * connectGate for the auto-reconnect path, plus the bookkeeping a refusal
   * implies (#616).
   *
   * Dropping the connection from the map is the load-bearing half. A refused
   * retry leaves an IrcConnection that is disconnected and will never retry
   * again — and startNetwork is a documented no-op when a connection object
   * already exists, "even if it's in a disconnected state" (see restartNetwork).
   * Leaving it there would mean the network never comes back after the condition
   * clears: resumeUser → initForUser → startNetwork would find the corpse and
   * return it, and the /connect route would answer `ok: true` having done
   * nothing. That would trade #616's "reconnect resurrects a forbidden
   * connection" for a worse "connection never returns after unpause".
   *
   * Deleting here (before the connection publishes its refusal) is safe: the
   * event path is the onEvent closure, not a map lookup, so the client still
   * receives the error and the terminal 'disconnected' state.
   */
  private gateReconnect(
    userId: number,
    networkId: number,
  ): { ok: true } | { ok: false; reason: string } {
    const gate = this.connectGate(userId, networkId);
    if (!gate.ok) this.connectionsForUser(userId).delete(networkId);
    // The network row goes no further: the retry reconnects the IrcConnection it
    // already has, rather than building one from a fresh row.
    return gate.ok ? { ok: true } : gate;
  }

  startNetwork(
    userId: number,
    networkId: number,
    opts: { deferrable?: boolean } = {},
  ): IrcConnection | null {
    const gate = this.connectGate(userId, networkId);
    if (!gate.ok) return null;
    const network = gate.network;
    let conn = this.getConnection(userId, networkId);
    if (conn) return conn;

    conn = new IrcConnection({
      network,
      onEvent: (event) => this.emit('event', event),
      onUserFrame: (frame) => this.emit('user-frame', userId, frame),
      onNetworkSaved: () => this.networkChanged(userId, networkId),
      // #1085: the queue moves on the connection mapped now, which may not be
      // the one whose receive just ended.
      pumpXdcc: () => this.getConnection(userId, networkId)?.pumpXdccQueue(),
      // #616: the retry controller asks this before each attempt opens a socket,
      // so a reconnect re-clears the same gates the initial connect did. Read
      // live (not captured), because pause/lockdown can change mid-backoff.
      reconnectGate: () => this.gateReconnect(userId, networkId),
      // Engine mode: a newer process claimed this connection. Drop the corpse
      // (and tear its timers down — the transport is already dead, so the QUIT
      // dispose() sends goes nowhere) so the next /connect builds afresh
      // instead of finding it and doing nothing.
      // A dial refused over configuration (a client certificate that cannot be
      // presented) never retries, and the fix is an edit to the network row —
      // so the object built from the OLD row must not outlive the refusal.
      onNeedsRebuild: () => {
        if (this.connectionsForUser(userId).get(networkId) !== conn) return;
        this.connectionsForUser(userId).delete(networkId);
        // Disposed, not just dropped, for the same reason onTakenOver does it:
        // once nothing holds a reference, stopNetwork/disposeNetwork can't
        // reach it — and a refused RECONNECT (an engine rolled back below the
        // certificate field) leaves a connection that still owns DCC sockets,
        // resume timers and a lag pinger.
        try {
          conn?.dispose('client certificate cannot be presented');
        } catch (_) {
          /* ignore */
        }
      },
      onTakenOver: () => {
        if (this.connectionsForUser(userId).get(networkId) === conn) {
          this.connectionsForUser(userId).delete(networkId);
          try {
            conn?.dispose('taken over by a newer process');
          } catch (_) {
            /* ignore */
          }
        }
      },
    });
    this.connectionsForUser(userId).set(networkId, conn);
    // Seed self-presence from the per-user truth before the IRC handshake. The
    // 'registered' handler in IrcConnection re-asserts AWAY off of this state,
    // so it must be in place before connect() resolves the socket. Safe to set
    // now even when the actual connect() is deferred — it only mutates
    // in-memory state and publishes (no AWAY emitted while disconnected).
    conn.applyAwayState(awayStateFromRow(getNetworkAwayState(networkId)));

    const connRef = conn;
    // Open the socket. Logged here (not at enqueue) so the "Starting connection"
    // line lands when the connect actually fires, and revalidated because a
    // deferred launch may have sat in the scheduler queue while the connection
    // was paused/suspended, disposed, stopped, or replaced by restartNetwork —
    // in every one of those cases the user's map no longer points at this exact
    // object, so we bail instead of opening an orphan socket.
    const launch = (): void => {
      if (this.getConnection(userId, networkId) !== connRef || connRef.disposed) return;
      // Engine mode: if the engine reports holding this connection, the CONNECT
      // about to go out is an attach — say so, rather than announce a dial.
      const held = engineHolds(userId, networkId);
      systemLog.log({
        userId,
        scope: `net:${network.name}`,
        fields: { networkId },
        text: held
          ? `Attaching to the connection the engine kept open to ${network.host}`
          : `Starting connection to ${network.host}:${network.port}${network.tls ? ' (TLS)' : ''}`,
      });
      connRef.connect();
    };
    // An attach registers nothing on the ircd, so the per-host dial stagger
    // has nothing to protect: engine-held sessions come back at once.
    if (opts.deferrable && !engineHolds(userId, networkId)) {
      // Stagger bulk (re)connects per destination host so a fleet-wide restart
      // doesn't flood one IRC network from our IP. See connectScheduler / #236.
      connectScheduler.schedule(network.host, launch);
    } else {
      launch();
    }
    // The rejoin list is where the user actually WAS (autojoin is written on
    // the join echo, never the request), so a forwarded/failed join can't
    // replay itself here. On a re-attach the pass waits for the replay to walk
    // the synthesised JOINs (onceRestored) and then joins only what the socket
    // is NOT in — a socket the engine registered on its own (no channels), or
    // one whose autojoin list grew while this process was away.
    const rejoin = (onlyMissing: boolean): void => {
      // Registered directly on the client, outside IrcConnection's gate, so it
      // checks for itself (#936): a network edit mid-registration disposes the
      // connection with the 001 already on its way, and the rejoin would log
      // an "Auto-joining" line for a connection that no longer exists.
      if (connRef.disposed) return;
      const joined = listAutojoinChannels(networkId)
        .filter((b) => !onlyMissing || !connRef.isChannelJoined(b.target))
        .map((b) => ({ name: b.target, key: b.key }));
      const names = joined.map((c) => c.name);
      if (names.length > 0) {
        systemLog.log({
          userId,
          scope: `net:${network.name}`,
          fields: { networkId },
          text: `Auto-joining ${names.length} ${names.length === 1 ? 'channel' : 'channels'}: ${names.join(', ')}`,
        });
      }
      for (const op of planChannelRejoins(joined)) connRef.join(op.channels, op.keys, 'high');
    };
    conn.client.on('registered', () => {
      if (connRef.restoring) connRef.onceRestored(() => rejoin(true));
      else rejoin(false);
    });

    return conn;
  }

  // `/flushq` (#1322): drop what the user sent on a network that still waits
  // in its send queue. How many messages; none on a network with no connection.
  flushSendQueue(userId: number, networkId: number): number {
    return this.getConnection(userId, networkId)?.flushSendQueue() ?? 0;
  }

  /**
   * The user asked to connect this network: the connect and reconnect routes,
   * the connect_network verb, a bouncer client attaching to it while it is
   * down. Ends a disconnect they asked for earlier, so
   * "Reconnect automatically" governs it again (#1588).
   *
   * Called BEFORE the caller's refusal check, and whether or not the connect
   * then succeeds: the user's last word on the network was "connect", so a
   * restriction lifting later should bring it back.
   *
   * Deliberately not part of startNetwork: a socket the engine kept open
   * (reconcileHeld) is not the user asking, and must not undo the disconnect.
   */
  connectAsked(userId: number, networkId: number): void {
    setNetworkUserDisconnected(networkId, userId, false);
  }

  stopNetwork(userId: number, networkId: number, reason?: string): void {
    // A person asked for this (see below), so it outlasts a restart: without
    // the mark the next boot would bring the network straight back for anyone
    // with "Reconnect automatically" on (#1588). Before the early return: a
    // network with no connection left to close was still told to stay down.
    setNetworkUserDisconnected(networkId, userId, true);
    const conn = this.getConnection(userId, networkId);
    if (!conn) return;
    systemLog.log({
      userId,
      scope: `net:${conn.network.name}`,
      fields: { networkId },
      text: reason ? `Stopping: ${reason}` : 'Stopping',
    });
    // userAsked: this is the one disconnect path that is always a person asking
    // (the REST endpoint and the disconnect_network verb), so it is the one
    // that writes the quit's own lines, or says so when it cancels a pending
    // retry.
    conn.disconnect(reason, { userAsked: true });
    this.connectionsForUser(userId).delete(networkId);
  }

  disposeNetwork(userId: number, networkId: number, reason?: string): void {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return;
    systemLog.log({
      userId,
      scope: `net:${conn.network.name}`,
      fields: { networkId },
      text: reason ? `Disposing: ${reason}` : 'Disposing',
    });
    conn.dispose(reason);
    this.connectionsForUser(userId).delete(networkId);
  }

  // Force a fresh connection: dispose the existing IrcConnection (if any) and
  // start a new one against the latest DB row: the user's explicit
  // "reconnect", and a bouncer client attaching to a network that is down.
  // (Saving an edit does not come through here; it waits for the next
  // connect.) startNetwork alone is a no-op when a connection object already
  // exists in the map, even one in a disconnected state.
  restartNetwork(
    userId: number,
    networkId: number,
    reason: string = 'reconnecting',
  ): IrcConnection | null {
    // A reconnect is a quit and a join, and the join leaves its line: so does
    // the quit (#1510). Before the dispose, which lets nothing more be written.
    this.getConnection(userId, networkId)?.announceOwnQuit(reason);
    this.disposeNetwork(userId, networkId, reason);
    return this.startNetwork(userId, networkId);
  }

  joinChannel(userId: number, networkId: number, name: string, key?: string): boolean {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return false;
    // Coerce the key to a safe string-or-undefined once, up front. The ws/HTTP
    // join payloads are unvalidated, so a non-string (e.g. a number) can reach
    // here — it must not flow into encryptSecret (which throws on a non-string
    // and, on the unguarded ws path, would take down the shared cell process).
    // An empty string coerces to undefined too, so a keyless re-join preserves
    // a stored key instead of wiping it (soju does the same); a key that no
    // longer applies is cleared by the MODE -k handler, not here.
    const safeKey = typeof key === 'string' && key !== '' ? key : undefined;
    // Nothing is persisted on the REQUEST: the buffers row (state=open,
    // autojoin=1, key) is written by the join echo, which is the only signal
    // the join actually landed on the channel we asked for. A forwarding
    // server (470) or a ban therefore leaves no row, no rejoin entry, and no
    // un-closable buffer behind. The key rides along in-memory until the echo.
    //
    // The exception is a channel we're demonstrably already in: the server
    // sends no JOIN echo for those, so waiting for one would hang forever and
    // /join on a closed-but-still-joined buffer would appear to do nothing.
    // Being in the channel is the same definitive signal the echo carries, so
    // write the row (and any key) directly — and do NOT stash the key, since
    // no echo will ever consume it and an orphaned stash would be misapplied
    // by some later join's echo.
    // Fold-aware (#707): '/join #ops{1}' while joined as '#ops[1]' on an
    // rfc1459 network IS the already-in case — a raw map probe would miss it,
    // stash a key no echo will consume, and hand the orphaned stash to the
    // next join's echo (the exact hazard above).
    let wireKey = safeKey;
    if (conn.isChannelJoined(name)) {
      ensureOpenBuffer(userId, networkId, name, {
        kind: 'channel',
        autojoin: true,
        ...(safeKey !== undefined ? { key: safeKey } : {}),
      });
    } else if (safeKey !== undefined) {
      conn.stashJoinKey(name, safeKey);
    } else {
      // Keyless and not in the channel: send the key on file, as the reconnect
      // rejoin does. A part or kick only clears autojoin, so without this the
      // Join Channel menu item, the invite toast and a bare /join all draw a
      // 475 on a parted +k channel (#873). ZNC does the same (CChan::JoinUser);
      // soju joins keyless. Nothing to stash, since the row already holds it.
      //
      // A key still stashed here belongs to an earlier keyed JOIN that got no
      // echo, most likely refused. Drop it, or this JOIN's echo would store the
      // refused key over the one that just worked.
      conn.takeStashedJoinKey(name);
      // decryptSecret throws on a key stored under a rotated key-id, and this
      // is the unguarded ws path, so an unreadable key means a keyless JOIN.
      try {
        wireKey = getBuffer(userId, networkId, name)?.key || undefined;
      } catch (_) {
        /* unreadable key: join without one */
      }
    }
    conn.join(name, wireKey);
    return true;
  }

  partChannel(userId: number, networkId: number, name: string, reason?: string): boolean {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return false;
    // Update-only: /part takes an arbitrary argument and is not gated on
    // membership (wsHub 'part'), so parting a channel we have no row for must
    // not create one — setAutojoin no-ops on an absent row.
    setBufferAutojoin(userId, networkId, name, false);
    // Don't touch the open/closed state here. The /close flow runs close +
    // partChannel back to back, so reopening the buffer inside partChannel
    // would silently undo the close; a rejoin's channel-joined echo is what
    // reopens a closed buffer.
    conn.part(name, reason);
    return true;
  }

  forgetChannel(userId: number, networkId: number, name: string): void {
    // With history the buffer (and its messages) must survive — just stop the
    // auto-rejoin and drop the stored key. Without history there is nothing
    // left to show, so the row itself goes — after dropping any favorite, so
    // the cascade can't leave a position hole (evictChannel does the same;
    // callers of this method must re-publish favorites if it mattered).
    if (hasMessageForTarget(networkId, name)) {
      setBufferAutojoin(userId, networkId, name, false);
      setBufferChannelKey(userId, networkId, name, null);
    } else {
      unfavoriteBuffer(userId, networkId, name);
      deleteBuffer(userId, networkId, name);
    }
  }

  // DCC transfer actions (#270 phase 2). Each loads the user-scoped row, finds the
  // connection for its network, and routes the action there (the connection holds
  // the live receiver + the WS push). Accept needs a live connection (it dials the
  // bot); reject/cancel fall back to a DB-only state flip when disconnected.
  acceptDccTransfer(
    userId: number,
    transferId: number,
  ): 'ok' | 'not-found' | 'not-connected' | 'not-pending' {
    const row = getDccTransfer(userId, transferId);
    if (!row) return 'not-found';
    // Only an unsolicited offer still awaiting a decision can be accepted. A row
    // that already moved on (receiving/completed/…) would be a silent no-op in
    // acceptPendingDcc, so reject it here and let the route surface a 409 rather
    // than a misleading 200 that looks successful to a stale client.
    if (row.state !== 'pending_approval') return 'not-pending';
    const conn = this.dccConnection(userId, row);
    if (!conn) return 'not-connected';
    conn.acceptPendingDcc(row);
    return 'ok';
  }

  rejectDccTransfer(userId: number, transferId: number): boolean {
    const row = getDccTransfer(userId, transferId);
    if (!row) return false;
    const conn = this.dccConnection(userId, row);
    // The connected path applies its own state guard; the disconnected DB-only
    // fallback must mirror it so a late reject can't clobber a terminal row.
    if (conn) conn.rejectDcc(transferId);
    else if (row.state === 'pending_approval' || row.state === 'requested')
      updateDccTransferState(transferId, 'rejected');
    return true;
  }

  cancelDccTransfer(userId: number, transferId: number): boolean {
    const row = getDccTransfer(userId, transferId);
    if (!row) return false;
    const conn = this.dccConnection(userId, row);
    if (conn) conn.cancelDcc(transferId);
    // A queued pack never started: it just leaves the queue (#1085).
    else if (row.state === 'queued') {
      if (deleteQueuedXdcc(userId, transferId)) {
        this.emit('user-frame', userId, { kind: 'dcc-transfers-cleared', ids: [transferId] });
      }
    }
    // No connection, so no receiver: the row's byte count is whatever was last
    // checkpointed, and the file on disk is the truth (#1125).
    else if (DCC_ACTIVE_STATES.has(row.state))
      markDccCancelled(transferId, dccFileBytes(row.destination_path));
    return true;
  }

  /** Queue XDCC packs from a bot (#1085). Null when the network has no
   *  connection to run the queue; else the rows queued, which are none when
   *  every pack was already waiting or out. A queue waits out a disconnect,
   *  but it needs a connection object to belong to. */
  queueXdcc(userId: number, networkId: number, bot: string, packs: number[]): number[] | null {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return null;
    return conn.queueXdcc(bot, packs);
  }

  /** Take packs (or, with null, all of them) out of a bot's queue. With no
   *  connection nothing can be out, so the queued rows just go. */
  unqueueXdcc(userId: number, networkId: number, bot: string, packs: number[] | null): number {
    const conn = this.getConnection(userId, networkId);
    if (conn) return conn.unqueueXdcc(bot, packs);
    const { deleted } = removeXdccPacks(userId, networkId, bot, packs);
    if (deleted.length)
      this.emit('user-frame', userId, { kind: 'dcc-transfers-cleared', ids: deleted });
    return deleted.length;
  }

  /** Try a failed queued pack again, at the front of its bot's queue. */
  retryXdcc(userId: number, row: DccTransferRow): number | 'not-connected' | 'not-queued' {
    const conn = this.dccConnection(userId, row);
    if (!conn) return 'not-connected';
    return conn.retryXdcc(row) ?? 'not-queued';
  }

  // The connection a transfer rides, if its network still exists and is mapped.
  private dccConnection(userId: number, row: DccTransferRow): IrcConnection | null {
    return row.network_id === null ? null : this.getConnection(userId, row.network_id);
  }

  // Whatever can reach the DCC chat with `peer` on this network.
  //
  // ⚠⚠ The host that OWNS that peer's session first, the mapped connection only
  // as a fallback. After a Disconnect and reconnect those are different
  // objects: startNetwork builds a new IrcConnection while the old one still
  // holds the chat socket. Asking the mapped connection first sent every line
  // to the new one ("No live DCC chat with bob") while bob's lines kept arriving
  // through the old. The fallback exists so a send with no live chat anywhere
  // still reaches a connection that can say so.
  private dccChatOwner(userId: number, networkId: number, peer: string): DccChatHost | null {
    return (
      dccChatHostFor(dccChatKey(userId, networkId), peer) ?? this.getConnection(userId, networkId)
    );
  }

  /** Offer one of the user's DCC files to a peer (#1086). The connection
   *  answers why it can't; with no connection at all, the network isn't
   *  connected. */
  dccSendFile(
    userId: number,
    networkId: number,
    nick: string,
    file: { id: number; path: string; name: string; size: number },
    opts: { passive?: boolean; secure?: boolean } = {},
  ): { transferId: number } | { status: number; error: string } {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return { status: 409, error: 'network not connected' };
    return conn.offerDccSend(file, nick, opts);
  }

  /** Offer a DCC chat to a peer. False when the network has no connection object
   *  at all; a connection that merely isn't registered still reports its own
   *  failure into the `=nick` buffer, which is more useful than a bare false. */
  dccChatOpen(
    userId: number,
    networkId: number,
    nick: string,
    opts: { passive?: boolean; secure?: boolean } = {},
  ): boolean {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return false;
    conn.offerDccChat(nick, opts);
    return true;
  }

  /** Close a live DCC chat. False when there was no session to close. */
  dccChatClose(userId: number, networkId: number, nick: string): boolean {
    // Both the session's owner and the mapped connection, because they can be
    // different objects and each can hold something `/dcc close chat` means to
    // end: the live session on the owner, and on the mapped connection a
    // pending offer — ours to them, or theirs to us.
    const owner = dccChatHostFor(dccChatKey(userId, networkId), nick);
    const mapped = this.getConnection(userId, networkId);
    let closed = false;
    for (const host of new Set([owner, mapped])) {
      if (host && host.closeDccChat(nick)) closed = true;
    }
    return closed;
  }

  /** End every DCC chat on a network, whoever owns it. For a network being
   *  DELETED — deliberately not part of disposeNetwork, which Reconnect also
   *  runs through (restartNetwork), and a chat that survived a Disconnect
   *  should survive the reconnect too.
   *
   *  ⚠⚠ Required before the row goes: after a Disconnect the connection that
   *  owns a chat is no longer in the map disposeNetwork walks, so its socket
   *  kept running — and the peer's next line published into a network that no
   *  longer existed, throwing from a socket 'data' handler. */
  endDccChats(userId: number, networkId: number, reason: string): void {
    for (const host of dccChatHostsFor(dccChatKey(userId, networkId))) {
      try {
        host.closeAllDccChats(reason);
      } catch (_) {
        /* ignore — teardown must reach the rest */
      }
    }
  }

  // Long messages need to be split, to what one line can carry as the network
  // relays it (conn.sayChunks, #1043). We used to publish the full text as a
  // single self-message event — so the sender saw one bubble while peers saw
  // N. Splitting on our side and publishing per chunk keeps the local view
  // symmetric with what was actually transmitted. A bouncer client's line that
  // already fits goes as that one line, which is what keeps its echoes on the
  // boundaries it sent (#1041).
  //
  // `opts.replyTo`: the id of the user's stored line this answers (IRCv3 reply,
  // #993). The first line out carries the reply tags; a paste that splits is
  // several messages and only the first is the reply. Dropped silently where it
  // can't apply — a line from another buffer, one with no msgid, a network that
  // can't carry the tags, an E2E channel — and the text goes out as written.
  send(
    userId: number,
    networkId: number,
    target: string,
    text: string,
    opts: { replyTo?: number; lineHooks?: LineHooks } = {},
  ): boolean {
    // ⚠⚠ A `=nick` buffer is a DCC CHAT, not IRC. Its text rides a TCP socket we
    // own and must NEVER reach the wire as a target. This is THE chokepoint for
    // that: the composer (wsHub `send`), the MCP `send_message` verb — which
    // validates only that the target is non-empty — and an attached bouncer
    // client's PRIVMSG all converge here, so guarding the composer alone would
    // leave two open doors.
    //
    // ⚠ Ahead of the writable/connected gate on purpose: a DCC chat is an
    // independent socket, so it keeps working while the IRC network is down or
    // in reconnect backoff. Only getConnection (which returns a connection in any
    // state) is needed to reach the session map.
    if (isDccChatTarget(target)) {
      const dcc = this.dccChatOwner(userId, networkId, dccChatPeer(target));
      return dcc ? dcc.dccChatSend(dccChatPeer(target), text) : false;
    }

    // writableConnection, not getConnection: a network in reconnect backoff still
    // has a connection object, and every line written to it is silently dropped.
    // Reporting success there persisted a self row and fanned it out to every
    // device as sent, forever, for a message that never reached IRC (#809).
    // Returning false routes into the composer's existing not-connected
    // affordance: an error toast carrying the message body. ⚠ It does NOT keep
    // the text in the input — MessageInput calls commitInput() before awaiting
    // the ack, so the field and the synced draft are already cleared by the time
    // the failure lands; the body survives in the toast and in local up-arrow
    // history. Worth knowing, because this gate makes ok:false the ordinary
    // outcome of any outage rather than a rarity. Gated ahead of the E2E branch
    // below so a doomed send can't advance the ratchet or burn a rekey either.
    const conn = this.writableConnection(userId, networkId);
    if (!conn) return false;

    // RPE2E: on an encryption-enabled channel, transmit ciphertext chunks on the
    // wire but show the SENDER the readable plaintext locally (one bubble, lock
    // flag). The chunking is the manager's own, so this path bypasses the
    // multiline/splitSay plumbing entirely. 'disabled' falls through to
    // plaintext; 'error' must NOT fall through (that would leak cleartext on an
    // E2E channel). Checked here, encrypted when the message's turn in the
    // outbound queue comes (sayEncrypted, #1149): the timestamp in each chunk
    // is read by the receiver against a window, and a message queued behind a
    // backlog would otherwise be stamped before it was sent.
    // A message to `@#chan` would go in the clear, past the channel's check.
    if (
      conn.statusTarget(target) &&
      this.refuseCleartextOnE2eChannel(conn, userId, networkId, target, 'ranked')
    ) {
      return true;
    }
    if (isChannelContext(target)) {
      const check = e2eManager.checkOutgoing(userId, networkId, contextKey(target, ''), text);
      e2eDbg(() => `outbound ${target}: ${check.kind}`);
      if (check.kind === 'error') {
        conn.publishEphemeral({
          type: 'e2e',
          level: 'warn',
          target,
          text: `not sent — encryption failed: ${check.reason}`,
        });
        // Return false so the composer surfaces a send-failure toast and KEEPS
        // the text (vs clearing it), instead of relying only on the easily-missed
        // ephemeral line. This is leak-safe: the early return — not the boolean —
        // is what prevents a cleartext fallthrough, and the client never retries
        // a failed send as plaintext.
        return false;
      }
      // No reply tags here: a tag is cleartext, and which line a message on an
      // encrypted channel answers is itself something the wire shouldn't show.
      if (check.kind === 'ok') {
        conn.sayEncrypted(target, text, opts.lineHooks, () =>
          conn.publish({
            type: 'message',
            target,
            nick: conn.currentNick,
            text,
            kind: 'privmsg',
            self: true,
            e2e: true,
          }),
        );
        return true;
      }
      // kind === 'disabled' → fall through to the normal plaintext send below.
    }
    // The REKEYs a handshake's rotation queued (E2eManager.buildKeyRspAndReciprocal)
    // go out with the next send to any channel, as they did before #1149; an
    // E2E send drains them itself, ahead of its own chunks.
    conn.flushE2eRekeys();
    // FiSH (#1607): to a name with a key the text goes as `+OK` lines, each
    // its own message, cut so the ciphertext fits a line (it is longer than
    // the text). No multiline batch: no other FiSH client would read one.
    // Reply tags still go: FiSH hides what is said, and nothing else. With
    // echo-message the echo is read back with the same key and adopted as the
    // row (ircConnection.readFish), so only the other case publishes here.
    const fish = this.fishOutgoing(conn, userId, networkId, target, text);
    if (this.refuseUnreadableFishKey(conn, target, fish)) return false;
    text = fish.text;
    if (fish.key) {
      const key = fish.key;
      const adoptEcho = conn.echoActive();
      const reply = this.replyFor(conn, userId, networkId, target, opts.replyTo);
      this.fishChunks(conn, key, 'message', target, text).forEach((chunk, i) => {
        const first = i === 0 && reply;
        const row = () =>
          conn.publish({
            type: 'message',
            target,
            nick: conn.currentNick,
            text: chunk,
            kind: 'privmsg',
            self: true,
            fish: true,
            ...(first ? { replyMsgid: reply.msgid } : {}),
          });
        conn.say(
          target,
          fishManager.encrypt(key, chunk),
          first ? reply.tags : null,
          lineHooks(opts.lineHooks, chunk, adoptEcho ? undefined : row),
          chunk,
        );
      });
      return true;
    }
    // A compose that is more than one PRIVMSG rides draft/multiline batches
    // where the server supports the cap: several lines, or one line too long
    // for the wire, which goes as concat continuations instead of N independent
    // lines the room reads interleaved with its own chatter. It lands as one
    // logical message per batch (the body is partitioned to the server's
    // limits, so a big paste is N messages, not N raw lines), and the sender
    // echoes one bubble per batch to match. Networks without the cap fall
    // through to the per-line split that mirrors what irc-framework actually
    // puts on the wire. The gate is conn.outboundBatches — shared with the
    // bouncer, whose echo keys must name what this publishes — and the client's
    // multilineMessageCount gates on the same two conditions, so the chip and
    // the send agree. (#381)
    // With upstream echo-message ACKed, the server reflects our sends back and
    // the ircConnection message handler adopts that echo as the persisted self
    // row (real msgid + server time, #450) — so the optimistic publish below is
    // skipped or it would duplicate. Wire writes still happen unconditionally
    // (say/sendMultiline own the noteUserSend/trackDmPeer side effects). The
    // E2E branch above is exempt: its echo is ciphertext, so the plaintext self
    // row can only come from here.
    const adoptEcho = conn.echoActive();
    // Our own copy is a reply only when the tags actually went out; with
    // echo-message the echo says so itself.
    const reply = this.replyFor(conn, userId, networkId, target, opts.replyTo);
    // No batch to a name with a key, even for a line sent in the clear there:
    // its row is marked, and a batch's echo is put together elsewhere.
    const batches = fish.keyed ? null : conn.outboundBatches(target, text);
    if (batches) {
      conn.sendMultiline(
        target,
        text,
        reply?.tags,
        opts.lineHooks,
        batches,
        adoptEcho
          ? undefined
          : (echo, i) =>
              conn.publish({
                type: 'message',
                target,
                nick: conn.currentNick,
                text: echo,
                kind: 'privmsg',
                self: true,
                ...(i === 0 && reply ? { replyMsgid: reply.msgid } : {}),
              }),
      );
      return true;
    }
    const chunks = conn.sayChunks('PRIVMSG', target, text);
    chunks.forEach((chunk, i) => {
      const first = i === 0 && reply;
      const row = () =>
        conn.publish({
          type: 'message',
          target,
          nick: conn.currentNick,
          kind: 'privmsg',
          self: true,
          ...fish.row(chunk),
          ...(first ? { replyMsgid: reply.msgid } : {}),
        });
      conn.say(
        target,
        chunk,
        first ? reply.tags : null,
        lineHooks(opts.lineHooks, chunk, adoptEcho ? undefined : row),
      );
    });
    return true;
  }

  // FiSH (#1607), for a line going to `target`: the key to send it under (null:
  // it goes as it is), the text with a `+p ` escape taken off, whether the
  // name has a key at all, and `row`: what our own row for a chunk of it says.
  // That is the chunk, flagged as read; or, with no key in play, marked as in
  // the clear where there is one. A line that is FiSH's already (a bouncer
  // client doing its own) goes as it is and is stored as what it says, the way
  // its echo would be read.
  // `@#chan` is the channel, to some of it: the channel's key.
  private fishOutgoing(
    conn: IrcConnection,
    userId: number,
    networkId: number,
    target: string,
    text: string,
  ): {
    key: FishKey | null;
    text: string;
    keyed: boolean;
    // The name has a key that can't be read: nothing is to go out.
    unreadable?: true;
    row: (chunk: string) => {
      text: string;
      fish?: true;
      fishPlain?: true;
      fishFailed?: true;
    };
  } {
    const name = conn.statusTarget(target)?.channel ?? target;
    const out = fishManager.outgoing(userId, networkId, name, text);
    const keyed = !!out.key || fishManager.hasKey(userId, networkId, name);
    const row = (chunk: string) => {
      if (out.key) return { text: chunk, fish: true as const };
      if (!keyed) return { text: chunk };
      const read = fishManager.incoming(userId, networkId, name, chunk);
      if (read.kind === 'decrypted') return { text: read.text, fish: true as const };
      if (read.kind === 'failed') return { text: chunk, fishFailed: true as const };
      return { text: chunk, fishPlain: true as const };
    };
    return { ...out, keyed, row };
  }

  // Says why nothing went, for a name whose FiSH key can't be read. Sent in the
  // clear instead, the line would be the one thing the key was set to prevent.
  private refuseUnreadableFishKey(
    conn: IrcConnection,
    target: string,
    fish: { unreadable?: true },
  ): boolean {
    if (!fish.unreadable) return false;
    conn.publishEphemeral({
      type: 'e2e',
      level: 'warn',
      target,
      text: `Not sent: the FiSH key for ${target} can’t be read. Set it again with /setkey, or remove it with /delkey.`,
    });
    return true;
  }

  // A text cut so each piece, encrypted, fits one line to `target`.
  private fishChunks(
    conn: IrcConnection,
    key: FishKey,
    kind: 'message' | 'action' | 'notice',
    target: string,
    text: string,
  ): string[] {
    const budget = conn.textBudget(
      kind === 'notice' ? 'NOTICE' : 'PRIVMSG',
      target,
      kind === 'action',
    );
    const room = Math.max(fishManager.maxPlainBytes(key, budget), 8);
    return kind === 'action' ? splitAction(text, room) : splitSay(text, room);
  }

  /**
   * The text of each self row a line to `target` is published as, when the
   * name has a FiSH key; null when it has none (the caller's own reckoning
   * stands). For the bouncer, which names the echoes it owes a client by what
   * comes back: here that is not what the client sent.
   */
  fishSelfTexts(
    conn: IrcConnection,
    userId: number,
    networkId: number,
    target: string,
    kind: 'message' | 'action' | 'notice',
    body: string,
  ): string[] | null {
    const fish = this.fishOutgoing(conn, userId, networkId, target, body);
    if (fish.unreadable) return [];
    if (!fish.keyed) return null;
    const chunks = fish.key
      ? this.fishChunks(conn, fish.key, kind, target, fish.text)
      : kind === 'action'
        ? conn.actionChunks(target, fish.text)
        : conn.sayChunks(kind === 'notice' ? 'NOTICE' : 'PRIVMSG', target, fish.text);
    return chunks.map((chunk) => fish.row(chunk).text);
  }

  // The msgid and tags for a reply to the user's line `messageId` in `target`,
  // or null when it can't be one (see send()).
  private replyFor(
    conn: IrcConnection,
    userId: number,
    networkId: number,
    target: string,
    messageId: number | undefined,
  ): { msgid: string; tags: Record<string, string> } | null {
    if (!messageId) return null;
    const msgid = replySendMsgid(userId, networkId, target, messageId);
    if (!msgid) return null;
    const tags = conn.replyTags(msgid);
    return tags ? { msgid, tags } : null;
  }

  // On an E2E-enabled channel, /me actions and notices have no interoperable
  // encrypted form: the RPE2E wire format carries only encrypted PRIVMSG bodies,
  // and repartee likewise can't decrypt an encrypted ACTION/NOTICE. Rather than
  // silently leak cleartext on a channel the user believes is encrypted, refuse
  // the send and say so inline. Encrypted actions are a future protocol feature.
  private refuseCleartextOnE2eChannel(
    conn: IrcConnection,
    userId: number,
    networkId: number,
    target: string,
    kind: 'action' | 'notice' | 'reaction' | 'ranked',
  ): boolean {
    // `@#chan` is the channel, to some of it (STATUSMSG).
    target = conn.statusTarget(target)?.channel ?? target;
    if (!isChannelContext(target)) return false;
    if (!e2eManager.isChannelEnabled(userId, networkId, contextKey(target, ''))) return false;
    const what = {
      action: '/me actions',
      notice: 'notices',
      reaction: 'reactions',
      ranked: 'messages to one rank',
    }[kind];
    conn.publishEphemeral({
      type: 'e2e',
      level: 'warn',
      target,
      text: `${what} aren't encrypted yet — not sent on this E2E channel`,
    });
    return true;
  }

  // `opts.replyTo` as for send(): a /me can answer a line too.
  action(
    userId: number,
    networkId: number,
    target: string,
    text: string,
    opts: { replyTo?: number; lineHooks?: LineHooks } = {},
  ): boolean {
    // ⚠⚠ A `=nick` buffer is a DCC CHAT, not IRC. Its text rides a TCP socket we
    // own and must NEVER reach the wire as a target. This is THE chokepoint for
    // that: the composer (wsHub `send`), the MCP `send_message` verb — which
    // validates only that the target is non-empty — and an attached bouncer
    // client's PRIVMSG all converge here, so guarding the composer alone would
    // leave two open doors.
    //
    // ⚠ Ahead of the writable/connected gate on purpose: a DCC chat is an
    // independent socket, so it keeps working while the IRC network is down or
    // in reconnect backoff. Only getConnection (which returns a connection in any
    // state) is needed to reach the session map.
    if (isDccChatTarget(target)) {
      const dcc = this.dccChatOwner(userId, networkId, dccChatPeer(target));
      return dcc ? dcc.dccChatSend(dccChatPeer(target), text, { action: true }) : false;
    }

    // Same phantom-send gate as send() — see the comment there (#809).
    const conn = this.writableConnection(userId, networkId);
    if (!conn) return false;
    if (this.refuseCleartextOnE2eChannel(conn, userId, networkId, target, 'action')) return true;
    // Same echo-adoption gating as send() — see the comment there.
    const adoptEcho = conn.echoActive();
    const reply = this.replyFor(conn, userId, networkId, target, opts.replyTo);
    // FiSH (#1607): the text inside the CTCP is what is encrypted, as HexChat,
    // ZNC and KVIrc write a /me.
    const fish = this.fishOutgoing(conn, userId, networkId, target, text);
    if (this.refuseUnreadableFishKey(conn, target, fish)) return false;
    text = fish.text;
    const key = fish.key;
    const chunks = key
      ? this.fishChunks(conn, key, 'action', target, text)
      : conn.actionChunks(target, text);
    chunks.forEach((chunk, i) => {
      const first = i === 0 && reply;
      const row = () =>
        conn.publish({
          type: 'action',
          target,
          nick: conn.currentNick,
          // Shape parity with the adopted echo, which stamps kind:'action'.
          kind: 'action',
          self: true,
          ...fish.row(chunk),
          ...(first ? { replyMsgid: reply.msgid } : {}),
        });
      const tags = first ? reply.tags : null;
      const hooks = lineHooks(opts.lineHooks, chunk, adoptEcho ? undefined : row);
      if (key) conn.action(target, fishManager.encrypt(key, chunk), tags, hooks, chunk);
      else conn.action(target, chunk, tags, hooks);
    });
    return true;
  }

  // NOTICE shares send()'s echo model: echo-message servers DO reflect your
  // own NOTICEs (the cap covers PRIVMSG/NOTICE/TAGMSG alike), so the local
  // self copy is published only where the cap is absent — exactly like
  // send/action, and splits the same way: NOTICE shares PRIVMSG's line budget.
  notice(
    userId: number,
    networkId: number,
    target: string,
    text: string,
    opts: { lineHooks?: LineHooks } = {},
  ): boolean {
    // ⚠⚠ A `=nick` buffer is a DCC CHAT, not IRC. Its text rides a TCP socket we
    // own and must NEVER reach the wire as a target. This is THE chokepoint for
    // that: the composer (wsHub `send`), the MCP `send_message` verb — which
    // validates only that the target is non-empty — and an attached bouncer
    // client's PRIVMSG all converge here, so guarding the composer alone would
    // leave two open doors.
    //
    // ⚠ Ahead of the writable/connected gate on purpose: a DCC chat is an
    // independent socket, so it keeps working while the IRC network is down or
    // in reconnect backoff. Only getConnection (which returns a connection in any
    // state) is needed to reach the session map.
    if (isDccChatTarget(target)) {
      const dcc = this.dccChatOwner(userId, networkId, dccChatPeer(target));
      return dcc ? dcc.dccChatSend(dccChatPeer(target), text) : false;
    }

    // Same phantom-send gate as send() — see the comment there (#809).
    const conn = this.writableConnection(userId, networkId);
    if (!conn) return false;
    if (this.refuseCleartextOnE2eChannel(conn, userId, networkId, target, 'notice')) return true;
    const adoptEcho = conn.echoActive();
    const fish = this.fishOutgoing(conn, userId, networkId, target, text);
    if (this.refuseUnreadableFishKey(conn, target, fish)) return false;
    text = fish.text;
    const key = fish.key;
    const chunks = key
      ? this.fishChunks(conn, key, 'notice', target, text)
      : conn.sayChunks('NOTICE', target, text);
    for (const chunk of chunks) {
      // To a nick whose buffer it is not to be put in (#1174): the server
      // buffer, saying who it was for. Decided here, once, so a wait in the
      // queue cannot part the row from its pending line.
      const moved = conn.ownNoticeElsewhere(target, chunk);
      const row = () => {
        conn.publish({
          type: 'notice',
          target: moved?.target ?? target,
          nick: conn.currentNick,
          kind: 'notice',
          self: true,
          ...fish.row(chunk),
          ...(moved ? { text: moved.text } : {}),
          ...(moved ? { sentTo: moved.sentTo, notable: moved.notable } : {}),
        });
      };
      const hooks = lineHooks(opts.lineHooks, chunk, adoptEcho ? undefined : row);
      if (key) conn.notice(target, fishManager.encrypt(key, chunk), hooks, moved, chunk);
      else conn.notice(target, chunk, hooks, moved);
    }
    return true;
  }

  typing(userId: number, networkId: number, target: string, state: string): boolean {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return false;
    // No typing notifications on the server pseudo-buffer or a DCC chat. DCC
    // CHAT has no TAGMSG — and `=nick` is not a nick, so a TAGMSG carrying it
    // would be a wire leak fired on every keystroke.
    if (!target || target.startsWith(':server:') || isDccChatTarget(target)) return false;
    if (!TYPING_STATES.has(state)) return false;
    conn.sendTyping(target, state);
    return true;
  }

  // React to (or unreact from) one of the user's stored lines. The connection
  // gates on what the network supports and sends; the echo records it. False
  // when there's nothing to send to — a disconnected network, a line with no
  // msgid, a network that can't carry reactions.
  react(userId: number, messageId: number, value: string, remove: boolean): boolean {
    const dest = reactionSendTarget(userId, messageId);
    if (!dest) return false;
    // Writable, not just present: a network in reconnect backoff keeps its
    // connection object, and a TAGMSG written to it is dropped unseen (#809).
    const conn = this.writableConnection(userId, dest.networkId);
    if (!conn) return false;
    // A reaction is a cleartext tag. On an E2E channel even one on a plaintext
    // line (sent before /e2e on, or by a peer without it) would put "lol" on
    // the wire in the clear — refused like /me and notices are.
    if (this.refuseCleartextOnE2eChannel(conn, userId, dest.networkId, dest.target, 'reaction')) {
      return false;
    }
    return conn.sendReaction(dest.target, dest.msgid, value, remove);
  }

  // Ask the network to delete one of the user's stored lines (#1013): their
  // own, or someone else's where they hold channel status — the network's
  // FAIL answers the second, so no local check beyond "a line we hold, with a
  // msgid, in an IRC target". Nothing is written: the network's REDACT echo
  // applies it. False when there's nothing to send to — a disconnected
  // network, a line with no msgid, a network without the cap.
  redact(userId: number, messageId: number, reason?: string | null): boolean {
    const dest = redactSendTarget(userId, messageId);
    if (!dest) return false;
    const conn = this.writableConnection(userId, dest.networkId);
    if (!conn) return false;
    // The REDACT itself is a server command and carries no content; its
    // reason would be cleartext on an E2E channel, so it stays off the wire.
    const reasonOut =
      isChannelContext(dest.target) &&
      e2eManager.isChannelEnabled(userId, dest.networkId, contextKey(dest.target, ''))
        ? null
        : reason;
    return conn.sendRedact(dest.target, dest.msgid, reasonOut);
  }

  // RPE2E command surface (#382). Dispatches a `/e2e …` subcommand on a live
  // connection (handshakes/config/trust); the connection publishes its own
  // ephemeral status output to the issuing buffer. Returns false only when the
  // network isn't connected, so the WS layer can tell the user.
  e2eCommand(userId: number, networkId: number, target: string, argLine: string): boolean {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return false;
    conn.runE2eCommand(target, argLine);
    return true;
  }

  probePresence(userId: number, networkId: number, nick: string): boolean {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return false;
    conn.probePresence(nick);
    return true;
  }

  // Send an outbound CTCP request (/ctcp, /ping). `issuingTarget` is the buffer
  // the command came from so the reply routes back there. Returns false when the
  // network isn't connected (no wire to send on).
  //
  // Same phantom-send class as send() (#809), and the docstring above was the
  // claim that made it one: sendCtcpRequest ALSO surfaces "→ CTCP PING to <nick>"
  // into the issuing buffer, so on a dead socket the user watched a request they
  // could see go out wait forever for a reply that could never arrive. wsHub has
  // a "this network isn't connected" warning on the false branch that had no way
  // to fire.
  //
  // ⚠⚠ Never to a `=nick` DCC chat. A CTCP rides the IRC wire, so `/ping` typed
  // bare in `=bob` (both clients default it to the buffer's target) went out as
  // `PRIVMSG =bob :\x01PING …\x01`. The send/action/notice/typing guards above
  // never covered it because this path is its own. wsHub explains the refusal to
  // the user; this is the chokepoint for any other caller.
  ctcpRequest(
    userId: number,
    networkId: number,
    issuingTarget: string,
    target: string,
    type: string,
    args: string,
  ): boolean {
    if (isDccChatTarget(target)) return false;
    const conn = this.writableConnection(userId, networkId);
    if (!conn) return false;
    conn.sendCtcpRequest(issuingTarget, target, type, args);
    return true;
  }

  // Canonical read-pointer writer, for everything a user's clients follow: the
  // apps' mark-read and mark-all-read, and MARKREAD from an attached IRC client.
  // setReadState only moves the pointer forward. When it did move, 'read-marker'
  // says so, which is how the bouncer tells its clients about a move made
  // anywhere. The apps' read-state frame stays with the caller. Returns the
  // pointer after the write.
  markRead(userId: number, networkId: number | null, target: string, messageId: number): number {
    const before = getReadState(userId, networkId, target);
    const after = setReadState(userId, networkId, target, messageId);
    if (after > before) {
      const move: ReadMarkerMove = { userId, networkId, target, lastReadId: after };
      this.emit('read-marker', move);
    }
    return after;
  }

  // Canonical /away writer. Persists each covered network's row in
  // network_away_state, then hands the new state to that network's
  // IrcConnection, which issues AWAY on its IRC server and publishes an
  // away-state event. A network with no connection picks the row up when one
  // starts. Auto-away (autoSet=true) never replaces an away already set on a
  // network, manual or auto: the first one's time is when the user left, and a
  // second would send the network a new message. Returns the count of networks
  // whose row changed.
  // `since` backdates the away timestamp — auto-away passes the moment the user
  // went idle rather than when the timer fired (#155). Manual /away omits it and
  // gets "now".
  // `origin` rides the 'away' event, so whatever asked can answer for itself: a
  // bouncer client sends its own 306.
  setAway(
    userId: number,
    scope: AwayScope,
    message: string,
    { autoSet = false, since, origin }: { autoSet?: boolean; since?: Date; origin?: unknown } = {},
  ): number {
    const trimmed = (message || '').trim();
    if (!trimmed) return 0;
    const networks = this.awayScopeNetworks(userId, scope);
    const rows = new Map(listNetworkAwayStates(userId).map((r) => [r.network_id, r]));
    const awayAt = (since ?? new Date()).toISOString();
    const state = { active: true, message: trimmed, since: awayAt, autoSet, backAt: null };
    const changed = networks.filter((network) => {
      const row = rows.get(network.id);
      if (!isAwayRow(row)) return true;
      if (autoSet) return false;
      // The same manual away again changes nothing. irssi sends its /away to
      // every network, and through the bouncer each copy lands here.
      return !!row!.auto_set || row!.away_message !== trimmed;
    });
    if (changed.length === 0) return 0;
    const turnedOn = changed.filter((n) => !isAwayRow(rows.get(n.id))).map((n) => n.id);
    // One transaction for the rows, then the wire: one fsync for an -all.
    db.transaction(() => {
      for (const network of changed) {
        writeAwayMarker(userId, network.id, {
          awayDatetime: awayAt,
          awayMessage: trimmed,
          autoSet,
        });
      }
    }).immediate();
    for (const network of changed) this.getConnection(userId, network.id)?.applyAwayState(state);
    // Past the no-op guards above, this only fires on a real change — not on
    // per-connection reconnect re-asserts (those call applyAwayState directly).
    systemLog.log({
      userId,
      scope: 'away',
      fields: scope === 'all' ? null : { networkId: scope },
      text: autoSet
        ? `Auto-away: ${trimmed}`
        : `You're now marked away${awayWhere(changed)}: ${trimmed}`,
    });
    // A new message while already away is a change, but not of state.
    if (turnedOn.length > 0) {
      const change: AwayChange = {
        userId,
        networkIds: turnedOn,
        active: true,
        origin,
      };
      this.emit('away', change);
    }
    return changed.length;
  }

  // Canonical /back writer. Records back_datetime against each covered
  // network's row (away_datetime/away_message/auto_set are preserved so the
  // client can render the completed pair) and pushes the new state to that
  // network's connection. Auto-clear (autoSet=true) only clears networks
  // auto-away set; that's how a returning socket leaves a manual /away
  // undisturbed, as ZNC's simple_away and The Lounge do. `origin` is as for
  // setAway.
  clearAway(
    userId: number,
    scope: AwayScope,
    { autoSet = false, origin }: { autoSet?: boolean; origin?: unknown } = {},
  ): number {
    // From the rows, not the network list: a network that was never away has
    // none, and presence calls this every time something comes back.
    const rows = listNetworkAwayStates(userId).filter(
      (r) =>
        (scope === 'all' || r.network_id === scope) && isAwayRow(r) && (!autoSet || !!r.auto_set),
    );
    if (rows.length === 0) return 0;
    const now = new Date().toISOString();
    db.transaction(() => {
      for (const row of rows) writeBackMarker(row.network_id, now);
    }).immediate();
    for (const row of rows) {
      const state = { ...awayStateFromRow(row), active: false, backAt: now };
      this.getConnection(userId, row.network_id)?.applyAwayState(state);
    }
    let text = 'Auto-away cleared — welcome back';
    if (!autoSet) {
      const cleared = new Set(rows.map((r) => r.network_id));
      const changed = listNetworksForUser(userId).filter((n) => cleared.has(n.id));
      text = `You're no longer marked away${awayWhere(changed)}`;
    }
    systemLog.log({
      userId,
      scope: 'away',
      fields: scope === 'all' ? null : { networkId: scope },
      text,
    });
    const change: AwayChange = {
      userId,
      networkIds: rows.map((r) => r.network_id),
      active: false,
      origin,
    };
    this.emit('away', change);
    return rows.length;
  }

  // The networks an away scope covers: one of the user's, or all of them.
  private awayScopeNetworks(userId: number, scope: AwayScope): Network[] {
    if (scope === 'all') return listNetworksForUser(userId);
    const network = getNetwork(scope, userId);
    return network ? [network] : [];
  }

  // Tear down all IRC connections for a user and drop their byUser entry.
  // Called *before* a user-row delete so the in-memory IrcConnections stop
  // firing publish() / insertMessage() for now-deleted network_ids — without
  // this, an incoming PRIVMSG between the delete and the next reconnect
  // crashes the process on a FOREIGN KEY violation against networks(id).
  // Emits 'user-disposed' so other subsystems (wsHub) can clean up too.
  disposeUser(userId: number, reason: string = 'user deleted'): void {
    const userMap = this.byUser.get(userId);
    if (userMap) {
      for (const conn of userMap.values()) {
        try {
          conn.dispose(reason);
        } catch (_) {
          /* ignore */
        }
      }
      this.byUser.delete(userId);
    }
    // Chats owned by connections a Disconnect already dropped from the map —
    // disposing the mapped ones above never reaches them (see endDccChats).
    for (const host of dccChatHostsForUser(userId)) {
      try {
        host.closeAllDccChats(reason);
      } catch (_) {
        /* ignore */
      }
    }
    this.connectionErrors.delete(userId);
    this.emit('user-disposed', { userId });
  }

  // Pause: tear down the user's live IRC connections but leave their WS sockets
  // and session untouched — the opposite of disposeUser, which fires right
  // before a row delete and closes everything. A paused user keeps read-only
  // access; only their IRC presence goes away. Emits 'user-suspended' so wsHub
  // can flip already-open tabs into read-only in place. Call setUserPaused(id,
  // true) BEFORE this so the startNetwork gate won't immediately re-establish
  // anything (e.g. an in-flight reconnect timer).
  suspendUser(userId: number): void {
    const userMap = this.byUser.get(userId);
    if (userMap) {
      for (const conn of userMap.values()) {
        try {
          // disconnect(), NOT dispose(): dispose() sets disposed=true before the
          // QUIT, which makes publish() swallow the 'disconnected' state event —
          // so the still-open client (pause keeps the WS) would keep showing the
          // network as connected. disconnect() leaves publish() live, so the
          // socket-close handler's setState('disconnected') reaches the client,
          // and it quits with DEFAULT_QUIT_MESSAGE rather than a "paused" reason.
          // (dispose()'s disposed-guard matters for deletion, where a late write
          // would hit a FK violation; here the row stays, so it's harmless.)
          conn.disconnect();
        } catch (_) {
          /* ignore */
        }
      }
      this.byUser.delete(userId);
    }
    this.emit('user-suspended', { userId });
  }

  // Resume: re-establish autoconnect networks for an account that was just
  // un-paused. Call AFTER setUserPaused(id, false) so the startNetwork gate
  // lets the connections through. Emits 'user-resumed' so wsHub clears the
  // read-only banner on open tabs.
  resumeUser(userId: number): void {
    this.initForUser(userId);
    this.emit('user-resumed', { userId });
  }

  // The account's restrictions changed (admin, or the control plane), from
  // `prev` to `next`. Call AFTER setUserRestrictions so a retry timer firing
  // mid-teardown meets the closed gate. Emits 'user-restricted' so wsHub can
  // tell open tabs what changed.
  //
  // Narrowing: drop every live connection the new host list no longer allows
  // (a restriction that waited for the next reconnect would let a limited
  // account keep chatting wherever it already was) and leave the rest alone.
  // Like suspendUser, disconnect() with the DEFAULT quit: the policy is the
  // account's business, not something every channel it was in gets told.
  //
  // Widening: autoconnect networks the OLD list refused have no connection
  // object left (gateReconnect drops it), so nothing would bring them back
  // before the next boot — and for a hosted account that just paid, "your
  // networks come back after the next cell update" is the lockout this route
  // exists to prevent. Start them the way resumeUser does. Only networks the
  // old list refused: one the user disconnected by hand stays disconnected.
  restrictUser(
    userId: number,
    next: AccountRestrictions,
    prev: AccountRestrictions = UNRESTRICTED,
  ): void {
    const userMap = this.byUser.get(userId);
    if (userMap && next.networks !== null) {
      const allowed = new Set(next.networks);
      // Deleting from the map as we go; a Map iterator tolerates that.
      for (const [networkId, conn] of userMap) {
        // A proxy of the user's own is a second destination the list never
        // named (mayUseProxy is false for a held account), so a proxied
        // connection goes even when its nominal host is allowed.
        const proxied = !!conn.network.proxy_enabled;
        if (!proxied && allowed.has(foldHost(conn.network.host))) continue;
        systemLog.log({
          userId,
          scope: `net:${conn.network.name}`,
          fields: { networkId },
          text: `Stopping: ${proxied ? PROXY_REFUSAL : ACCOUNT_REFUSAL}`,
        });
        try {
          conn.disconnect();
        } catch (_) {
          /* ignore */
        }
        userMap.delete(networkId);
      }
    }
    if (prev.networks !== null) {
      const was = new Set(prev.networks);
      const now = next.networks === null ? null : new Set(next.networks);
      for (const network of listNetworksForUser(userId)) {
        if (!comesBackUnasked(network)) continue;
        // What the old list refused AND the new one allows: a host off the old
        // list and on (or under no) new list, or any proxied network on a full
        // lift. Under a list the dial would refuse a proxied one again
        // (proxyBlockedReason), and the row stays. Judged against both lists so
        // an uploads-only change, or a list that merely shrank, starts nothing.
        const host = foldHost(network.host);
        const refused = network.proxy_enabled
          ? now === null
          : !was.has(host) && (now === null || now.has(host));
        if (!refused) continue;
        // connectGate re-reads the row the caller just wrote, so a host the
        // new list still refuses is a null here, not a connection.
        this.startNetwork(userId, network.id, { deferrable: true });
      }
    }
    this.emit('user-restricted', { userId, restrictions: next });
  }

  shutdown(): void {
    // Drop any queued (not-yet-fired) connect launches first — otherwise a
    // staggered launch could fire against a connection we're about to tear down.
    connectScheduler.reset();
    // Likewise a channel-state refresh step still queued at the cap (#842):
    // each detach below releases its own step synchronously, which would
    // otherwise grant the next queued one to a connection on its way out.
    restoreGate.reset();
    for (const userMap of this.byUser.values()) {
      for (const conn of userMap.values()) {
        try {
          // What the write-behind still holds (#1246): the process is ending.
          conn.flushMetadataCache();
          // Engine mode: leave the sockets in the engine for the next process —
          // that is the whole point. Otherwise QUIT as before.
          if (engineConfigured()) conn.detach();
          else conn.disconnect();
        } catch (_) {
          /* ignore */
        }
      }
    }
    this.byUser.clear();
  }

  snapshotForUser(userId: number): unknown[] {
    const pinsByNetwork = listPinnedForUser(userId);
    const collapsedByNetwork = listCollapsedForUser(userId);
    const notifyByNetwork = listChannelNotifyForUser(userId);
    const ignoresByNetwork = ignoresGrouped(userId);
    const notesByNetwork = listNickNotesGrouped(userId);
    const nickMetadataByNetwork = listNickMetadataGrouped(userId);
    const relayBotsByNetwork = listRelayBotsGrouped(userId);
    const networksById = new Map(listNetworksForUser(userId).map((n) => [n.id, n]));
    // Attach the per-network user-preference blobs to a base snapshot. Shared by
    // the live-connection and offline branches so both shapes stay identical.
    const withExtras = <T extends { networkId: number }>(snap: T) => {
      const networkId = snap.networkId;
      const net = networksById.get(networkId);
      const chatHosts = dccChatHostsFor(dccChatKey(userId, networkId));
      return {
        ...snap,
        pinned: pinsByNetwork.get(networkId) || [],
        collapsedNicklists: collapsedByNetwork.get(networkId) || {},
        // Sidebar view state (#1432, #1034). Here as well as on the REST
        // payload, so a client that was away for the change hears of it on
        // reconnect.
        collapsed: !!net?.collapsed,
        hideMuted: !!net?.hide_muted,
        channelNotify: notifyByNetwork.get(networkId) || {},
        // The E2E-enabled channels, so a client can mark them (#422).
        e2eChannels: e2eManager.enabledChannelNames(userId, networkId),
        // The names with a FiSH key, channels and nicks (#1607).
        fishTargets: fishManager.targets(userId, networkId),
        ignoredMasks: ignoresByNetwork.get(networkId) || [],
        nickNotes: notesByNetwork.get(networkId) || [],
        // What the user set on other people (#1449); a client lays it over
        // `userMetadata` (shared/nickMetadata.ts).
        nickMetadata: nickMetadataByNetwork.get(networkId) || [],
        relayBots: relayBotsByNetwork.get(networkId) || [],
        // ⚠ Here, not in conn.snapshot(), because a DCC chat outlives its
        // connection's place in the map: a user-initiated disconnect drops the
        // connection but the chat socket stays up, and that network's blob is
        // then synthesized below from the DB. The session registry is what
        // still knows, so reading it here keeps a reloaded tab from showing a
        // live chat as disconnected.
        dccChats: chatHosts.flatMap((h) => h.liveDccChatPeers()),
        // The subset over TLS (#1157), so a reloaded tab can still mark the
        // chat secure. A second list, not a shape change: `dccChats` is a list
        // of nicks to every client and stays one.
        dccSecureChats: chatHosts.flatMap((h) => h.liveSecureDccChatPeers()),
        // Offers still awaiting an answer. The client's offer toast is sticky,
        // and a toast whose offer expired or was lost while the tab was
        // disconnected never gets the live close event — so it reconciles
        // against this on every snapshot instead.
        //
        // ⚠ The mapped connection alone is correct, not an oversight: a pending
        // offer only ever lives on a mapped connection, because disconnect()
        // ends a connection's handshakes before stopNetwork unmaps it (see
        // endDccChatHandshakes). Live CHATS are different — they do outlive
        // the map, which is why `dccChats` above reads the registry instead.
        dccChatOffers: this.getConnection(userId, networkId)?.pendingDccChatOffers() ?? [],
      };
    };
    const live = this.listConnections(userId);
    const liveIds = new Set(live.map((conn) => conn.network.id));
    const out: unknown[] = live.map((conn) => withExtras(conn.snapshot()));
    // Networks with no live connection (paused account, manually disconnected,
    // or never autoconnected) still own persisted buffers. Synthesize a
    // disconnected blob matching conn.snapshot()'s shape so the client renders
    // their buffers read-only (state !== 'connected' drives the dim styling)
    // instead of hiding them until a connection exists. Buffer rows themselves
    // arrive via the backlog frames, so channels can be empty here — members
    // are meaningless offline and topic/members repopulate on reconnect.
    for (const net of networksById.values()) {
      if (liveIds.has(net.id)) continue;
      out.push(
        withExtras({
          networkId: net.id,
          state: 'disconnected',
          nick: net.nick,
          userModes: '',
          lagMs: null,
          away: null,
          channels: [],
          peerPresence: {},
          // The last records heard of other nicks (#1246), so the history
          // of a network that is off keeps its avatars too — those departed
          // longer than the live snapshot's window ago left out, as there.
          userMetadata: offlineUserMetadata(net.id),
          metadataLimits: null,
          // Its buffers are still named and matched while it is off (#1425).
          casemapping: networkCasemapping(net.id),
        }),
      );
    }
    return out;
  }

  /**
   * After a retention pass took a user's lines (#1246): the departed nicks'
   * records with nothing left to dress go. Networks with no live connection
   * are pruned when their connection next loads the cache.
   */
  pruneUserMetadataCaches(userId: number): void {
    for (const conn of this.listConnections(userId)) {
      try {
        conn.pruneAbsentMetadata();
      } catch (e) {
        console.warn('[metadata] cache prune failed:', (e as Error)?.message || e);
      }
    }
  }

  // networkId null = a global rule (applies on every network); a number scopes
  // it to that one. The default at the command/UI layer is global (#350).
  addIgnore(
    userId: number,
    networkId: number | null,
    rule: IgnoreRuleInput,
  ): { ok: false; error: string } | { ok: true; id: number; created: boolean } {
    return ignoreRulesService.add(userId, networkId, rule);
  }

  removeIgnore(
    userId: number,
    networkId: number | null,
    by: { id?: number; mask?: string },
  ): boolean | number {
    if (typeof by.id === 'number') return ignoreRulesService.removeById(userId, networkId, by.id);
    if (by.mask) return ignoreRulesService.removeByMask(userId, networkId, by.mask);
    return false;
  }

  /** One network's own rules (excludes globals). */
  listIgnoredFor(userId: number, networkId: number): IgnoreRuleRow[] {
    return ignoreRulesService.list(userId, networkId);
  }

  /** The user's global rules (apply on every network). */
  listGlobalIgnoresFor(userId: number): IgnoreRuleRow[] {
    return ignoreRulesService.listGlobal(userId);
  }

  setNickNote(userId: number, networkId: number, nick: string, note: string): NoteResult | null {
    return setNickNoteRow({ userId, networkId, nick, note });
  }

  getNickNote(userId: number, networkId: number, nick: string): NoteResult | null {
    return getNickNoteRow({ userId, networkId, nick });
  }

  // Metadata set on somebody else (#1449); the value arrives vetted.
  setNickMetadata(
    userId: number,
    networkId: number,
    nick: string,
    key: string,
    value: string | null,
  ): NickMetadataValues {
    return setNickMetadataRow({ userId, networkId, nick, key, value });
  }

  resetNickMetadata(
    userId: number,
    networkId: number,
    nick: string,
    key: string,
  ): NickMetadataValues {
    return resetNickMetadataRow({ userId, networkId, nick, key });
  }

  // Mark/unmark a relay bot (#277). Returns the stored row when marked, or null
  // after clearing the mark — the verb maps that to `marked`.
  setRelayBot(
    userId: number,
    networkId: number,
    nick: string,
    marked: boolean,
    pattern?: string,
    source?: string,
  ): RelayBotResult | null {
    if (!marked) {
      removeRelayBotRow({ userId, networkId, nick });
      return null;
    }
    return setRelayBotRow({ userId, networkId, nick, pattern, source });
  }
}

// Group every ignore row for a user by network so snapshotForUser can attach
// them to the matching per-network blob in one pass (mirrors the listPinned /
// listCollapsed shape).
function ignoresGrouped(userId: number): Map<number, IgnoreRuleRow[]> {
  const out = new Map<number, IgnoreRuleRow[]>();
  for (const row of listAllRulesForUser(userId)) {
    const { networkId, ...rule } = row;
    // Global rules (networkId null) ride a separate snapshot field, not a
    // per-network blob — skip them here.
    if (networkId == null) continue;
    const list = out.get(networkId);
    if (list) list.push(rule);
    else out.set(networkId, [rule]);
  }
  return out;
}

const ircManager = new IrcManager();
export default ircManager;
