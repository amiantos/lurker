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
import { MonitorList, type MonitorHolder, type MonitorSync } from '../monitorList.js';
import type { SendPriority } from '../sendPacer.js';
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

  // One presence watch list keyed by lowercased nick. Each entry records WHY
  // we're watching it. The MONITOR watch and the shared peer_presence_state row
  // are reference-counted against those reasons — added when the first reason
  // appears, torn down only when the last one is released. Hydrated on
  // 'registered' and kept live via trackDmPeer + untrackDmPeer.
  private trackedPeers: Map<string, PeerWatch>;

  // What clients were last told of each tracked peer's account (#646), by
  // lowercase nick, so a peer is only spoken of again when it changes.
  private toldPeerAccounts: Map<string, string>;

  private pendingMonitorSeed: boolean;

  // Nicks watched by MONITOR lines sent raw (connect commands, /quote), kept as
  // a list of their own on the network's list, like a bouncer client's, so a
  // raw MONITOR C can't wipe other watches (see takeRawMonitor). Folded nick →
  // the nick as sent. Cleared with the socket, as the network's list is.
  private readonly rawMonitored = new Map<string, string>();

  private readonly rawMonitorHolder: MonitorHolder = {
    monitorTargets: () => this.rawMonitored.values(),
    onMonitorDropped: (nicks, limit) => this.dropRawMonitors(nicks, limit),
  };

  // Bail-out for transition writes: gate by tracked-peer set and self-nick.
  // Returns the eligible canonical nick (preserving the case as sent),
  // or null when the caller should no-op.
  eligiblePeer(nick: string | undefined | null): string | null {
    if (!nick) return null;
    const me = this.conn.currentNick;
    if (me && nick.toLowerCase() === me.toLowerCase()) return null;
    const lower = nick.toLowerCase();
    if (!this.trackedPeers.has(lower)) return null;
    return nick;
  }

  // Emit the current row to clients. Peer presence is network-level state
  // on the client (mirroring self away/back), so target is the server
  // pseudo-buffer — that way the wsHub closed-buffer guard doesn't drop
  // updates for DMs the user dismissed (state still flows to
  // networks.states[networkId].peerPresence). The `nick` field carries the
  // routing key the client uses for its peerPresence map.
  publishPeerPresence(nick: string, row: PeerPresence | null, cameOnline = false): void {
    this.conn.publishEphemeral({
      type: 'peer-presence',
      target: this.conn.serverTarget(),
      nick,
      state: row?.state || null,
      stateAt: row?.stateAt || null,
      awayMessage: row?.awayMessage || null,
      // True only on a real offline→online transition (see markPeerEvent).
      // wsHub reads this to fire the favorited-DM came-online push; the
      // client computes its own transition for the toast and ignores it.
      cameOnline,
    });
  }

  // Single transition entry point. `state` is one of 'online' | 'offline' |
  // 'away' | 'back'. Per-state gating keeps the marker timestamp pinned to
  // the *moment of transition* rather than every later re-assertion:
  //   'online'  — fires only from 'offline' or null. A JOIN/PRIVMSG from a
  //               peer we already know is online (or away) is not a fresh
  //               transition — they didn't just come back online.
  //   'offline' — fires unless already offline.
  //   'away'    — fires unless already away.
  //   'back'    — fires *only* when transitioning out of 'away' (back from
  //               away). A back signal against any other prior state is
  //               meaningless ("back" from what?) and dropped.
  // `awayMessage` is optional and only used when state='away' — the /away
  // reason text. For other states it's ignored, and the DB column is
  // cleared so a stale message from a previous cycle can't bleed through.
  markPeerEvent(nick: string, state: PeerState, awayMessage: string | null = null): void {
    const canonical = this.eligiblePeer(nick);
    if (!canonical) {
      return;
    }
    // Every sighting, not just transitions: the stored state can say online
    // from before a restart, when this socket has accepted nobody yet. Away
    // and back are sightings too (a WHO row or away-notify can come first).
    if (state === 'offline') {
      this.conn.forgetAccepted(canonical);
      // Gone, and the account we heard of with them (#646).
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
      // Already away, and now told why: the 301 a message to them draws, after
      // a WHO that said only that they were. The reason is kept, and the
      // moment they left is not moved.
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
    // away/back arrive via away-notify (+extended-monitor), not the MONITOR
    // numerics, so the 'users online/offline' handlers never log them. Mirror
    // their 'Presence:' line here — already gated to tracked peers (eligiblePeer)
    // and to real transitions (the allowed check above), so a busy channel's
    // /away traffic stays out of the system log. (#310)
    if (state === 'away') {
      this.conn.logNet(`Presence: ${canonical} away${message ? ` (${message})` : ''}`);
    } else if (state === 'back') {
      this.conn.logNet(`Presence: ${canonical} back`);
    }
    // A genuine offline→online transition (not first-sight null→online, which
    // covers a freshly-added watch / the MONITOR seed) is the only one that
    // should drive a "came online" notification. Kept computed so the
    // favorites-based friend-online push can consume it without re-plumbing.
    const cameOnline = state === 'online' && prevState === 'offline';
    // A watched DM peer back online (#1269): the record we hold is their last
    // session's. Ask, and let the reply's end drop what they no longer set.
    if (cameOnline && !this.conn.inSharedChannel(canonical))
      this.conn.metadata.syncPeerMetadata(canonical);
    this.publishPeerPresence(canonical, next, cameOnline);
  }

  // Mark every tracked peer on this network offline — called when our own
  // socket drops (see the 'socket close' handler). trackedPeers is still
  // populated at close time (it's only cleared/re-hydrated on the next
  // 'registered'), so we can walk it directly. markPeerEvent's per-state gate
  // keeps this a no-op for peers already offline, so a flap doesn't churn
  // timestamps.
  markAllPeersOffline(): void {
    // Skip during dispose. dispose() sets disposed=true right before tearing the
    // socket down, and on a *deletion* dispose the network row — and its
    // peer_presence_state rows, via ON DELETE CASCADE — can already be gone by
    // the time the async socket close fires. A writePeerState here would then
    // hit a foreign-key violation and throw inside the close listener. This is
    // the same reason publish()/publishEphemeral() gate on disposed; see
    // ircManager.disposeNetwork/disposeUser (and the note at ircManager.ts:679).
    if (this.conn.disposed) return;
    for (const nick of this.trackedPeers.keys()) {
      this.markPeerEvent(nick, 'offline');
    }
    this.forgetPeerAccounts();
  }

  // Nobody's account outlives the socket that told us of it (#646): on a socket
  // close, and when the engine dials a new socket for one that died while our
  // link to it was down. Said outright, not through syncPeerAccount, so it
  // holds whatever the state and the member maps say at that moment.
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

  // ─── DM peer accounts (#646) ───────────────────────────────────────────────
  // Which services account a tracked DM peer is logged in to, told to clients
  // as its own small state: `peerAccounts` in the snapshot, a `peer-account`
  // frame on a change. Not left to the client's member lists because those
  // arrive per channel, on demand (#1292) — a client that hasn't opened the
  // channel we share with the peer has no list to look in.

  // The account we know `lower` is logged in to, or null: logged out and
  // unknown alike, as nothing is shown for either. A shared channel is the
  // better source (extended-join, account-notify and WHOX keep it current);
  // their last line to us, or a WHOIS, is all there is without one.
  private peerAccountOf(lower: string): string | null {
    if (this.conn.state !== 'connected') return null;
    const shared = this.channelAccountOf(lower);
    if (shared !== undefined) return shared;
    return this.conn.heardAccounts.get(lower) ?? null;
  }

  // What the channels we share with `lower` say: an account, null for logged
  // out, undefined when none of them knows.
  private channelAccountOf(lower: string): string | null | undefined {
    for (const ch of this.conn.channels.values()) {
      const account = ch.members.get(lower)?.account;
      if (account !== undefined) return account;
    }
    return undefined;
  }

  // Tell clients a tracked peer's account if it isn't what they were last told.
  // Cheap for anyone else: called on every part, quit and account change.
  syncPeerAccount(nick: string): void {
    const lower = nick.toLowerCase();
    // What a shared channel says replaces what we heard before it, for good:
    // when they leave that channel, an older line of theirs must not speak for
    // an account the channel may since have seen them log out of.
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

  // After we leave a channel, or a nick stops being tracked: whoever's account
  // we can no longer vouch for.
  syncAllPeerAccounts(): void {
    const nicks = new Set([...this.trackedPeers.keys(), ...this.toldPeerAccounts.keys()]);
    for (const nick of nicks) this.syncPeerAccount(nick);
  }

  // Every tracked peer with a known account, for the snapshot.
  peerAccountsView(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const lower of this.trackedPeers.keys()) {
      const account = this.peerAccountOf(lower);
      if (account !== null) out[lower] = account;
    }
    return out;
  }

  // Deduped union of the nicks we want MONITORed — every tracked reason shares
  // the one per-connection MONITOR budget.
  monitoredNicks(): string[] {
    return Array.from(this.trackedPeers.keys());
  }

  // Lurker's own nicks for the MONITOR list: the regain nick, then the tracked
  // peers. Bouncer clients' nicks are added after these.
  private ownMonitorNicks(): string[] {
    const nicks = this.monitoredNicks();
    return this.conn.regainNick ? [this.conn.regainNick, ...nicks] : nicks;
  }

  // Whether Lurker itself watches `nick`: a tracked peer or the regain nick.
  isOwnMonitorNick(nick: unknown): boolean {
    if (typeof nick !== 'string') return false;
    const lower = nick.toLowerCase();
    return this.trackedPeers.has(lower) || this.conn.regainNick?.toLowerCase() === lower;
  }

  // Bring the network's MONITOR list in line with Lurker's nicks and those of
  // every attached bouncer client (see monitorList.ts). Sends nothing until
  // ISUPPORT confirms MONITOR, or while the socket is down; the seed catches up.
  syncMonitor(): MonitorSync | null {
    if (!this.conn.useMonitor || this.conn.state !== 'connected' || this.conn.disposed) return null;
    return this.conn.monitor.sync(this.ownMonitorNicks(), this.conn.monitorLimit);
  }

  // Apply a raw MONITOR +, - or C (a connect command, or /quote) to the raw
  // sender's own list and sync, the way a bouncer client's MONITOR works. Sent
  // verbatim it would change the network's list behind MonitorList's back: a
  // MONITOR C would clear every watch while the list still counted them. L and S
  // go out as sent, and so does anything on a network known to lack MONITOR,
  // which answers 421. True if the line was handled here.
  takeRawMonitor(line: string): boolean {
    if (!this.applyRawMonitor(line)) return false;
    this.syncMonitor();
    return true;
  }

  // takeRawMonitor's change to the raw sender's list, without the sync. False
  // if the line isn't a MONITOR +, - or C, or has to go out as sent.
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

  // A raw MONITOR + failed for these nicks, for lack of room or because the
  // network refused them. Stop asking for them and say so, because the 734
  // itself stays out of the server buffer.
  dropRawMonitors(nicks: string[], limit: number | string): void {
    for (const nick of nicks) this.rawMonitored.delete(nick.toLowerCase());
    this.conn.publish({
      type: 'notice',
      target: this.conn.serverTarget(),
      nick: 'lurker',
      notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
      text: `MONITOR limit (${limit}) reached; not watching ${nicks.join(', ')}.`,
    });
  }

  // Seed the MONITOR list once per connection, from the 'server options' handler
  // after ISUPPORT confirms MONITOR. MonitorList packs the nicks into lines under
  // the 512-byte limit, so a 100-peer seed doesn't trip "Excess Flood" on Libera.
  // Nicks past monitorLimit stay tracked in memory but aren't watched; a notice
  // tells the user live presence is degraded for them.
  seedMonitorWatch(): void {
    // A re-attach finds the socket's list as the last app process left it,
    // nicks its bouncer clients watched included. Start from an empty one. The
    // connect commands don't run again on a re-attach (they ran when the socket
    // registered), so apply their MONITOR lines from the network's config
    // first, or the clear would drop those watches for good.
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
    // MonitorList.sync asks for the state of what it adds with a MONITOR S
    // (#302): the server is only advised to volunteer it in reply to the +, and
    // markPeerEvent's idempotency gate eats duplicate replies.
    const result = this.syncMonitor();
    if (!result) return;
    const overflow = result.skipped.length;
    if (overflow > 0) {
      this.conn.publish({
        type: 'notice',
        target: this.conn.serverTarget(),
        nick: 'lurker',
        notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
        text: `MONITOR limit (${result.limit}) reached; live presence skipped for ${overflow} nick${overflow === 1 ? '' : 's'}.`,
      });
    }
  }

  // trackDmPeer/untrackDmPeer are thin wrappers over the reference-counted
  // helpers below: the wire watch and the DB row are added on the first reason
  // and removed on the last.

  // In-memory only: record that `lower` is watched for `reason`, merging with
  // any existing entry. Does NOT touch the wire — hydration uses this and the
  // MONITOR seed sends the batched `MONITOR +` afterward.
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

  // Add a live watch reason for `nick`. Issues `MONITOR +` (subject to the
  // shared cap) the first time the nick becomes tracked for any reason; if it's
  // already watched only the reason is recorded, so we never re-send a
  // redundant line. Self/blank nicks are ignored. Returns true if `reason` was
  // newly added. With `useMonitor` false we still grow the set so other
  // handlers recognize the nick — they just get no live presence.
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
      // Already on the wire for another reason — just record the new one.
      this.addPeerReason(lower, reason);
      return true;
    }
    this.addPeerReason(lower, reason);
    this.syncPeerAccount(nick);
    // A DM peer we share no channel with (#1269): the server tells us their
    // record when they come online while watched, never when we start
    // watching someone already there. Ask.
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
        // Over-limit add: keep the in-memory tracking but skip MONITOR. Surface
        // once so the user knows live presence is degraded for this nick.
        this.conn.publish({
          type: 'notice',
          target: this.conn.serverTarget(),
          nick: 'lurker',
          notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
          text: `MONITOR limit (${result.limit}) reached; live presence skipped for ${nick}.`,
        });
      }
      // The sync asked for the new nick's state along with its MONITOR +.
      return true;
    }
    // Listed by a bouncer client but not answered yet. Per IRCv3 the server only
    // SHOULD volunteer a nick's state, and a peer left at 'unknown' renders like
    // online until a reconnect re-seeds, so ask (#302). markPeerEvent's
    // idempotency gate eats duplicate replies.
    this.conn.monitor.requestStatus();
    return true;
  }

  // Tear down the shared MONITOR watch + peer_presence_state row for a nick we
  // no longer watch for any reason. Safe on an untracked nick (clears a stale
  // row). The sync keeps the nick listed while a bouncer client still watches it.
  private teardownPeerWatch(nick: string): void {
    this.syncMonitor();
    try {
      deletePeerPresence(this.conn.network.id, nick);
    } catch (e) {
      console.warn('[presence] untrack failed:', (e as Error)?.message || e);
    }
  }

  // Restore the invariant that presence rows ⊆ tracked peers. Run right after
  // hydration: any row whose nick isn't tracked can never be refreshed (nothing
  // watches it) but WOULD be served as live state the moment the nick re-enters
  // trackedPeers — on a no-MONITOR network probePresence has no wire follow-up,
  // so a frozen 'online' from weeks ago would render as current. The friends
  // system used to keep such nicks tracked (its hydrate pass re-adopted them,
  // so every disconnect swept them offline); with that gone, rows it left
  // behind are permanent orphans unless swept here.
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

  // An incoming DM (or DM activate) makes this nick a tracked DM peer; presence
  // then rides MONITOR. Returns true on a fresh add.
  trackDmPeer(nick: string | undefined | null): boolean {
    // `@#chan` is some of a channel, not someone to watch for.
    if (nick && this.conn.statusTarget(nick)) return false;
    return this.addPeerWatch(nick, 'dm');
  }

  // User closed the DM buffer: drop the 'dm' reason. If another reason still
  // holds the nick the shared watch + presence row stay; otherwise both are
  // cleared — even when it wasn't actively tracked, so a stale row from
  // history is swept.
  untrackDmPeer(nick: string | undefined | null): void {
    if (!nick) return;
    const lower = nick.toLowerCase();
    const existing = this.trackedPeers.get(lower);
    existing?.reasons.delete('dm');
    if (existing && existing.reasons.size > 0) return; // still held → keep
    this.trackedPeers.delete(lower);
    this.conn.heardAccounts.delete(lower);
    this.syncPeerAccount(nick);
    this.teardownPeerWatch(nick);
    // Nothing watches them now; what we hold of their metadata only goes stale.
    this.conn.metadata.forgetUserMetadata(nick);
  }

  // DM activate triggers this via the `probe-presence` ws message. With
  // MONITOR, adding to the watch elicits an immediate RPL_MONONLINE or
  // RPL_MONOFFLINE from the server — no separate WHOIS probe needed.
  probePresence(nick: string | undefined | null): void {
    if (!nick || !isDmTargetName(nick)) return;
    // Opening a notice-only buffer (a service like NickServ, #439) must not
    // start MONITOR tracking. But an EMPTY buffer is different from a
    // notice-only one: zero rows means the user just deliberately opened a
    // DM (nicklist → "open query") and is about to talk — showing the peer
    // as offline until the first message lands reads as a bug (QA on #716
    // hit exactly this). Probe for real conversations AND for brand-new
    // empty DMs; only the notice-only service shape stays blocked.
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

  // Whether a seed was waiting; it no longer is.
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
