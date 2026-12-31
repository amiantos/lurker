// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Client as IrcClient } from 'irc-framework';
import { timeSyncWork } from '../syncWork.js';
import {
  METADATA_CAP,
  METADATA_SUB_KEYS,
  channelMetadataView,
  isChannelMetadataTarget,
  metadataSubKeysFor,
  ownMetadataToSave,
  parseMetadataLimits,
  parseMetadataLine,
  parseOwnMetadataWrite,
  userMetadataView,
  vetMetadataValue,
  type MetadataChange,
  type MetadataLimits,
  type MetadataRecord,
  METADATA_ABSENT_SNAPSHOT_DAYS,
} from './ircMetadata.js';
import { ownMetadataRefusal } from '../../../shared/metadataKeys.js';
import { avatarClientUrl } from '../media/avatarProxy.js';
import {
  clearNetworkMetadata,
  listNetworkMetadata,
  saveNetworkMetadata,
} from '../../db/networkMetadata.js';
import type { Network } from '../../db/networks.js';
import {
  listUserMetadataCache,
  writeUserMetadataCache,
  pruneUserMetadataCache,
  nickHasChatLines,
  type CachedUserMetadata,
} from '../../db/userMetadataCache.js';
import { MonitorList } from './monitorList.js';
import { ReplyRouter, type Asker, type QueryEnd, type ReplyOwner } from './replyRouter.js';
import type { IrcEvent, EnrichedEvent } from './events.js';
import type { ChannelState } from './channelState.js';
import {
  MAX_EXTRA_METADATA_KEYS,
  peerJoinSyncDelaySec,
  metadataFlushDelayMs,
  type PendingMetadataSync,
  type PeerSync,
  type MetadataSweep,
  subLines,
} from './metadataSync.js';

/** What metadata needs of the connection it belongs to. */
export interface MetadataHost {
  readonly network: Network;
  readonly client: IrcClient;
  readonly state: string;
  readonly disposed: boolean;
  readonly currentNick: string;
  readonly channels: Map<string, ChannelState>;
  readonly monitor: MonitorList;
  readonly replies: ReplyRouter;
  readonly replyOwner: ReplyOwner | null;
  readonly sawRegistered: boolean;
  publish(event: IrcEvent): EnrichedEvent | void;
  publishEphemeral(event: IrcEvent): void;
  serverTarget(): string;
  inSharedChannel(nick: string): boolean;
  channelState(name: string): ChannelState | undefined;
  replyForUser(): boolean;
  isSelfNick(nick: string | undefined): boolean;
  isTrackedPeer(lower: string): boolean;
}

/** One connection's IRCv3 metadata: the records it holds for nicks and
 *  channels, its own record on the server, and the syncs that keep both
 *  current. */
export class MetadataController {
  constructor(private readonly conn: MetadataHost) {
    this.userMetadata = new Map();
    this.metadataAbsent = new Map();
    this.metadataNicks = new Map();
    this.metadataUnconfirmed = new Set();
    this.metadataSweeps = new Set();
    this.metadataDirty = new Set();
    this.metadataFlushTimer = null;
    this.peerSyncs = new Map();
    this.metadataSyncTimers = new Map();
    this.metadataExtraKeys = new Map();
    this.ownServerMetadata = new Map();
    this.ownMetadataSettled = false;
    this.ownMetadataRetries = new Map();
    this.ownMetadataEpoch = 0;
    this.ownMetadataReconcileWanted = false;
    this.ownMetadataPending = new Map();
  }

  // IRCv3 metadata (#607): every nick's record, by lowercase nick. Network-wide,
  // not per channel: a monitored DM peer has metadata and no channel.
  private userMetadata: Map<string, MetadataRecord>;

  // Departed nicks (#1246): when each left and the spelling last seen. Their
  // records are kept so the lines they wrote keep their avatar.
  private metadataAbsent: Map<string, { nick: string; since: string }>;

  // Each nick's spelling as the server last wrote it.
  private metadataNicks: Map<string, string>;

  // Records the network has not confirmed since they were loaded from the
  // cache or dated absent. A sync reply's end confirms them.
  private metadataUnconfirmed: Set<string>;

  // `*ALL` and channel syncs on the wire.
  private metadataSweeps: Set<MetadataSweep>;

  // Lowercase nicks whose cache row is behind the map.
  private metadataDirty: Set<string>;

  private metadataFlushTimer: ReturnType<typeof setTimeout> | null;

  // Pending `METADATA <target> SYNC`s, by lowercase target: after a 774 or a
  // peer join (#1246).
  private metadataSyncTimers: Map<string, PendingMetadataSync>;

  // Peer-join syncs in flight, by lowercase nick, with the keys set since the
  // ask. A whole reply makes the record exactly those keys. A rename moves the
  // entry.
  private peerSyncs: Map<string, PeerSync>;

