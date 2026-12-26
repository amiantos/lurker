// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { EventEmitter } from 'events';
import { planChannelRejoins } from './channelRejoins.js';
export { planChannelRejoins };
import { IrcConnection } from './ircConnection.js';
import { TYPING_STATES } from './outbound.js';
import type { SendHooks } from './events.js';
import {
  EngineLink,
  engineConfigured,
  engineConnectionId,
  isOurConnectionId,
} from '../engineLink.js';
import * as systemLog from '../systemLog.js';
import connectScheduler from './connectScheduler.js';
import restoreGate from '../restoreGate.js';
import { listNetworksForUser, getNetwork, setNetworkUserDisconnected } from '../../db/networks.js';
import { listUserMetadataCache } from '../../db/userMetadataCache.js';
import { userMetadataView, METADATA_ABSENT_SNAPSHOT_DAYS } from './ircMetadata.js';
import { avatarClientUrl } from '../media/avatarProxy.js';
import type { Network } from '../../db/networks.js';
import {
  ensureOpen as ensureOpenBuffer,
  getBuffer,
  setAutojoin as setBufferAutojoin,
  setChannelKey as setBufferChannelKey,
  deleteBuffer,
  listAutojoinChannels,
  networkCasemapping,
} from '../../db/buffers.js';
import { redactSendTarget, hasMessageForTarget, replySendMsgid } from '../../db/messages.js';
import {
  DCC_ACTIVE_STATES,
  deleteQueuedXdcc,
  getDccTransfer,
  removeXdccPacks,
  markDccCancelled,
  updateDccTransferState,
  type DccTransferRow,
} from '../../db/dccTransfers.js';
import { dccFileBytes } from '../dcc/dccPaths.js';
import { findUserById, restrictionsOf } from '../../db/users.js';
import { ACCOUNT_REFUSAL, PROXY_REFUSAL, networkRefusal } from '../networkPolicy.js';
import {
  foldHost,
  UNRESTRICTED,
  type AccountRestrictions,
} from '../../../shared/accountRestrictions.js';
import { effectiveSetting } from '../settingsService.js';
import {
  getNetworkAwayState,
  listNetworkAwayStates,
  isAwayRow,
  writeAwayMarker,
  writeBackMarker,
} from '../../db/networkAwayState.js';
import { getReadState, setReadState } from '../../db/bufferReads.js';
import { listPinnedForUser, listPinnedIdsForUser } from '../../db/pinnedBuffers.js';
import { listCollapsedForUser, listCollapsedIdsForUser } from '../../db/nicklistCollapsed.js';
import {
  listChannelNotifyForUser,
  listChannelNotifyBuffersForUser,
} from '../../db/channelNotify.js';
import { listAllRulesForUser } from '../../db/ignoredMasks.js';
import type { IgnoreRuleRow, IgnoreRuleInput } from '../../db/ignoredMasks.js';
import ignoreRulesService from '../rules/ignoreRulesService.js';
import {
  listForUserGrouped as listNickNotesGrouped,
  setNote as setNickNoteRow,
  getNote as getNickNoteRow,
} from '../../db/nickNotes.js';
import type { NoteResult } from '../../db/nickNotes.js';
import {
  listNickMetadataGrouped,
  setNickMetadata as setNickMetadataRow,
  resetNickMetadata as resetNickMetadataRow,
} from '../../db/nickMetadata.js';
import type { NickMetadataValues } from '../../../shared/nickMetadata.js';
import {
  listForUserGrouped as listRelayBotsGrouped,
  setRelayBot as setRelayBotRow,
  removeRelayBot as removeRelayBotRow,
} from '../../db/relayBots.js';
import type { RelayBotResult } from '../../db/relayBots.js';
import { unfavoriteBuffer } from '../../db/favoriteBuffers.js';
import fishManager from '../fish/manager.js';
import type { FishKey } from '../../db/fishKeys.js';
import { splitAction, splitSay } from './messageSplit.js';
import db from '../../db/index.js';
import { reactionSendTarget } from '../../db/reactions.js';
import { isDccChatTarget, dccChatPeer } from '../../../shared/channels.js';
import {
  dccChatHostFor,
  dccChatHostsFor,
  dccChatHostsForUser,
  dccChatKey,
  type DccChatHost,
} from '../dcc/dccChatSessions.js';

// What markRead emits as 'read-marker'.
export interface ReadMarkerMove {
  userId: number;
  networkId: number | null;
  target: string;
  lastReadId: number;
}

// What an /away or /back covers: one network, or every network the account has (#994).
export type AwayScope = number | 'all';

