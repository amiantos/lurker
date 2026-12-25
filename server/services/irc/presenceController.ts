// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Client as IrcClient } from 'irc-framework';
import { hasMessageForTarget, hasConversationForTarget } from '../../db/messages.js';
import type { Network } from '../../db/networks.js';
import {
  type PeerPresence,
  type PeerState,
  getPeerPresence,
  listPeerPresenceForNetwork,
  writePeerState,
  deletePeerPresence,
} from '../../db/peerPresence.js';
import { MonitorList, type MonitorHolder, type MonitorSync } from './monitorList.js';
import type { SendPriority } from './sendPacer.js';
import { type IrcEvent, type EnrichedEvent, isDmTargetName } from './events.js';
import type { ChannelState } from './channelState.js';
import type { TrackReason, PeerWatch } from './presence.js';
import { MetadataController } from './metadataController.js';

/** What presence needs of the connection it belongs to. */
export interface PresenceHost {
  readonly network: Network;
  readonly client: IrcClient;
  readonly state: string;
  readonly disposed: boolean;
  readonly restoring: boolean;
  readonly currentNick: string;
  readonly regainNick: string | null;
  readonly channels: Map<string, ChannelState>;
  readonly heardAccounts: Map<string, string>;
  readonly monitor: MonitorList;
  readonly useMonitor: boolean;
  readonly monitorLimit: number;
  readonly isupportComplete: boolean;
  readonly metadata: Pick<
    MetadataController,
    'syncPeerMetadata' | 'noteNickPresent' | 'forgetUserMetadata'
  >;
  publish(event: IrcEvent): EnrichedEvent | void;
  publishEphemeral(event: IrcEvent): void;
  serverTarget(): string;
  statusTarget(target: string): { channel: string; prefix: string } | null;
  inSharedChannel(nick: string): boolean;
  logNet(text: string, level?: string): void;
  withPriority(priority: SendPriority | undefined, fn: () => void): void;
  noteSeenOnline(nick: string): void;
  forgetAccepted(nick: string): void;
}

/** One connection's watch on its peers: who it tracks and why, the MONITOR
 *  list that follows from that, and what clients are told of each peer's
 *  presence and account. */
export class PresenceController {
  constructor(private readonly conn: PresenceHost) {
    this.trackedPeers = new Map();
    this.toldPeerAccounts = new Map();
    this.pendingMonitorSeed = false;
  }

  // Keyed by lowercased nick. The MONITOR watch and the peer_presence_state row
  // are added with a nick's first reason and removed with its last.
  private trackedPeers: Map<string, PeerWatch>;

  // What clients were last told of each tracked peer's account (#646), by
  // lowercase nick, so a peer is only spoken of again when it changes.
  private toldPeerAccounts: Map<string, string>;

  private pendingMonitorSeed: boolean;

  // Nicks watched by MONITOR lines sent raw (connect commands, /quote), held as
  // a separate list so a raw MONITOR C can't wipe other watches. Folded nick →
  // the nick as sent.
  private readonly rawMonitored = new Map<string, string>();

  private readonly rawMonitorHolder: MonitorHolder = {
    monitorTargets: () => this.rawMonitored.values(),
    onMonitorDropped: (nicks, limit) => this.dropRawMonitors(nicks, limit),
  };

  // The nick as sent if it is a tracked peer other than self, else null.
  eligiblePeer(nick: string | undefined | null): string | null {
    if (!nick) return null;
    const me = this.conn.currentNick;
    if (me && nick.toLowerCase() === me.toLowerCase()) return null;
    const lower = nick.toLowerCase();
    if (!this.trackedPeers.has(lower)) return null;
    return nick;
  }

  // Targets the server buffer, not the DM: wsHub drops events for closed
  // buffers, and presence must still reach DMs the user dismissed.
  publishPeerPresence(nick: string, row: PeerPresence | null, cameOnline = false): void {
    this.conn.publishEphemeral({
      type: 'peer-presence',
      target: this.conn.serverTarget(),
      nick,
      state: row?.state || null,
      stateAt: row?.stateAt || null,
      awayMessage: row?.awayMessage || null,
      // True only on an offline→online transition; wsHub fires the favorited-DM
      // came-online push from it.
      cameOnline,
    });
  }