  // Keys bouncer clients subscribed to beyond Lurker's own, each with its
  // holders. The socket has one subscription list, so the union is sent.
  private metadataExtraKeys: Map<string, Set<object>>;

  // Own metadata as the server last reported it (#1189), unvetted.
  private ownServerMetadata: Map<string, string>;

  // Whether this socket's connect reconcile is over. Until then a line about
  // self is the server's old record, not a change made elsewhere to save.
  private ownMetadataSettled: boolean;

  // Keys with a RATE_LIMITED retry scheduled (timer) or fired (null). A key is
  // not retried again until a line for it lands.
  private ownMetadataRetries: Map<string, ReturnType<typeof setTimeout> | null>;

  // Bumped when the socket goes, so a reconcile deferred past it does nothing.
  private ownMetadataEpoch: number;

  // Whether the reconcile runs when the pending LIST ends: always after a fresh
  // registration, after a re-attach only if the profile was saved meanwhile.
  private ownMetadataReconcileWanted: boolean;

  // A user's or bouncer client's SETs on self, not yet answered, by key: newer
  // than the saved row, so a re-set never undoes one.
  private ownMetadataPending: Map<string, string | null>;

  // The cap's advertised limits, or null when the cap is off.
  metadataLimits(): MetadataLimits | null {
    const cap = this.conn.client.network?.cap as
      | { enabled?: string[]; available?: Map<string, string> }
      | undefined;
    if (!(cap?.enabled ?? []).includes(METADATA_CAP)) return null;
    return parseMetadataLimits(cap?.available?.get(METADATA_CAP));
  }

  // Sent on registration, on every restore's replayed 001, and when the cap
  // lands on a held socket (#888). Repeating it is the sync: ergo answers a SUB
  // with a 774 asking for a SYNC, which the 774 handler sends.
  subscribeMetadata(): void {
    const limits = this.metadataLimits();
    if (!limits) return;
    const keys = this.metadataKeysToSub(limits, [...this.metadataExtraKeys.keys()]);
    for (const line of subLines(keys)) this.conn.replies.send('lurker', line);
  }

  // After an engine re-attach this process holds nothing, and a repeated SUB on
  // an already-subscribed socket is answered with nothing to sync.
  syncMetadataAfterRestore(): void {
    if (!this.metadataLimits()) return;
    this.conn.replies.send('lurker', 'METADATA * SYNC');
    // Each is a sweep (#1246): the replies confirm cached records and drop the
    // keys the members unset meanwhile.
    for (const ch of this.conn.channels.values()) this.scheduleMetadataSync(ch.name, 0);
  }

  // Lurker's keys first, then the bouncer clients', within max-subs.
  private metadataKeysToSub(limits: MetadataLimits, extra: string[]): string[] {
    const own = metadataSubKeysFor(limits);
    const room = limits.maxSubs === null ? Infinity : Math.max(0, limits.maxSubs) - own.length;
    const more = extra.filter((key) => !own.includes(key)).slice(0, Math.max(0, room));
    return [...own, ...more];
  }

  // A bouncer client's SUB. Returns which keys the socket can carry, so the
  // client isn't sent a 770 for a key nobody will send.
  addMetadataKeys(keys: string[], holder: object): { accepted: string[]; refused: string[] } {
    const limits = this.metadataLimits();
    const own = new Set(limits ? metadataSubKeysFor(limits) : METADATA_SUB_KEYS);
    const accepted: string[] = [];
    const refused: string[] = [];
    const fresh: string[] = [];
    for (const key of keys) {
      if (own.has(key)) {
        accepted.push(key);
        continue;
      }
      const holders = this.metadataExtraKeys.get(key);
      if (holders) {
        holders.add(holder);
        accepted.push(key);
        continue;
      }
      const room =
        limits?.maxSubs === null || limits?.maxSubs === undefined
          ? Infinity
          : Math.max(0, limits.maxSubs) - own.size;
      if (
        this.metadataExtraKeys.size >= MAX_EXTRA_METADATA_KEYS ||
        this.metadataExtraKeys.size >= room
      ) {
        refused.push(key);
        continue;
      }
      this.metadataExtraKeys.set(key, new Set([holder]));
      accepted.push(key);
      fresh.push(key);
    }
    if (fresh.length > 0 && limits && this.conn.sawRegistered) {
      for (const line of subLines(fresh)) this.conn.replies.send('lurker', line);
    }
    return { accepted, refused };
  }

  removeMetadataKeys(keys: string[], holder: object): void {
    const gone: string[] = [];
    for (const key of keys) {
      const holders = this.metadataExtraKeys.get(key);
      if (!holders) continue;
      holders.delete(holder);
      if (holders.size > 0) continue;
      this.metadataExtraKeys.delete(key);
      gone.push(key);
    }
    if (gone.length > 0 && this.metadataLimits() && this.conn.sawRegistered) {
      this.conn.replies.send('lurker', `METADATA * UNSUB ${gone.join(' ')}`);
    }
  }