// `all` is the -all/-one flag; unset follows away.all_networks. No network means
// every network: older apps and luir send the away frame without one.
export function resolveAwayScope(
  userId: number,
  networkId: number | null | undefined,
  all?: boolean,
): AwayScope {
  if (networkId == null) return 'all';
  const everywhere = all ?? !!effectiveSetting(userId, 'away.all_networks');
  return everywhere ? 'all' : networkId;
}

// What setAway and clearAway emit as 'away'. `networkIds`: networks whose state flipped.
export interface AwayChange {
  userId: number;
  networkIds: number[];
  active: boolean;
  origin?: unknown;
}

interface AwayStateRow {
  away_datetime: string | null;
  back_datetime: string | null;
  away_message: string | null;
  auto_set: number | null;
}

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

function awayWhere(networks: Network[]): string {
  if (networks.length === 1) return ` on ${networks[0].name}`;
  return networks.length > 1 ? ` on ${networks.length} networks` : '';
}

/**
 * Per wire line of a message (#1149): `sent`, or `dropped` (lost with its socket,
 * or refused by Lurker). `text` is the line body as the sender chunked it, which
 * the bouncer keys its echoes by.
 */
export interface LineHooks {
  sent?: (text: string) => void;
  /** `why` is set only when Lurker itself decided not to send. */
  dropped?: (text: string, why?: string) => void;
}