  // Gated per state so stateAt marks the transition, not later re-assertions:
  // 'online' only from offline or null, 'back' only from away, 'offline' and
  // 'away' unless already so. awayMessage is stored only for 'away'.
  markPeerEvent(nick: string, state: PeerState, awayMessage: string | null = null): void {
    const canonical = this.eligiblePeer(nick);
    if (!canonical) {
      return;
    }
    // On every sighting, not just transitions: the stored state can say online
    // from before a restart, when this socket has accepted nobody yet.
    if (state === 'offline') {
      this.conn.forgetAccepted(canonical);
      // The account heard of them goes with them (#646).
      this.conn.heardAccounts.delete(canonical.toLowerCase());
      this.syncPeerAccount(canonical);
    } else this.conn.noteSeenOnline(canonical);
    const prev = getPeerPresence(this.conn.network.id, canonical);
    const prevState = prev?.state || null;
    let allowed = false;
    if (state === 'online') allowed = prevState === null || prevState === 'offline';
    else if (state === 'offline') allowed = prevState !== 'offline';
    else if (state === 'away') allowed = prevState !== 'away';
    else if (state === 'back') allowed = prevState === 'away';
    if (!allowed) {
      // Already away, and now told why (the 301 a message to them draws, after a
      // WHO that gave no reason). Keep the reason without moving stateAt.
      if (state === 'away' && awayMessage && prev && prev.awayMessage !== awayMessage) {
        const next = writePeerState(
          this.conn.network.id,
          canonical,
          'away',
          prev.stateAt,
          awayMessage,
        );
        this.publishPeerPresence(canonical, next);
      }
      return;
    }
    const stateAt = new Date().toISOString();
    const message = state === 'away' ? awayMessage || null : null;
    const next = writePeerState(this.conn.network.id, canonical, state, stateAt, message);
    // away/back arrive via away-notify, not the MONITOR numerics, so the
    // online/offline handlers never log them (#310).
    if (state === 'away') {
      this.conn.logNet(`Presence: ${canonical} away${message ? ` (${message})` : ''}`);
    } else if (state === 'back') {
      this.conn.logNet(`Presence: ${canonical} back`);
    }
    // null→online is a first sight (a new watch, the MONITOR seed), not a return.
    const cameOnline = state === 'online' && prevState === 'offline';
    // A watched DM peer back online (#1269): the metadata held is their last
    // session's. Ask, and let the reply's end drop what they no longer set.
    if (cameOnline && !this.conn.inSharedChannel(canonical))
      this.conn.metadata.syncPeerMetadata(canonical);
    this.publishPeerPresence(canonical, next, cameOnline);
  }

  markAllPeersOffline(): void {
    // On a deletion dispose the network row and its peer_presence_state rows can
    // be gone before the socket close fires; a write would violate the foreign key.
    if (this.conn.disposed) return;
    for (const nick of this.trackedPeers.keys()) {
      this.markPeerEvent(nick, 'offline');
    }
    this.forgetPeerAccounts();
  }

  // No account outlives the socket that reported it (#646). Published directly,
  // not through syncPeerAccount, so it holds whatever the state and member maps
  // say.
  forgetPeerAccounts(): void {
    this.conn.heardAccounts.clear();
    for (const nick of this.toldPeerAccounts.keys()) {
      this.conn.publishEphemeral({
        type: 'peer-account',
        target: this.conn.serverTarget(),
        nick,
        account: null,
      });
    }
    this.toldPeerAccounts.clear();
  }

  // A tracked DM peer's account is sent as its own state (#646): member lists
  // arrive per channel on demand (#1292), so a client may have none to look in.

  // null covers logged out and unknown alike. A shared channel is the better
  // source (extended-join, account-notify and WHOX keep it current).
  private peerAccountOf(lower: string): string | null {
    if (this.conn.state !== 'connected') return null;
    const shared = this.channelAccountOf(lower);
    if (shared !== undefined) return shared;
    return this.conn.heardAccounts.get(lower) ?? null;
  }