  releaseMetadataHolder(holder: object): void {
    const held = [...this.metadataExtraKeys]
      .filter(([, holders]) => holders.has(holder))
      .map(([key]) => key);
    if (held.length > 0) this.removeMetadataKeys(held, holder);
  }

  /**
   * A present nick's metadata as the network set it, for the bouncer's replay.
   * Null for a departed nick (#1246): its last known record is not the network's.
   */
  userMetadataRecord(nick: string): MetadataRecord | null {
    const record = this.userMetadata.get(nick.toLowerCase());
    return record && this.holdsUserMetadata(nick) ? record : null;
  }

  // Present, or on the MONITOR list for a bouncer client: ergo sends their
  // changes too.
  private holdsUserMetadata(nick: string): boolean {
    return this.keepsUserMetadata(nick) || this.conn.monitor.status(nick) !== undefined;
  }

  // soju offers the cap with max-keys=0 and refuses a SET on `*`.
  canSetOwnMetadata(): boolean {
    const limits = this.metadataLimits();
    return !!limits && limits.maxKeys !== 0;
  }

  /** Own metadata as the server has it, or null when it can't carry any. */
  ownMetadataOnServer(): Record<string, string> | null {
    if (this.ownMetadataRefusal()) return null;
    return Object.fromEntries(this.ownServerMetadata);
  }

  /** Why own metadata can't be set here, or null when it can. */
  ownMetadataRefusal(): string | null {
    return ownMetadataRefusal(this.conn.state === 'connected', this.metadataLimits());
  }

  // A user's or bouncer client's SET or CLEAR on self. A SET is saved from the
  // server's answer (noteOwnMetadataLine), so a refused value isn't re-sent at
  // every connect. Returns the CLEAR's save, to run from the pacer's onSent:
  // only that knows the line reached the socket (#1259). The save clears the
  // rows as read here, so a value saved while the CLEAR is queued survives.
  noteRawMetadata(line: string, asker: Asker): (() => void) | undefined {
    if (asker === 'lurker' || this.ownMetadataRefusal()) return undefined;
    const write = parseOwnMetadataWrite(line, (target) => this.conn.isSelfNick(target));
    if (!write) return undefined;
    if (write !== 'clear') {
      this.ownMetadataPending.set(write.key, write.value);
      return undefined;
    }
    let asOf: Map<string, string | null> | undefined;
    try {
      asOf = listNetworkMetadata(this.conn.network.id);
    } catch (e) {
      console.warn('[metadata] read failed:', (e as Error)?.message || e);
    }
    return () => {
      try {
        clearNetworkMetadata(this.conn.network.user_id, this.conn.network.id, asOf);
      } catch (e) {
        console.warn('[metadata] save failed:', (e as Error)?.message || e);
      }
    };
  }

  // Asks the server for the own record, then sets what it lacks. A LIST, not
  // the SUB's sync: it ends, and it names every key, not only subscribed ones.
  // With `resend` false (engine re-attach) nothing is set unless the profile
  // was saved meanwhile.
  startOwnMetadataReconcile(resend = true): void {
    this.ownMetadataSettled = false;
    this.ownMetadataReconcileWanted = resend;
    let saved = 0;
    try {
      if (this.canSetOwnMetadata()) saved = listNetworkMetadata(this.conn.network.id).size;
    } catch (e) {
      console.warn('[metadata] read failed:', (e as Error)?.message || e);
    }
    if (saved === 0) {
      this.ownMetadataSettled = true;
      return;
    }
    const epoch = this.ownMetadataEpoch;
    // Low lane, behind the connect commands, so a NickServ identify goes first.
    // setImmediate: runs after the line that ended the reply is read.
    this.conn.replies.send('lurker', 'METADATA * LIST', undefined, {
      onEnd: () =>
        setImmediate(() => {
          if (epoch !== this.ownMetadataEpoch || this.conn.disposed) return;
          this.ownMetadataSettled = true;
          if (this.ownMetadataReconcileWanted) this.reconcileOwnMetadata();
        }),
    });
  }

  /**
   * Sets on the server what differs from the saved profile. Only what differs:
   * ergo throttles a user's own SETs (10 per 2 min by default) and counts one
   * that changes nothing. Deferred until the connect reconcile's LIST ends.
   */
  reconcileOwnMetadata(asker: 'user' | 'lurker' = 'lurker'): void {
    if (!this.ownMetadataSettled) {
      this.ownMetadataReconcileWanted = true;
      return;
    }
    if (this.conn.state !== 'connected' || !this.canSetOwnMetadata()) return;
    let saved: Map<string, string | null>;
    try {
      saved = listNetworkMetadata(this.conn.network.id);
    } catch (e) {
      console.warn('[metadata] read failed:', (e as Error)?.message || e);
      return;
    }
    for (const [key, value] of saved) {
      if (this.ownMetadataPending.has(key)) continue;
      if ((this.ownServerMetadata.get(key) ?? null) === value) continue;
      this.sendOwnMetadata(key, value, asker);
    }
  }