// `row` publishes the sender's own row when the line goes; omitted where the
// server's echo is the row.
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
 * Whether the bulk paths (boot, un-pause, a lifted restriction) bring a network
 * up. A disconnect the user asked for holds until they connect again (#1588).
 */
function comesBackUnasked(network: Network): boolean {
  return !!network.autoconnect && !network.user_disconnected;
}

function engineHolds(userId: number, networkId: number): boolean {
  return engineConfigured() && EngineLink.shared().holds(engineConnectionId(userId, networkId));
}

// Cached metadata of a network with no live connection (#1246), over the same
// window as IrcConnection.metadataInSnapshot.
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
  // The link the reconcile listeners are on, so a replaced link (tests rebuild the
  // singleton) is hooked afresh.
  private reconcileHookedLink: EngineLink | null = null;
  // Why each network's last connect attempt failed, until it next connects. Held
  // here because a connect refused over the network's settings drops its connection
  // from the map. `seq` tells a fresh failure from an identical earlier one.
  private connectionErrors = new Map<number, Map<number, { text: string; seq: number }>>();
  private connectionErrorSeq = 0;

  constructor() {
    super();
    this.byUser = new Map();
    // Registered first, so an error is recorded before any other listener reads it.
    this.on('event', (event) => this.noteConnectionError(event));
  }

  connectionError(userId: number, networkId: number): string | null {
    return this.connectionErrors.get(userId)?.get(networkId)?.text ?? null;
  }

  /** Identifies the current recording; 0 for none. */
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

  private forgetConnectionError(userId: number, networkId: number): void {
    const errors = this.connectionErrors.get(userId);
    if (!errors?.delete(networkId)) return;
    if (errors.size === 0) this.connectionErrors.delete(userId);
  }

  // Call once the row is written (or gone); the bouncer notifies its
  // bouncer-networks-notify clients.
  networkChanged(userId: number, networkId: number): void {
    const network = getNetwork(networkId, userId);
    if (!network) this.forgetConnectionError(userId, networkId);
    // Most of an edit (host, nick, credentials) waits for the next connect; what
    // can apply to the live connection does so here.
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

  // A connection that can be written to. A dropped network keeps its IrcConnection
  // in the map through the outage, and irc-framework's write() silently drops the
  // line on a dead socket (#809). Reads of last-known state do not go through here.
  writableConnection(userId: number, networkId: number): IrcConnection | null {
    const conn = this.getConnection(userId, networkId);
    return conn && conn.state === 'connected' ? conn : null;
  }

  listConnections(userId: number): IrcConnection[] {
    return Array.from(this.connectionsForUser(userId).values());
  }

  initForUser(userId: number): void {
    // Bulk path: connects go through the per-host scheduler (#236). Interactive
    // connects call startNetwork without `deferrable` and are immediate.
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
      // Again when the link (re)connects with a fresh held list, and whenever the
      // engine offers a session after that.
      const link = EngineLink.shared();
      if (this.reconcileHookedLink !== link) {
        this.reconcileHookedLink = link;
        link.on('ready', () => this.reconcileEngine());
        link.on('held', (id: string) => this.reconcileHeld(link, id));
      }
    }
  }

  // Engine mode: sockets the engine holds that no connection here speaks for. A
  // held socket outranks the autoconnect flag, so it is adopted when policy allows
  // and the user did not disconnect it (#1588), and closed otherwise: a paused
  // account must not stay on IRC.
  reconcileEngine(): void {
    const link = EngineLink.shared();
    if (link.state !== 'ready') return;
    for (const id of link.held) this.reconcileHeld(link, id);
  }

  private reconcileHeld(link: EngineLink, id: string): void {
    // The engine should only offer this instance's sessions, but a foreign id would
    // parse into someone else's rowids, so the prefix is checked here too.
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
      // The user disconnected this network while the link was down, so the QUIT
      // never reached the engine (#1588).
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
      // requestClose queues, so a link drop cannot lose the close: EngineLink flushes
      // pending closes before it emits 'ready', before anything can adopt the socket.
      link.requestClose(id);
    }
  }

  /**
   * The connect gate: every path that opens a socket clears it here, including
   * auto-reconnect retries (#616) and boot-time autoconnect under the instance
   * lockdown (#298). Gating only the create route would let an existing network
   * bypass the lockdown, and a retry's backoff can outlive the network row. The
   * reason is shown to the user. Returns the network row so startNetwork does not
   * read it again (#460).
   */
  connectGate(
    userId: number,
    networkId: number,
  ): { ok: true; network: Network } | { ok: false; reason: string } {
    const user = findUserById(userId);
    if (user?.is_paused) return { ok: false, reason: 'this account is paused' };
    const network = getNetwork(networkId, userId);
    if (!network) return { ok: false, reason: 'this network no longer exists' };
    // The user row just read, not the id: this runs once per network at boot.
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
   * connectGate for auto-reconnect (#616). A refused retry drops the connection
   * from the map: startNetwork is a no-op while a connection object exists, so the
   * network would never come back. The refusal still reaches the client, because
   * events go through the onEvent closure, not the map.
   */
  private gateReconnect(
    userId: number,
    networkId: number,
  ): { ok: true } | { ok: false; reason: string } {
    const gate = this.connectGate(userId, networkId);
    if (!gate.ok) this.connectionsForUser(userId).delete(networkId);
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
      // #1085: pumps the connection mapped now, which may not be the one whose
      // receive just ended.
      pumpXdcc: () => this.getConnection(userId, networkId)?.pumpXdccQueue(),
      // #616: asked before each retry opens a socket. Read live, because pause and
      // lockdown can change mid-backoff.
      reconnectGate: () => this.gateReconnect(userId, networkId),
      // onTakenOver (engine mode): a newer process claimed this connection, so it is
      // dropped and disposed for the next /connect to build afresh.
      // onNeedsRebuild: a dial refused over configuration (a client certificate that
      // cannot be presented) never retries, and the fix edits the network row, so
      // the object built from the old row is dropped.
      onNeedsRebuild: () => {
        if (this.connectionsForUser(userId).get(networkId) !== conn) return;
        this.connectionsForUser(userId).delete(networkId);
        // Disposed too: once unmapped, stopNetwork/disposeNetwork cannot reach it,
        // and it may still own DCC sockets, resume timers and a lag pinger.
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
    // Must precede connect(): the 'registered' handler re-asserts AWAY from this
    // state.
    conn.applyAwayState(awayStateFromRow(getNetworkAwayState(networkId)));

    const connRef = conn;
    // Revalidated because a deferred launch may have waited in the scheduler while
    // the connection was disposed, stopped or replaced.
    const launch = (): void => {
      if (this.getConnection(userId, networkId) !== connRef || connRef.disposed) return;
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
    // An attach registers nothing on the ircd, so it skips the per-host stagger.
    if (opts.deferrable && !engineHolds(userId, networkId)) {
      connectScheduler.schedule(network.host, launch);
    } else {
      launch();
    }
    // Autojoin is written on the join echo, never the request, so a forwarded or
    // failed join is not replayed. On a re-attach the pass waits for the replay and
    // joins only what the socket is not in.
    const rejoin = (onlyMissing: boolean): void => {
      // Registered on the client directly, outside IrcConnection's gate (#936): a
      // network edit mid-registration disposes the connection with the 001 already
      // on its way.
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

  // `/flushq` (#1322): drops the network's queued outgoing messages and returns how many.
  flushSendQueue(userId: number, networkId: number): number {
    return this.getConnection(userId, networkId)?.flushSendQueue() ?? 0;
  }

  /**
   * The user asked to connect: ends an earlier user disconnect, so "Reconnect
   * automatically" governs the network again (#1588). Called before the caller's
   * refusal check, so a restriction lifting later brings the network back.
   * Not part of startNetwork: a socket the engine kept open (reconcileHeld) is not the user asking.
   */
  connectAsked(userId: number, networkId: number): void {
    setNetworkUserDisconnected(networkId, userId, false);
  }

  stopNetwork(userId: number, networkId: number, reason?: string): void {
    // Keeps the network down across a restart (#1588). Before the early return:
    // a network with no connection to close was still told to stay down.
    setNetworkUserDisconnected(networkId, userId, true);
    const conn = this.getConnection(userId, networkId);
    if (!conn) return;
    systemLog.log({
      userId,
      scope: `net:${conn.network.name}`,
      fields: { networkId },
      text: reason ? `Stopping: ${reason}` : 'Stopping',
    });
    // The one disconnect path that is always a person asking, so it writes the
    // quit's own lines, or says so when it cancels a pending retry.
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

  // startNetwork alone is a no-op when a connection object is already in the
  // map, even a disconnected one.
  restartNetwork(
    userId: number,
    networkId: number,
    reason: string = 'reconnecting',
  ): IrcConnection | null {
    // The quit leaves its line (#1510). Before the dispose, after which nothing is written.
    this.getConnection(userId, networkId)?.announceOwnQuit(reason);
    this.disposeNetwork(userId, networkId, reason);
    return this.startNetwork(userId, networkId);
  }

  joinChannel(userId: number, networkId: number, name: string, key?: string): boolean {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return false;
    // Join payloads are unvalidated: a non-string key makes encryptSecret throw
    // on the unguarded ws path. An empty key becomes undefined so a keyless
    // re-join keeps the stored key (soju does the same); MODE -k clears a stale one.
    const safeKey = typeof key === 'string' && key !== '' ? key : undefined;
    // The buffers row is written by the join echo, not the request, so a
    // forward (470) or a ban leaves no row behind; the key is stashed until then.
    // A channel already joined gets no echo: its row and key are written here,
    // and nothing is stashed, since a later join's echo would misapply it.
    // isChannelJoined is fold-aware (#707): a raw map probe misses `#ops{1}`
    // joined as `#ops[1]` on an rfc1459 network and stashes an orphaned key.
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
      // Keyless and not joined: send the key on file, or a parted +k channel
      // draws a 475 (#873). ZNC does the same (CChan::JoinUser); soju joins keyless.
      // A key still stashed belongs to an earlier keyed JOIN that got no echo;
      // dropped so this JOIN's echo does not store it over the working one.
      conn.takeStashedJoinKey(name);
      // decryptSecret throws on a key stored under a rotated key-id, and this
      // is the unguarded ws path.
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
    // Update-only: /part is not gated on membership, and parting a channel with
    // no row must not create one.
    setBufferAutojoin(userId, networkId, name, false);
    // The open/closed state is left alone: /close runs close then partChannel,
    // and reopening here would undo the close.
    conn.part(name, reason);
    return true;
  }

  forgetChannel(userId: number, networkId: number, name: string): void {
    // A buffer with history survives. Otherwise the row goes, favorite first so
    // the cascade leaves no position hole; callers re-publish favorites.
    if (hasMessageForTarget(networkId, name)) {
      setBufferAutojoin(userId, networkId, name, false);
      setBufferChannelKey(userId, networkId, name, null);
    } else {
      unfavoriteBuffer(userId, networkId, name);
      deleteBuffer(userId, networkId, name);
    }
  }

  // DCC transfer actions (#270). Accept needs a live connection to dial the
  // bot; reject and cancel fall back to a DB-only state flip.
  acceptDccTransfer(
    userId: number,
    transferId: number,
  ): 'ok' | 'not-found' | 'not-connected' | 'not-pending' {
    const row = getDccTransfer(userId, transferId);
    if (!row) return 'not-found';
    // Any other state would be a silent no-op in acceptPendingDcc; the route answers 409.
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
    // The DB-only fallback mirrors the connected path's state guard, so a late
    // reject cannot overwrite a terminal row.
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
    // No receiver: the row's byte count is the last checkpoint, so the file on
    // disk is the truth (#1125).
    else if (DCC_ACTIVE_STATES.has(row.state))
      markDccCancelled(transferId, dccFileBytes(row.destination_path));
    return true;
  }

  /** Queues XDCC packs from a bot (#1085). Null when the network has no
   *  connection object; else the rows queued, none when every pack was already
   *  waiting or out. */
  queueXdcc(userId: number, networkId: number, bot: string, packs: number[]): number[] | null {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return null;
    return conn.queueXdcc(bot, packs);
  }

  /** A null `packs` takes every pack out of the bot's queue. */
  unqueueXdcc(userId: number, networkId: number, bot: string, packs: number[] | null): number {
    const conn = this.getConnection(userId, networkId);
    if (conn) return conn.unqueueXdcc(bot, packs);
    const { deleted } = removeXdccPacks(userId, networkId, bot, packs);
    if (deleted.length)
      this.emit('user-frame', userId, { kind: 'dcc-transfers-cleared', ids: deleted });
    return deleted.length;
  }

  /** Retries a failed queued pack at the front of its bot's queue. */
  retryXdcc(userId: number, row: DccTransferRow): number | 'not-connected' | 'not-queued' {
    const conn = this.dccConnection(userId, row);
    if (!conn) return 'not-connected';
    return conn.retryXdcc(row) ?? 'not-queued';
  }

  // A null network_id: the transfer's network no longer exists.
  private dccConnection(userId: number, row: DccTransferRow): IrcConnection | null {
    return row.network_id === null ? null : this.getConnection(userId, row.network_id);
  }

  // The host that owns the peer's session comes first: after a Disconnect and
  // reconnect the mapped connection is a new object while the old one still
  // holds the chat socket. The mapped one is the fallback that reports no live chat.
  private dccChatOwner(userId: number, networkId: number, peer: string): DccChatHost | null {
    return (
      dccChatHostFor(dccChatKey(userId, networkId), peer) ?? this.getConnection(userId, networkId)
    );
  }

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

  /** False only when the network has no connection object; an unregistered
   *  connection reports its own failure into the `=nick` buffer. */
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

  /** False when there was nothing to close. */
  dccChatClose(userId: number, networkId: number, nick: string): boolean {
    // The owner holds the live session and the mapped connection a pending
    // offer; they can be different objects.
    const owner = dccChatHostFor(dccChatKey(userId, networkId), nick);
    const mapped = this.getConnection(userId, networkId);
    let closed = false;
    for (const host of new Set([owner, mapped])) {
      if (host && host.closeDccChat(nick)) closed = true;
    }
    return closed;
  }

  /** For a network being deleted. Not part of disposeNetwork, which Reconnect
   *  runs through and a chat should survive. Required before the row goes: a
   *  chat's owner may no longer be in the map, and its socket would publish
   *  into a deleted network. */
  endDccChats(userId: number, networkId: number, reason: string): void {
    for (const host of dccChatHostsFor(dccChatKey(userId, networkId))) {
      try {
        host.closeAllDccChats(reason);
      } catch (_) {
        /* ignore — teardown must reach the rest */
      }
    }
  }

  // Long text is split to what one relayed line can carry (#1043) and published
  // per chunk, as peers see it. A bouncer client's line that fits goes as one (#1041).
  // `opts.replyTo`: id of the stored line this answers (IRCv3 reply, #993). Only
  // the first line carries the tags; dropped silently where it cannot apply.
  send(
    userId: number,
    networkId: number,
    target: string,
    text: string,
    opts: { replyTo?: number; lineHooks?: LineHooks } = {},
  ): boolean {
    // A `=nick` buffer is a DCC chat on its own TCP socket and must never reach
    // IRC as a target. The composer, the MCP send_message verb and a bouncer
    // client's PRIVMSG all converge here.
    // Ahead of the writable gate: the chat works while the IRC network is down.
    if (isDccChatTarget(target)) {
      const dcc = this.dccChatOwner(userId, networkId, dccChatPeer(target));
      return dcc ? dcc.dccChatSend(dccChatPeer(target), text) : false;
    }

    // writableConnection, not getConnection: a network in reconnect backoff has
    // a connection object that silently drops every line (#809). The composer
    // clears its input before the ack; the body survives in its error toast.
    const conn = this.writableConnection(userId, networkId);
    if (!conn) return false;

    // FiSH (#1607): to a keyed name the text goes as `+OK` lines, cut so the
    // ciphertext fits a line. No multiline batch: no other FiSH client reads one.
    // With echo-message the echo is adopted as the row (ircConnection.readFish).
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
    // With draft/multiline, a compose of more than one PRIVMSG goes as batches:
    // one message and one self row per batch (#381). conn.outboundBatches is the
    // gate shared with the bouncer and matched by the client's multilineMessageCount.
    // With echo-message the echo is adopted as the self row (real msgid and
    // server time, #450), so the optimistic publish is skipped.
    const adoptEcho = conn.echoActive();
    // The self row is a reply only when the tags went out.
    const reply = this.replyFor(conn, userId, networkId, target, opts.replyTo);
    // No batch to a keyed name, even for a line sent in the clear: its row is
    // marked, and a batch's echo is put together elsewhere.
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

  // FiSH (#1607): `key` is null when the line goes as it is, `text` has a `+p `
  // escape removed, `row` is the self row for a chunk. A line already FiSH (a
  // bouncer client's own) is stored as its echo would be read. `@#chan` uses the channel's key.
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

  // Sending in the clear instead would defeat the key.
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
   * The text of each self row a line to `target` is published as; null when the
   * name has no FiSH key. The bouncer names the echoes it owes a client by these.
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

  // Null when `messageId` cannot be replied to in `target`.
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

  action(
    userId: number,
    networkId: number,
    target: string,
    text: string,
    opts: { replyTo?: number; lineHooks?: LineHooks } = {},
  ): boolean {
    // A `=nick` buffer is a DCC chat and must never reach IRC as a target.
    // Ahead of the writable gate: the chat works while the IRC network is down.
    if (isDccChatTarget(target)) {
      const dcc = this.dccChatOwner(userId, networkId, dccChatPeer(target));
      return dcc ? dcc.dccChatSend(dccChatPeer(target), text, { action: true }) : false;
    }

    // A connection in reconnect backoff silently drops every line (#809).
    const conn = this.writableConnection(userId, networkId);
    if (!conn) return false;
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
          // Matches the adopted echo, which stamps kind:'action'.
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

  // Like send(): the self copy is published only where echo-message is absent.
  notice(
    userId: number,
    networkId: number,
    target: string,
    text: string,
    opts: { lineHooks?: LineHooks } = {},
  ): boolean {
    // A `=nick` buffer is a DCC CHAT on its own socket and must never reach the
    // wire as a target. Composer, MCP and bouncer clients all converge here.
    // Ahead of the connected gate: the chat works while the network is down.
    if (isDccChatTarget(target)) {
      const dcc = this.dccChatOwner(userId, networkId, dccChatPeer(target));
      return dcc ? dcc.dccChatSend(dccChatPeer(target), text) : false;
    }

    // Phantom-send gate, as in send() (#809).
    const conn = this.writableConnection(userId, networkId);
    if (!conn) return false;
    const adoptEcho = conn.echoActive();
    const fish = this.fishOutgoing(conn, userId, networkId, target, text);
    if (this.refuseUnreadableFishKey(conn, target, fish)) return false;
    text = fish.text;
    const key = fish.key;
    const chunks = key
      ? this.fishChunks(conn, key, 'notice', target, text)
      : conn.sayChunks('NOTICE', target, text);
    for (const chunk of chunks) {
      // A notice kept out of its target's buffer shows in the server buffer
      // (#1174). Decided here so a wait in the queue cannot part the row from its
      // pending line.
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
    // DCC CHAT has no TAGMSG, and `=nick` on the wire would be a leak.
    if (!target || target.startsWith(':server:') || isDccChatTarget(target)) return false;
    if (!TYPING_STATES.has(state)) return false;
    conn.sendTyping(target, state);
    return true;
  }

  // False when there is nothing to send to: a disconnected network, a line with
  // no msgid, a network that cannot carry reactions.
  react(userId: number, messageId: number, value: string, remove: boolean): boolean {
    const dest = reactionSendTarget(userId, messageId);
    if (!dest) return false;
    // A network in reconnect backoff keeps its connection object, and a TAGMSG
    // written to it is dropped (#809).
    const conn = this.writableConnection(userId, dest.networkId);
    if (!conn) return false;
    return conn.sendReaction(dest.target, dest.msgid, value, remove);
  }

  // Asks the network to delete a stored line (#1013). Nothing is written: the
  // network's REDACT echo applies it, and its FAIL refuses a line the user may
  // not delete, so ownership is not checked here.
  redact(userId: number, messageId: number, reason?: string | null): boolean {
    const dest = redactSendTarget(userId, messageId);
    if (!dest) return false;
    const conn = this.writableConnection(userId, dest.networkId);
    if (!conn) return false;
    return conn.sendRedact(dest.target, dest.msgid, reason);
  }

  probePresence(userId: number, networkId: number, nick: string): boolean {
    const conn = this.getConnection(userId, networkId);
    if (!conn) return false;
    conn.probePresence(nick);
    return true;
  }

  // `issuingTarget` is the buffer the reply routes back to. False when the
  // network is not writable (#809) or the target is a `=nick` DCC chat, which
  // must not reach the IRC wire.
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

  // The pointer only moves forward. 'read-marker' fires when it moved, which is
  // how the bouncer tells its clients; the caller sends the apps' read-state
  // frame. Returns the pointer after the write.
  markRead(userId: number, networkId: number | null, target: string, messageId: number): number {
    const before = getReadState(userId, networkId, target);
    const after = setReadState(userId, networkId, target, messageId);
    if (after > before) {
      const move: ReadMarkerMove = { userId, networkId, target, lastReadId: after };
      this.emit('read-marker', move);
    }
    return after;
  }

  // Auto-away (autoSet) never replaces an away already set: the first one's time
  // is when the user left. `since` backdates to when the user went idle (#155).
  // `origin` rides the 'away' event so a bouncer client can send its own 306.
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
      // A repeated manual away is a no-op: irssi sends /away to every network,
      // and through the bouncer each copy lands here.
      return !!row!.auto_set || row!.away_message !== trimmed;
    });
    if (changed.length === 0) return 0;
    const turnedOn = changed.filter((n) => !isAwayRow(rows.get(n.id))).map((n) => n.id);
    // One transaction, so one fsync for an -all.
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
    // Reconnect re-asserts call applyAwayState directly and are not logged.
    systemLog.log({
      userId,
      scope: 'away',
      fields: scope === 'all' ? null : { networkId: scope },
      text: autoSet
        ? `Auto-away: ${trimmed}`
        : `You're now marked away${awayWhere(changed)}: ${trimmed}`,
    });
    // A new message while already away is not a state change.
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

  // The away fields are kept so the client can render the completed pair.
  // Auto-clear (autoSet) only clears networks auto-away set, leaving a manual
  // /away alone, as ZNC's simple_away and The Lounge do.
  clearAway(
    userId: number,
    scope: AwayScope,
    { autoSet = false, origin }: { autoSet?: boolean; origin?: unknown } = {},
  ): number {
    // From the rows, not the network list: presence calls this often, and a
    // network that was never away has no row.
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

  private awayScopeNetworks(userId: number, scope: AwayScope): Network[] {
    if (scope === 'all') return listNetworksForUser(userId);
    const network = getNetwork(scope, userId);
    return network ? [network] : [];
  }

  // Must run before the user row is deleted: a PRIVMSG arriving on a live
  // connection afterwards crashes the process on a FOREIGN KEY violation
  // against networks(id).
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
    // Chats owned by connections a Disconnect already dropped from the map.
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

  // Tears down IRC connections but leaves WS sockets and the session: a paused
  // user keeps read-only access. Call setUserPaused(id, true) first so the
  // startNetwork gate stops an in-flight reconnect timer.
  suspendUser(userId: number): void {
    const userMap = this.byUser.get(userId);
    if (userMap) {
      for (const conn of userMap.values()) {
        try {
          // disconnect(), not dispose(): dispose() makes publish() swallow the
          // 'disconnected' state event, and the still-open client would keep
          // showing the network as connected.
          conn.disconnect();
        } catch (_) {
          /* ignore */
        }
      }
      this.byUser.delete(userId);
    }
    this.emit('user-suspended', { userId });
  }

  // Call after setUserPaused(id, false) so the startNetwork gate lets the
  // connections through.
  resumeUser(userId: number): void {
    this.initForUser(userId);
    this.emit('user-resumed', { userId });
  }

  // Call after setUserRestrictions so a retry timer firing mid-teardown meets
  // the closed gate. Narrowing drops live connections the new host list refuses
  // at once: waiting for a reconnect would let a limited account keep chatting.
  // They quit with the default message, so no channel is told of the policy.
  // Widening starts the networks the old list refused and the new one allows,
  // which have no connection; one the user disconnected stays down.
  restrictUser(
    userId: number,
    next: AccountRestrictions,
    prev: AccountRestrictions = UNRESTRICTED,
  ): void {
    const userMap = this.byUser.get(userId);
    if (userMap && next.networks !== null) {
      const allowed = new Set(next.networks);
      // A Map iterator tolerates deletion during iteration.
      for (const [networkId, conn] of userMap) {
        // A user's own proxy is a destination the list never named, so a proxied
        // connection goes even when its host is allowed.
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
        // Refused by the old list and allowed by the new one, so an uploads-only
        // change or a shrunken list starts nothing. Under a list a proxied
        // network would be refused again (proxyBlockedReason).
        const host = foldHost(network.host);
        const refused = network.proxy_enabled
          ? now === null
          : !was.has(host) && (now === null || now.has(host));
        if (!refused) continue;
        // connectGate re-reads the stored restrictions, so a host still refused
        // yields null.
        this.startNetwork(userId, network.id, { deferrable: true });
      }
    }
    this.emit('user-restricted', { userId, restrictions: next });
  }

  shutdown(): void {
    // A staggered launch could otherwise fire against a connection being torn
    // down.
    connectScheduler.reset();
    // Each detach below releases its refresh step synchronously, which would
    // grant the next queued one to a closing connection (#842).
    restoreGate.reset();
    for (const userMap of this.byUser.values()) {
      for (const conn of userMap.values()) {
        try {
          conn.flushMetadataCache();
          // Engine mode leaves the sockets in the engine for the next process.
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
    // The same three keyed by buffer id, the identity (CLIENT_PROTOCOL §5.2).
    const pinIdsByNetwork = listPinnedIdsForUser(userId);
    const collapsedIdsByNetwork = listCollapsedIdsForUser(userId);
    const notifyBuffersByNetwork = listChannelNotifyBuffersForUser(userId);
    const ignoresByNetwork = ignoresGrouped(userId);
    const notesByNetwork = listNickNotesGrouped(userId);
    const nickMetadataByNetwork = listNickMetadataGrouped(userId);
    const relayBotsByNetwork = listRelayBotsGrouped(userId);
    const networksById = new Map(listNetworksForUser(userId).map((n) => [n.id, n]));
    const withExtras = <T extends { networkId: number }>(snap: T) => {
      const networkId = snap.networkId;
      const net = networksById.get(networkId);
      const chatHosts = dccChatHostsFor(dccChatKey(userId, networkId));
      return {
        ...snap,
        pinned: pinsByNetwork.get(networkId) || [],
        pinnedIds: pinIdsByNetwork.get(networkId) || [],
        collapsedNicklists: collapsedByNetwork.get(networkId) || {},
        collapsedNicklistIds: collapsedIdsByNetwork.get(networkId) || {},
        // Also on the REST payload; here for a client that was away for the
        // change (#1432, #1034).
        collapsed: !!net?.collapsed,
        hideMuted: !!net?.hide_muted,
        channelNotify: notifyByNetwork.get(networkId) || {},
        channelNotifyBuffers: notifyBuffersByNetwork.get(networkId) || [],
        // Deprecated, always empty (RPE2E, #422). Still sent for a client that
        // reads it.
        e2eChannels: [],
        fishTargets: fishManager.targets(userId, networkId),
        ignoredMasks: ignoresByNetwork.get(networkId) || [],
        nickNotes: notesByNetwork.get(networkId) || [],
        // Set by the user on other people (#1449); a client lays it over
        // `userMetadata`.
        nickMetadata: nickMetadataByNetwork.get(networkId) || [],
        relayBots: relayBotsByNetwork.get(networkId) || [],
        // From the session registry, not conn.snapshot(): a DCC chat outlives
        // its connection's place in the map.
        dccChats: chatHosts.flatMap((h) => h.liveDccChatPeers()),
        // The subset over TLS (#1157). A second list because `dccChats` is a
        // list of nicks to every client.
        dccSecureChats: chatHosts.flatMap((h) => h.liveSecureDccChatPeers()),
        // Offers awaiting an answer; the client reconciles its sticky toasts
        // against this. A pending offer only lives on a mapped connection:
        // disconnect() ends handshakes before stopNetwork unmaps it.
        dccChatOffers: this.getConnection(userId, networkId)?.pendingDccChatOffers() ?? [],
      };
    };
    const live = this.listConnections(userId);
    const liveIds = new Set(live.map((conn) => conn.network.id));
    const out: unknown[] = live.map((conn) => withExtras(conn.snapshot()));
    // Networks with no live connection still own persisted buffers. A
    // disconnected blob in conn.snapshot()'s shape lets the client render them
    // read-only; the buffer rows arrive via the backlog frames.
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
          // Last known records of other nicks, so an offline network's history
          // keeps its avatars (#1246).
          userMetadata: offlineUserMetadata(net.id),
          metadataLimits: null,
          // Buffers are still named and matched while the network is off (#1425).
          casemapping: networkCasemapping(net.id),
        }),
      );
    }
    return out;
  }

  /**
   * Drops cached records of departed nicks with no lines left after a retention
   * pass (#1246). Offline networks are pruned when their connection next loads.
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

  // networkId null is a global rule, applying on every network (#350).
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

  listGlobalIgnoresFor(userId: number): IgnoreRuleRow[] {
    return ignoreRulesService.listGlobal(userId);
  }

  setNickNote(userId: number, networkId: number, nick: string, note: string): NoteResult | null {
    return setNickNoteRow({ userId, networkId, nick, note });
  }

  getNickNote(userId: number, networkId: number, nick: string): NoteResult | null {
    return getNickNoteRow({ userId, networkId, nick });
  }

  // The value arrives vetted (#1449).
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

  // Returns the stored row when marked, null after clearing (#277).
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

function ignoresGrouped(userId: number): Map<number, IgnoreRuleRow[]> {
  const out = new Map<number, IgnoreRuleRow[]>();
  for (const row of listAllRulesForUser(userId)) {
    const { networkId, ...rule } = row;
    // Global rules ride a separate snapshot field.
    if (networkId == null) continue;
    const list = out.get(networkId);
    if (list) list.push(rule);
    else out.set(networkId, [rule]);
  }
  return out;
}

const ircManager = new IrcManager();
export default ircManager;