  // null is logged out; undefined means no shared channel knows.
  private channelAccountOf(lower: string): string | null | undefined {
    for (const ch of this.conn.channels.values()) {
      const account = ch.members.get(lower)?.account;
      if (account !== undefined) return account;
    }
    return undefined;
  }

  // Called on every part, quit and account change; cheap for untracked nicks.
  syncPeerAccount(nick: string): void {
    const lower = nick.toLowerCase();
    // A shared channel's word replaces what was heard before it for good: once
    // they leave that channel, an older line must not speak for an account they
    // may since have logged out of.
    if (this.conn.heardAccounts.has(lower) && this.channelAccountOf(lower) !== undefined) {
      this.conn.heardAccounts.delete(lower);
    }
    const account = this.trackedPeers.has(lower) ? this.peerAccountOf(lower) : null;
    if ((this.toldPeerAccounts.get(lower) ?? null) === account) return;
    if (account === null) this.toldPeerAccounts.delete(lower);
    else this.toldPeerAccounts.set(lower, account);
    this.conn.publishEphemeral({
      type: 'peer-account',
      target: this.conn.serverTarget(),
      nick,
      account,
    });
  }

  // Run after leaving a channel or untracking a nick.
  syncAllPeerAccounts(): void {
    const nicks = new Set([...this.trackedPeers.keys(), ...this.toldPeerAccounts.keys()]);
    for (const nick of nicks) this.syncPeerAccount(nick);
  }