  // The value is decided as the line goes out, not when queued: a user's SET of
  // the key typed meanwhile (normal lane) can pass this one (low lane) and must
  // not be undone. The profile editor's re-sets are the user's, so a FAIL
  // reaches them.
  private sendOwnMetadata(key: string, value: string | null, asker: 'user' | 'lurker'): void {
    const lineFor = (v: string | null) =>
      v === null ? `METADATA * SET ${key}` : `METADATA * SET ${key} :${v}`;
    const build = () => {
      if (this.ownMetadataPending.has(key)) return lineFor(this.ownMetadataPending.get(key)!);
      try {
        const now = listNetworkMetadata(this.conn.network.id).get(key);
        return lineFor(now === undefined ? value : now);
      } catch {
        return lineFor(value);
      }
    };
    this.conn.replies.send(asker, lineFor(value), build);
  }

  // FAIL METADATA RATE_LIMITED <target> <key> <retry-after> on Lurker's or the user's SET: retried
  // once after the wait, from the saved row as it is then. No wait given: 121s,
  // past ergo's default window (10 per 2 min).
  private retryOwnMetadata(key: string | undefined, retryAfterSec: number): void {
    if (!key || this.ownMetadataRetries.has(key)) return;
    const wait = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec : 121;
    const timer = setTimeout(
      () => {
        this.ownMetadataRetries.set(key, null);
        if (this.conn.disposed || this.conn.state !== 'connected' || !this.canSetOwnMetadata())
          return;
        let value: string | null | undefined;
        try {
          value = listNetworkMetadata(this.conn.network.id).get(key);
        } catch {
          return;
        }
        if (this.ownMetadataPending.has(key)) return;
        if (value === undefined || (this.ownServerMetadata.get(key) ?? null) === value) return;
        this.sendOwnMetadata(key, value, 'lurker');
      },
      Math.min(wait, 3600) * 1000,
    );
    timer.unref?.();
    this.ownMetadataRetries.set(key, timer);
  }

  // A line about self. Saved when it answers a user's or bouncer client's SET,
  // or, once the connect reconcile is over, when it is another session's SET (a
  // lone unasked 761/766). A batch is a read; without the batch cap a read comes
  // bare too, so nobody else's change is saved.
  private noteOwnMetadataLine(command: string, change: MetadataChange, batched: boolean): void {
    if (change.value === null || change.value === '') this.ownServerMetadata.delete(change.key);
    else this.ownServerMetadata.set(change.key, change.value);
    if (this.ownMetadataRetries.get(change.key) === null)
      this.ownMetadataRetries.delete(change.key);
    if (!batched && this.conn.replyOwner !== 'unasked') this.ownMetadataPending.delete(change.key);
    if (batched || (command !== '761' && command !== '766' && command !== 'METADATA')) return;
    const owner = this.conn.replyOwner;
    const answer = owner === 'user' || (owner !== null && typeof owner === 'object');
    const elsewhere =
      owner === 'unasked' &&
      this.ownMetadataSettled &&
      (this.conn.client.network?.cap?.enabled ?? []).includes('batch');
    if (!answer && !elsewhere) return;
    const value = ownMetadataToSave(change.key, change.value);
    if (value === undefined) return;
    try {
      saveNetworkMetadata(this.conn.network.user_id, this.conn.network.id, change.key, value);
    } catch (e) {
      console.warn('[metadata] save failed:', (e as Error)?.message || e);
    }
  }

  onMetadataLine(command: string, params: string[], batched = false): void {
    if (command === '774') {
      // RPL_METADATASYNCLATER <asker> <target> [<retry-after>]. ergo's target
      // is `*ALL` after a SUB.
      const target = params[1];
      const retry = Number(params[2]);
      if (target) {
        // A postponed peer-join sync stays one (its entry survived the end).
        const peerJoin = this.peerSyncs.has(target.toLowerCase());
        this.scheduleMetadataSync(target, Number.isFinite(retry) ? retry : 0, peerJoin);
      }
      return;
    }
    const change = parseMetadataLine(command, params);
    if (!change) return;
    if (
      !isChannelMetadataTarget(change.target) &&
      (change.target === '*' || this.conn.isSelfNick(change.target))
    ) {
      this.noteOwnMetadataLine(command, change, batched);
    }
    this.applyMetadata(change);
    // Only the user's own GET/LIST/SET/DEL is echoed; the rest lands in state.
    if (this.conn.replyOwner === 'user' && (command === '761' || command === '766')) {
      const target = change.target === '*' ? this.conn.currentNick || '*' : change.target;
      this.conn.publish({
        type: 'notice',
        target: this.conn.serverTarget(),
        nick: 'lurker',
        notable: false, // #470: status line, not counted as unread
        text:
          change.value === null
            ? `${target} ${change.key}: not set`
            : `${target} ${change.key}: ${change.value}`,
      });
    }
  }

  // FAIL METADATA <CODE> [<target> [<key>]] :<text>. Only the user's own command
  // is told. A RATE_LIMITED SET is retried from the saved row.
  onMetadataFail(params: string[]): void {
    const key = params[3]?.toLowerCase();
    const owner = this.conn.replyOwner;
    if (owner === 'user' && key) this.ownMetadataPending.delete(key);
    if (
      (owner === 'lurker' || owner === 'user') &&
      (params[1] ?? '').toUpperCase() === 'RATE_LIMITED'
    ) {
      this.retryOwnMetadata(key, Number(params[4]));
    }
    if (!this.conn.replyForUser()) return;
    const code = params[1] ?? '';
    const text = params[params.length - 1] ?? '';
    this.conn.publish({
      type: 'error',
      target: this.conn.serverTarget(),
      text: code ? `Metadata: ${text} (${code})` : `Metadata: ${text}`,
      raw: { command: 'FAIL', params },
    });
  }

  // One per target at a time; a peer join landing on a pending sync makes it a
  // peer-join sync.
  scheduleMetadataSync(target: string, retryAfterSec: number, peerJoin = false): void {
    const key = target.toLowerCase();
    const pending = this.metadataSyncTimers.get(key);
    if (pending) {
      if (peerJoin) pending.peerJoin = true;
      return;
    }
    const delay = Math.min(Math.max(0, retryAfterSec), 300) * 1000;
    const timer = setTimeout(() => {
      const entry = this.metadataSyncTimers.get(key);
      this.metadataSyncTimers.delete(key);
      if (this.conn.disposed || this.conn.state !== 'connected' || !this.metadataLimits()) return;
      const sync = entry?.peerJoin ? this.peerSyncs.get(key) : undefined;
      // The peer left again before the ask.
      if (entry?.peerJoin && !this.keepsUserMetadata(target)) {
        if (sync) this.dropPeerSync(sync);
        return;
      }
      // Built as the line goes out: queued behind pacing, it names the nick a
      // rename gave them meanwhile.
      if (sync) {
        this.conn.replies.send(
          'lurker',
          `METADATA ${target} SYNC`,
          () => `METADATA ${sync.nick} SYNC`,
          {
            onEnd: (how) => this.endPeerSync(sync, how),
          },
        );
        return;
      }
      // The scope is taken as the line goes out (#1246): the server answers for
      // who is there when it reads it.
      const sweep: MetadataSweep = { scope: new Set(), seen: new Map() };
      this.metadataSweeps.add(sweep);
      this.conn.replies.send(
        'lurker',
        `METADATA ${target} SYNC`,
        () => {
          sweep.scope = this.sweepScope(target);
          return `METADATA ${target} SYNC`;
        },
        { onEnd: (how) => this.endMetadataSweep(sweep, how) },
      );
    }, delay);
    timer.unref?.();
    this.metadataSyncTimers.set(key, { timer, peerJoin });
  }

  // A peer who joined a shared channel and shared none before (#1246). What is
  // held of them is their last session's, replaced when the reply ends.
  syncPeerMetadata(nick: string): void {
    if (!this.metadataLimits()) return;
    this.peerSyncs.set(nick.toLowerCase(), { nick, seen: new Set() });
    this.scheduleMetadataSync(nick, peerJoinSyncDelaySec(), true);
  }

  private dropPeerSync(sync: PeerSync): void {
    const key = sync.nick.toLowerCase();
    if (this.peerSyncs.get(key) === sync) this.peerSyncs.delete(key);
  }

  // Replied: the record is what the reply set, plus anything set since the ask.
  // Postponed: the 774 handler asks again. A FAIL or timeout says nothing about
  // the record.
  private endPeerSync(sync: PeerSync, how: QueryEnd): void {
    if (how === 'postponed') return;
    const nick = sync.nick;
    // Superseded: they left and rejoined meanwhile, and the newer sync owns the record.
    if (this.peerSyncs.get(nick.toLowerCase()) !== sync) return;
    this.dropPeerSync(sync);
    if (!this.keepsUserMetadata(nick)) {
      this.forgetUserMetadata(nick);
      return;
    }
    if (how !== 'replied') return;
    const lower = nick.toLowerCase();
    this.metadataUnconfirmed.delete(lower);
    const record = this.userMetadata.get(lower);
    if (!record) return;
    const stale = Object.keys(record).filter((key) => !sync.seen.has(key));
    if (stale.length === 0) return;
    for (const key of stale) {
      delete record[key];
      // Bouncer clients heard the sync's lines as Lurker's; so is this.
      this.conn.client.emit('lurker metadata', { target: nick, key, value: null, owner: 'lurker' });
    }
    if (Object.keys(record).length === 0) this.userMetadata.delete(lower);
    this.noteMetadataDirty(lower);
    this.publishUserMetadata(nick, Object.keys(record).length ? record : null);
  }