  peerAccountsView(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const lower of this.trackedPeers.keys()) {
      const account = this.peerAccountOf(lower);
      if (account !== null) out[lower] = account;
    }
    return out;
  }

  monitoredNicks(): string[] {
    return Array.from(this.trackedPeers.keys());
  }

  // Regain nick first, then tracked peers; bouncer clients' nicks come after.
  private ownMonitorNicks(): string[] {
    const nicks = this.monitoredNicks();
    return this.conn.regainNick ? [this.conn.regainNick, ...nicks] : nicks;
  }

  isOwnMonitorNick(nick: unknown): boolean {
    if (typeof nick !== 'string') return false;
    const lower = nick.toLowerCase();
    return this.trackedPeers.has(lower) || this.conn.regainNick?.toLowerCase() === lower;
  }

  // Returns null and sends nothing until ISUPPORT confirms MONITOR, or while the
  // socket is down; the seed catches up.
  syncMonitor(): MonitorSync | null {
    if (!this.conn.useMonitor || this.conn.state !== 'connected' || this.conn.disposed) return null;
    return this.conn.monitor.sync(this.ownMonitorNicks(), this.conn.monitorLimit);
  }

  // A raw MONITOR +, - or C goes to the raw sender's own list: sent verbatim, a
  // C would clear every watch while MonitorList still counted them. False for L,
  // S and networks known to lack MONITOR, which go out as sent.
  takeRawMonitor(line: string): boolean {
    if (!this.applyRawMonitor(line)) return false;
    this.syncMonitor();
    return true;
  }

  // takeRawMonitor without the sync.
  private applyRawMonitor(line: string): boolean {
    const m = /^MONITOR\s+([+\-C])(?:\s+:?(\S+))?\s*$/i.exec(line.trim());
    if (!m || (this.conn.isupportComplete && !this.conn.useMonitor)) return false;
    if (m[1].toUpperCase() === 'C') {
      this.rawMonitored.clear();
    } else {
      for (const target of (m[2] ?? '').split(',').filter(Boolean)) {
        const key = target.toLowerCase();
        if (m[1] === '-') this.rawMonitored.delete(key);
        else if (!this.rawMonitored.has(key)) this.rawMonitored.set(key, target);
      }
    }
    this.conn.monitor.addHolder(this.rawMonitorHolder);
    return true;
  }

  // A raw MONITOR + failed for these nicks. The notice says so because the 734
  // itself stays out of the server buffer.
  dropRawMonitors(nicks: string[], limit: number | string): void {
    for (const nick of nicks) this.rawMonitored.delete(nick.toLowerCase());
    this.conn.publish({
      type: 'notice',
      target: this.conn.serverTarget(),
      nick: 'lurker',
      notable: false, // status line, not counted as unread (#470)
      text: `MONITOR limit (${limit}) reached; not watching ${nicks.join(', ')}.`,
    });
  }

  // Run once per connection, after ISUPPORT confirms MONITOR. Nicks past
  // monitorLimit stay tracked in memory but unwatched.
  seedMonitorWatch(): void {
    // A re-attach finds the socket's list as the last app process left it, so
    // clear it. Connect commands don't rerun on a re-attach, so their MONITOR
    // lines are applied from config first, or the clear would drop them.
    if (this.conn.restoring) {
      const commands = this.conn.network.connect_commands;
      if (typeof commands === 'string') {
        for (const line of commands.split(/\r?\n/)) this.applyRawMonitor(line);
      }
      try {
        this.conn.withPriority('low', () => this.conn.client.raw('MONITOR C'));
      } catch (_) {
        /* ignore */
      }
    }
    // MonitorList.sync follows its adds with a MONITOR S (#302): the server is
    // only advised to volunteer state in reply to the +.
    const result = this.syncMonitor();
    if (!result) return;
    const overflow = result.skipped.length;
    if (overflow > 0) {
      this.conn.publish({
        type: 'notice',
        target: this.conn.serverTarget(),
        nick: 'lurker',
        notable: false, // status line, not counted as unread (#470)
        text: `MONITOR limit (${result.limit}) reached; live presence skipped for ${overflow} nick${overflow === 1 ? '' : 's'}.`,
      });
    }
  }

  // In-memory only: hydration uses this and the MONITOR seed sends the batched
  // MONITOR + afterward.
  addPeerReason(lower: string, reason: TrackReason): void {
    // Before the set: whether their record was on the wire is judged as
    // things were.
    this.conn.metadata.noteNickPresent(lower);
    const w = this.trackedPeers.get(lower);
    if (w) {
      w.reasons.add(reason);
    } else {
      this.trackedPeers.set(lower, { reasons: new Set([reason]) });
    }
  }

  // Returns true if `reason` was newly added. Without MONITOR the set still
  // grows so other handlers recognize the nick.
  private addPeerWatch(nick: string | undefined | null, reason: TrackReason): boolean {
    if (!nick) return false;
    const me = this.conn.currentNick;
    if (me && nick.toLowerCase() === me.toLowerCase()) return false;
    const lower = nick.toLowerCase();
    const existing = this.trackedPeers.get(lower);
    if (existing) {
      if (existing.reasons.has(reason)) {
        return false;
      }
      this.addPeerReason(lower, reason);
      return true;
    }
    this.addPeerReason(lower, reason);
    this.syncPeerAccount(nick);
    // A DM peer sharing no channel (#1269): the server sends their metadata when
    // they come online while watched, never when the watch starts on someone
    // already there. Ask.
    if (this.conn.state === 'connected' && !this.conn.inSharedChannel(nick))
      this.conn.metadata.syncPeerMetadata(nick);
    if (!this.conn.useMonitor || this.conn.state !== 'connected') return true;
    const listed = this.conn.monitor.status(nick);
    if (listed === true || listed === false) {
      // A bouncer client already has the nick on the list, and the network
      // won't answer a second add, so use its last answer.
      this.markPeerEvent(nick, listed ? 'online' : 'offline');
      return true;
    }
    if (listed === undefined) {
      const result = this.syncMonitor();
      if (result?.skipped.some((n) => n.toLowerCase() === lower)) {
        this.conn.publish({
          type: 'notice',
          target: this.conn.serverTarget(),
          nick: 'lurker',
          notable: false, // status line, not counted as unread (#470)
          text: `MONITOR limit (${result.limit}) reached; live presence skipped for ${nick}.`,
        });
      }
      // The sync asked for the new nick's state along with its MONITOR +.
      return true;
    }
    // Listed by a bouncer client but not answered yet. Per IRCv3 the server only
    // SHOULD volunteer a nick's state, and an unknown peer renders as online, so
    // ask (#302).
    this.conn.monitor.requestStatus();
    return true;
  }

  // Safe on an untracked nick (clears a stale row). The sync keeps the nick
  // listed while a bouncer client still watches it.
  private teardownPeerWatch(nick: string): void {
    this.syncMonitor();
    try {
      deletePeerPresence(this.conn.network.id, nick);
    } catch (e) {
      console.warn('[presence] untrack failed:', (e as Error)?.message || e);
    }
  }

  // Presence rows must be a subset of tracked peers: an untracked row is never
  // refreshed, yet would be served as live state if its nick were tracked again
  // (on a no-MONITOR network nothing would correct it). Run after hydration,
  // which fills trackedPeers.
  sweepUntrackedPresenceRows(): void {
    for (const row of listPeerPresenceForNetwork(this.conn.network.id)) {
      if (!row) continue;
      if (this.trackedPeers.has(row.nick.toLowerCase())) continue;
      try {
        deletePeerPresence(this.conn.network.id, row.nick);
      } catch (e) {
        console.warn('[presence] orphan sweep failed:', (e as Error)?.message || e);
      }
    }
  }

  // Returns true on a fresh add.
  trackDmPeer(nick: string | undefined | null): boolean {
    // `@#chan` addresses part of a channel, not a nick.
    if (nick && this.conn.statusTarget(nick)) return false;
    return this.addPeerWatch(nick, 'dm');
  }

  // Drops the 'dm' reason. With no reason left the watch and row are cleared,
  // even for an untracked nick, so a stale row is swept.
  untrackDmPeer(nick: string | undefined | null): void {
    if (!nick) return;
    const lower = nick.toLowerCase();
    const existing = this.trackedPeers.get(lower);
    existing?.reasons.delete('dm');
    if (existing && existing.reasons.size > 0) return;
    this.trackedPeers.delete(lower);
    this.conn.heardAccounts.delete(lower);
    this.syncPeerAccount(nick);
    this.teardownPeerWatch(nick);
    // Nothing watches them now; held metadata would only go stale.
    this.conn.metadata.forgetUserMetadata(nick);
  }

  // With MONITOR, adding the watch draws an immediate RPL_MONONLINE or
  // RPL_MONOFFLINE, so no WHOIS probe is needed.
  probePresence(nick: string | undefined | null): void {
    if (!nick || !isDmTargetName(nick)) return;
    // A notice-only buffer (a service like NickServ, #439) must not start
    // tracking, but an empty one must: the user just opened a DM and is about to
    // talk (#716).
    if (
      !hasConversationForTarget(this.conn.network.id, nick) &&
      hasMessageForTarget(this.conn.network.id, nick)
    ) {
      return;
    }
    this.trackDmPeer(nick);
  }

  isTracked(lower: string): boolean {
    return this.trackedPeers.has(lower);
  }

  // A registration hydrates the watch list afresh from the open DMs.
  forgetTrackedPeers(): void {
    this.trackedPeers.clear();
  }

  // The watch list is seeded once ISUPPORT says whether MONITOR is there.
  armMonitorSeed(): void {
    this.pendingMonitorSeed = true;
  }

  takeMonitorSeed(): boolean {
    const pending = this.pendingMonitorSeed;
    this.pendingMonitorSeed = false;
    return pending;
  }

  // The network's MONITOR list died with the socket.
  resetForSocket(): void {
    this.pendingMonitorSeed = false;
    this.rawMonitored.clear();
  }

  // Of the nicks a 734 refused, those a raw MONITOR + had asked for.
  dropRefusedRawMonitors(refused: string[], limit: number | string): void {
    const rawRefused = refused.filter((n) => this.rawMonitored.has(n.toLowerCase()));
    if (rawRefused.length > 0) this.dropRawMonitors(rawRefused, limit);
  }
}