  // A waiting sync is re-asked under the new nick; one on the wire answers under it (#1246).
  rekeyPeerSync(oldNick: string, newNick: string): void {
    const oldKey = oldNick.toLowerCase();
    const sync = this.peerSyncs.get(oldKey);
    if (sync) {
      this.peerSyncs.delete(oldKey);
      sync.nick = newNick;
      this.peerSyncs.set(newNick.toLowerCase(), sync);
    }
    const pending = this.metadataSyncTimers.get(oldKey);
    if (pending?.peerJoin) {
      clearTimeout(pending.timer);
      this.metadataSyncTimers.delete(oldKey);
      this.scheduleMetadataSync(newNick, peerJoinSyncDelaySec(), true);
    }
  }

  // Excludes self: the own record has its own reconcile (reconcileOwnMetadata).
  private sweepScope(target: string): Set<string> {
    const scope = new Set<string>();
    const channels =
      target === '*ALL'
        ? [...this.conn.channels.values()]
        : [this.conn.channelState(target)].filter(Boolean);
    for (const ch of channels) {
      for (const lower of ch!.members.keys()) if (!this.conn.isSelfNick(lower)) scope.add(lower);
    }
    return scope;
  }

  // On a whole reply, a key or nick in scope that the reply did not name is gone.
  // A nick that left, or whose own peer sync is out, is skipped.
  private endMetadataSweep(sweep: MetadataSweep, how: QueryEnd): void {
    this.metadataSweeps.delete(sweep);
    if (how !== 'replied') return;
    for (const lower of sweep.scope) {
      if (this.peerSyncs.has(lower) || !this.keepsUserMetadata(lower)) continue;
      this.metadataUnconfirmed.delete(lower);
      const record = this.userMetadata.get(lower);
      if (!record) continue;
      const seen = sweep.seen.get(lower);
      const stale = Object.keys(record).filter((key) => !seen?.has(key));
      if (stale.length === 0) continue;
      const nick = this.nickSpelling(lower);
      for (const key of stale) {
        delete record[key];
        this.conn.client.emit('lurker metadata', {
          target: nick,
          key,
          value: null,
          owner: 'lurker',
        });
      }
      if (Object.keys(record).length === 0) this.userMetadata.delete(lower);
      this.noteMetadataDirty(lower);
      this.publishUserMetadata(nick, Object.keys(record).length ? record : null);
    }
  }

  // A value that fails vetting is an unset; so is a key not subscribed to.
  private applyMetadata(change: MetadataChange): void {
    const value = vetMetadataValue(change.key, change.value, this.metadataExtraKeys);
    if (isChannelMetadataTarget(change.target)) {
      const ch = this.conn.channelState(change.target);
      if (!ch) return;
      if (!ch.metadata) ch.metadata = {};
      if ((ch.metadata[change.key] ?? null) === value) return;
      if (value === null) delete ch.metadata[change.key];
      else ch.metadata[change.key] = value;
      this.conn.publishEphemeral({
        type: 'channel-metadata',
        target: ch.name,
        values: channelMetadataView(ch.metadata, avatarClientUrl),
      });
      this.noteOwnedMetadataChange(ch.name, change.key, value);
      return;
    }
    const nick = change.target === '*' ? this.conn.currentNick : change.target;
    if (!nick) return;
    const lower = nick.toLowerCase();
    const record = this.userMetadata.get(lower) ?? {};
    this.metadataNicks.set(lower, nick);
    if (value !== null) {
      this.peerSyncs.get(lower)?.seen.add(change.key);
      for (const sweep of this.metadataSweeps) {
        let keys = sweep.seen.get(lower);
        if (!keys) sweep.seen.set(lower, (keys = new Set()));
        keys.add(change.key);
      }
    }
    if ((record[change.key] ?? null) === value) return;
    if (value === null) delete record[change.key];
    else record[change.key] = value;
    if (Object.keys(record).length === 0) this.userMetadata.delete(lower);
    else this.userMetadata.set(lower, record);
    if (this.keepsUserMetadata(nick)) this.noteNickPresent(lower);
    else if (Object.keys(record).length > 0 && !this.metadataAbsent.has(lower)) {
      // A nick not otherwise held (a WHOIS on a stranger, a bouncer client's LIST):
      // dated like a departure so the snapshot window and the prune see it.
      this.metadataAbsent.set(lower, { nick, since: new Date().toISOString() });
    }
    this.noteMetadataDirty(lower);
    this.publishUserMetadata(nick, record);
    this.noteOwnedMetadataChange(nick, change.key, value);
  }

  // The raw relay hands a reply to its asker alone, so a change that came as a
  // reply is emitted here for the other bouncer sessions (bouncer.ts). An unasked
  // line is relayed raw already.
  private noteOwnedMetadataChange(target: string, key: string, value: string | null): void {
    const owner = this.conn.replyOwner;
    if (owner == null || owner === 'unasked') return;
    this.conn.client.emit('lurker metadata', { target, key, value, owner });
  }

  // Targets the server pseudo-buffer so a closed DM's guard does not drop it.
  // `values: null` forgets.
  publishUserMetadata(nick: string, record: MetadataRecord | null): void {
    this.conn.publishEphemeral({
      type: 'user-metadata',
      target: this.conn.serverTarget(),
      nick,
      values: record ? userMetadataView(record, avatarClientUrl) : null,
    });
  }

  // A nick no longer shared or watched keeps its record as last known (#1246), so
  // its lines keep their avatar, dated so the snapshot can age it out. With no
  // lines left it is dropped.
  forgetUserMetadata(nick: string): void {
    const lower = nick.toLowerCase();
    if (!this.userMetadata.has(lower)) return;
    if (this.keepsUserMetadata(nick)) return;
    if (this.metadataAbsent.has(lower)) return;
    if (!this.hasChatLines(nick)) {
      this.dropUserMetadata(lower, nick);
      return;
    }
    this.metadataAbsent.set(lower, { nick, since: new Date().toISOString() });
    this.metadataUnconfirmed.add(lower);
    this.noteMetadataDirty(lower);
  }

  private dropUserMetadata(lower: string, nick: string): void {
    this.userMetadata.delete(lower);
    this.metadataAbsent.delete(lower);
    this.metadataUnconfirmed.delete(lower);
    this.metadataNicks.delete(lower);
    this.noteMetadataDirty(lower);
    this.publishUserMetadata(nick, null);
  }

  // A failed read keeps the record: a dropped avatar is the worse mistake.
  private hasChatLines(nick: string): boolean {
    try {
      return nickHasChatLines(this.conn.network.id, nick);
    } catch (e) {
      console.warn('[metadata] line probe failed:', (e as Error)?.message || e);
      return true;
    }
  }

  // A record the snapshot had aged out is sent here: the sync that follows says
  // nothing when nothing changed.
  noteNickPresent(lower: string): void {
    if (!this.metadataAbsent.has(lower)) return;
    const shown = this.metadataInSnapshot(lower);
    this.metadataAbsent.delete(lower);
    this.noteMetadataDirty(lower);
    const record = this.userMetadata.get(lower);
    if (!shown && record) this.publishUserMetadata(this.nickSpelling(lower), record);
  }

  // Records stay as last known (#1246); the next registration's SYNCs confirm
  // those still present.
  markAllMetadataAbsent(): void {
    const now = new Date().toISOString();
    for (const lower of this.userMetadata.keys()) {
      if (this.conn.isSelfNick(lower)) continue;
      this.metadataUnconfirmed.add(lower);
      if (this.metadataAbsent.has(lower) || this.keepsUserMetadata(lower)) continue;
      this.metadataAbsent.set(lower, { nick: this.nickSpelling(lower), since: now });
      this.noteMetadataDirty(lower);
    }
  }

  // Falls back to the key for a cache row written without a spelling.
  nickSpelling(lower: string): string {
    return this.metadataNicks.get(lower) ?? lower;
  }

  // On disk a departed nick's record outlives the snapshot window, as long as
  // they have a line (pruneAbsentMetadata, #1246).
  metadataInSnapshot(lower: string): boolean {
    const absent = this.metadataAbsent.get(lower);
    if (!absent || this.keepsUserMetadata(lower)) return true;
    return Date.now() - Date.parse(absent.since) < METADATA_ABSENT_SNAPSHOT_DAYS * 86_400_000;
  }

  /** Run after each retention pass (ircManager), which may take a nick's last line (#1246). */
  pruneAbsentMetadata(): void {
    if (this.conn.disposed) return;
    this.flushMetadataCache();
    const present = [...this.userMetadata.keys()].filter((lower) => this.keepsUserMetadata(lower));
    let gone: Array<{ nick: string; nickLower: string }>;
    try {
      gone = pruneUserMetadataCache(this.conn.network.id, present);
    } catch (e) {
      console.warn('[metadata] cache prune failed:', (e as Error)?.message || e);
      return;
    }
    for (const { nick, nickLower } of gone) {
      if (!this.userMetadata.has(nickLower)) continue;
      this.dropUserMetadata(nickLower, this.metadataNicks.get(nickLower) ?? nick);
    }
  }

  // Every cached nick is absent until this socket sees them, so the prune runs
  // with none present and drops each row that has no line left.
  loadMetadataCache(): void {
    let rows: CachedUserMetadata[];
    try {
      pruneUserMetadataCache(this.conn.network.id, []);
      rows = listUserMetadataCache(this.conn.network.id);
    } catch (e) {
      console.warn('[metadata] cache load failed:', (e as Error)?.message || e);
      return;
    }
    const now = new Date().toISOString();
    for (const row of rows) {
      this.userMetadata.set(row.nickLower, row.record);
      this.metadataNicks.set(row.nickLower, row.nick);
      this.metadataAbsent.set(row.nickLower, { nick: row.nick, since: row.absentSince ?? now });
      this.metadataUnconfirmed.add(row.nickLower);
    }
  }

  noteMetadataDirty(lower: string): void {
    // The 'close' that follows dispose must not write again: dispose already flushed.
    if (this.conn.disposed) return;
    this.metadataDirty.add(lower);
    if (this.metadataFlushTimer) return;
    this.metadataFlushTimer = setTimeout(
      () => timeSyncWork('metadata flush', () => this.flushMetadataCache()),
      metadataFlushDelayMs(),
    );
    this.metadataFlushTimer.unref?.();
  }

  // An empty record deletes the row. A present nick with a stale absence date
  // (NAMES brought them back) is written present.
  flushMetadataCache(): void {
    if (this.metadataFlushTimer) {
      clearTimeout(this.metadataFlushTimer);
      this.metadataFlushTimer = null;
    }
    if (this.metadataDirty.size === 0) return;
    const entries: CachedUserMetadata[] = [];
    for (const lower of this.metadataDirty) {
      const record = this.userMetadata.get(lower);
      if (record && this.keepsUserMetadata(lower)) this.metadataAbsent.delete(lower);
      const absent = this.metadataAbsent.get(lower);
      entries.push({
        nick: absent?.nick ?? this.nickSpelling(lower),
        nickLower: lower,
        record: record ?? {},
        absentSince: absent?.since ?? null,
      });
    }
    try {
      writeUserMetadataCache(this.conn.network.user_id, this.conn.network.id, entries);
      this.metadataDirty.clear();
    } catch (e) {
      // Left dirty for the retry.
      console.warn('[metadata] cache write failed:', (e as Error)?.message || e);
      if (!this.conn.disposed) {
        this.metadataFlushTimer = setTimeout(
          () => this.flushMetadataCache(),
          metadataFlushDelayMs() * 5,
        );
        this.metadataFlushTimer.unref?.();
      }
    }
  }

  private keepsUserMetadata(nick: string): boolean {
    if (this.conn.isSelfNick(nick) || this.conn.isTrackedPeer(nick.toLowerCase())) return true;
    return this.conn.inSharedChannel(nick);
  }

  // Deleting the current key while iterating a Map is defined behaviour.
  sweepUserMetadata(): void {
    for (const lower of this.userMetadata.keys()) this.forgetUserMetadata(lower);
  }

  resetForSocket(): void {
    this.peerSyncs.clear();
    this.metadataSweeps.clear();
    for (const { timer } of this.metadataSyncTimers.values()) clearTimeout(timer);
    this.metadataSyncTimers.clear();
    this.ownServerMetadata.clear();
    this.ownMetadataPending.clear();
    this.ownMetadataSettled = false;
    for (const timer of this.ownMetadataRetries.values()) if (timer) clearTimeout(timer);
    this.ownMetadataRetries.clear();
    this.ownMetadataEpoch++;
  }

  // Metadata follows the nick across a rename and the server sends nothing (#607).
  // The old nick keeps a copy as its last known (#1246).
  renameUserMetadata(oldNick: string, newNick: string): void {
    const oldLower = oldNick.toLowerCase();
    const newLower = newNick.toLowerCase();
    const metaRecord = this.userMetadata.get(oldLower);
    if (metaRecord && oldLower !== newLower) {
      this.userMetadata.set(newLower, { ...metaRecord });
      this.metadataNicks.set(newLower, newNick);
      this.noteNickPresent(newLower);
      if (this.metadataUnconfirmed.has(oldLower)) this.metadataUnconfirmed.add(newLower);
      this.noteMetadataDirty(newLower);
      this.publishUserMetadata(newNick, metaRecord);
      this.forgetUserMetadata(oldNick);
    }
  }

  awaitsConfirmation(lower: string): boolean {
    return this.metadataUnconfirmed.has(lower) && !this.peerSyncs.has(lower);
  }

  snapshotRecords(): Array<[string, MetadataRecord]> {
    return [...this.userMetadata].filter(([lower]) => this.metadataInSnapshot(lower));
  }
}
