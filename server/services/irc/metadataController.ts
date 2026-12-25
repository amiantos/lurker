// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Client as IrcClient } from 'irc-framework';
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

  // IRCv3 metadata (#607): every nick's record, keyed by lowercase nick like
  // the member maps and peerPresence, so the client joins them by one key.
  // Network-wide, not per channel: a monitored DM peer has metadata and no
  // channel. Grown by every line that names a nick; shrunk when a nick we no
  // longer share a channel with and don't watch leaves (forgetUserMetadata).
  private userMetadata: Map<string, MetadataRecord>;

  // The records of nicks no longer present (#1246) — when each stopped being,
  // and the spelling last seen. Presence itself is keepsUserMetadata; this
  // only dates the departure, for the snapshot's window. A departed nick's
  // record is their last known profile, kept so the lines they wrote keep
  // their avatar, and mirrored with the rest to user_metadata_cache so a
  // socket drop or a restart doesn't strip them (flushMetadataCache).
  private metadataAbsent: Map<string, { nick: string; since: string }>;

  // Each nick's spelling as the server last wrote it, for the row and the
  // frames about a nick we hold no other state for.
  private metadataNicks: Map<string, string>;

  // Records the network hasn't vouched for since we held them without
  // hearing about the nick — loaded from the cache, or dated absent. A
  // present nick's unconfirmed record is asked about (a channel sweep, a
  // peer sync) and confirmed by the reply's end.
  private metadataUnconfirmed: Set<string>;

  // `*ALL` and channel syncs on the wire (endMetadataSweep).
  private metadataSweeps: Set<MetadataSweep>;

  // Lowercase nicks whose cache row is behind the map, and the write-behind.
  private metadataDirty: Set<string>;

  private metadataFlushTimer: ReturnType<typeof setTimeout> | null;

  // Pending `METADATA <target> SYNC`s, by lowercase target: a 774 asked for
  // one, or a peer joined (peerJoin, #1246).
  private metadataSyncTimers: Map<string, PendingMetadataSync>;

  // Peer-join syncs from the ask to the reply's end, by lowercase nick: the
  // keys set since the ask. A whole reply makes the record exactly those
  // (endPeerSync) — what we held of a previous session goes. A rename moves
  // the entry; the query's callback holds the object, not the name.
  private peerSyncs: Map<string, PeerSync>;

  // Keys bouncer clients subscribed to beyond Lurker's own, each with the
  // clients holding it (addMetadataKeys / removeMetadataKeys). The network
  // gives the socket one subscription list, so the union goes up; a key's
  // last holder leaving takes it back off. A re-registration SUBs them again
  // with ours.
  private metadataExtraKeys: Map<string, Set<object>>;

  // Our own metadata as the server last told it (#1189), unvetted, for the
  // connect reconcile's diff against what we saved (network_metadata). The
  // socket's, like userMetadata.
  private ownServerMetadata: Map<string, string>;

  // Whether this socket's connect reconcile is over. Until then a line about
  // ourselves is the server's old record, which the saved profile overrides,
  // not a change made elsewhere to save.
  private ownMetadataSettled: boolean;

  // Keys whose RATE_LIMITED re-set is retried, once each until one lands.
  private ownMetadataRetries: Map<string, ReturnType<typeof setTimeout> | null>;

  // Bumped when the socket goes, so a reconcile deferred past it does nothing.
  private ownMetadataEpoch: number;

  // Whether the reconcile runs when the pending LIST ends: always after a fresh
  // registration, and after a re-attach once the profile is saved meanwhile.
  private ownMetadataReconcileWanted: boolean;

  // The user's (or a bouncer client's) own SETs on the wire and not yet
  // answered, by key: newer than the saved row, so a re-set never undoes one.
  private ownMetadataPending: Map<string, string | null>;

  // ── IRCv3 metadata (draft/metadata-2, #607) ──────────────────────────────
  // What the cap advertised, or null when the network doesn't have it on.
  metadataLimits(): MetadataLimits | null {
    const cap = this.conn.client.network?.cap as
      | { enabled?: string[]; available?: Map<string, string> }
      | undefined;
    if (!(cap?.enabled ?? []).includes(METADATA_CAP)) return null;
    return parseMetadataLimits(cap?.available?.get(METADATA_CAP));
  }

  // SUB the keys we show. On registration, on every restore's replayed 001,
  // and when the cap lands later on a held socket (#888). Repeating it is the
  // sync: the spec has the server send current values on a SUB, and ergo
  // answers with a 774 asking for a SYNC of everything, which the 774 handler
  // sends. Lurker's own query: its replies are nobody else's (replyRouter).
  subscribeMetadata(): void {
    const limits = this.metadataLimits();
    if (!limits) return;
    const keys = this.metadataKeysToSub(limits, [...this.metadataExtraKeys.keys()]);
    for (const line of subLines(keys)) this.conn.replies.send('lurker', line);
  }

  // Every channel's metadata and its members', and our own, after an engine
  // re-attach: this process holds nothing, and a repeated SUB on a socket that
  // already has the subscriptions is answered with nothing to sync. Lurker's
  // own queries, paced in the low lane behind what the user says.
  syncMetadataAfterRestore(): void {
    if (!this.metadataLimits()) return;
    this.conn.replies.send('lurker', 'METADATA * SYNC');
    // Each a sweep (#1246): the replies confirm the records this process
    // loaded from the cache, and drop the keys the members unset meanwhile.
    for (const ch of this.conn.channels.values()) this.scheduleMetadataSync(ch.name, 0);
  }

  // Ours first, then the bouncer clients', within max-subs.
  private metadataKeysToSub(limits: MetadataLimits, extra: string[]): string[] {
    const own = metadataSubKeysFor(limits);
    const room = limits.maxSubs === null ? Infinity : Math.max(0, limits.maxSubs) - own.length;
    const more = extra.filter((key) => !own.includes(key)).slice(0, Math.max(0, room));
    return [...own, ...more];
  }

  // A bouncer client's SUB: keys beyond Lurker's own go up on this socket too,
  // now if it's registered with the cap, and again with ours on every
  // registration. Answers which keys the socket can carry — ours always, the
  // rest while max-subs and the extra-key ceiling leave room — so the client
  // is told the truth rather than a 770 for a key nobody will send.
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

  // A client's UNSUB (or its leaving): a key with no holder left is taken off
  // the socket, unless it's one of ours.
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
   * A present nick's metadata as the network set it (origin URLs and all),
   * for the bouncer's replay. A departed nick's last known record (#1246) is
   * ours to show, not the network's to say: null.
   */
  userMetadataRecord(nick: string): MetadataRecord | null {
    const record = this.userMetadata.get(nick.toLowerCase());
    return record && this.holdsUserMetadata(nick) ? record : null;
  }

  // Whether the network still speaks to us about a nick: present
  // (keepsUserMetadata), or on the MONITOR list for a bouncer client, which
  // ergo tells about their changes too.
  private holdsUserMetadata(nick: string): boolean {
    return this.keepsUserMetadata(nick) || this.conn.monitor.status(nick) !== undefined;
  }

  // ── Our own metadata, saved per network (#1189) ──────────────────────────
  // Whether this socket can carry our own keys: the cap, and room for one
  // (soju offers the cap with max-keys=0 and refuses a SET on `*`).
  canSetOwnMetadata(): boolean {
    const limits = this.metadataLimits();
    return !!limits && limits.maxKeys !== 0;
  }

  /** Our own metadata as the server has it now, or null when it can't carry any. */
  ownMetadataOnServer(): Record<string, string> | null {
    if (this.ownMetadataRefusal()) return null;
    return Object.fromEntries(this.ownServerMetadata);
  }

  /** Why our own metadata can't be set here now, or null when it can. */
  ownMetadataRefusal(): string | null {
    return ownMetadataRefusal(this.conn.state === 'connected', this.metadataLimits());
  }

  // The user's (or a bouncer client's) SET or CLEAR on ourselves — the slash
  // commands, /quote, MCP and every bouncer client take raw(). A SET is saved
  // from the server's answer (noteOwnMetadataLine), so a value the server
  // refuses isn't re-sent at every connect; a CLEAR is saved as it goes. Only
  // on a socket that can carry it: disconnected, the line is dropped and said
  // so like any other. Lurker's own re-sets are what was saved already.
  //
  // Returns what to do when the line has GONE: the CLEAR's save. ⚠ Not done
  // here, at write, however connected we look: the test for #1259 wrote a
  // CLEAR after the server had dropped us and before our socket's 'close'
  // had run, and the CLEAR was saved for a line that never went. The pacer's
  // onSent is the one place that knows the line reached the socket, and a
  // CLEAR queued behind a backlog and dropped with the socket saves nothing
  // the same way.
  //
  // ⚠ The save clears the rows as they were NOW, when the CLEAR was typed. A
  // value the profile editor saves while the CLEAR waits its turn is newer
  // than it, and its re-set follows the CLEAR out, so the server ends with
  // that value: a save that nulled it would have the re-set read null and
  // send an unset instead (Codex, on the first cut of this).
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

  // After a fresh registration (or the cap landing on a held socket): ask the
  // server for our own record, then set what it lacks. A LIST rather than
  // waiting on the SUB's sync: it's ours alone, it ends, and it names every
  // key, not only the subscribed ones. After an engine re-attach (`resend`
  // false) the LIST only learns what the socket holds — nothing is set then,
  // unless the profile was saved while it was out.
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
    // Lurker's own query, low lane: behind the connect commands, so a NickServ
    // identify there goes first. Run after the line that ended it is read.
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
   * Set on the server what differs from our saved profile: each saved value
   * it doesn't have, each saved unset it still has. Only what differs — ergo
   * throttles a user's own SETs (10 per 2 min by default) and counts one that
   * changes nothing. Before the connect reconcile's LIST is over it waits:
   * that one reads the saved rows when it ends.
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

  // One re-set. Its value is decided as the line goes, not when it's queued:
  // the user's SET of the key typed meanwhile (normal lane, so it can pass this
  // one in the low lane) is newer, and this mustn't undo it. The profile
  // editor's re-sets are the user's (`asker`), so a FAIL reaches them.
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

  // FAIL METADATA RATE_LIMITED <target> <key> <retry-after> on one of Lurker's
  // re-sets: once more after the wait, from the saved row as it is then. ergo's
  // window is fixed, so the second try lands; a key isn't retried again until
  // one has. No wait given: past ergo's default window (10 per 2 min).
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
      // A sane ceiling on what a server may ask, above any real window.
      Math.min(wait, 3600) * 1000,
    );
    timer.unref?.();
    this.ownMetadataRetries.set(key, timer);
  }

  // A line about ourselves: what the server has (for the reconcile's diff),
  // and when it's a change, saved. Two lines are: the answer to the user's (or
  // a bouncer client's) own SET, and — once the connect reconcile is over —
  // another session's SET, which reaches us as a lone unasked 761/766. A
  // burst, a LIST or a SYNC is a batch, and a read; so without the batch cap,
  // where a read comes bare too, nobody else's change is saved.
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

  // A metadata line from the server, whoever asked for it (see the raw handler).
  onMetadataLine(command: string, params: string[], batched = false): void {
    if (command === '774') {
      // RPL_METADATASYNCLATER <asker> <target> [<retry-after>]: the server
      // couldn't send the values now. ergo's target is `*ALL` after a SUB.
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
    // The user's own GET/LIST/SET/DEL, echoed where a /command's reply goes.
    // Everything else — a SUB's sync, a peer's change — lands in state only.
    if (this.conn.replyOwner === 'user' && (command === '761' || command === '766')) {
      const target = change.target === '*' ? this.conn.currentNick || '*' : change.target;
      this.conn.publish({
        type: 'notice',
        target: this.conn.serverTarget(),
        nick: 'lurker',
        notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
        text:
          change.value === null
            ? `${target} ${change.key}: not set`
            : `${target} ${change.key}: ${change.value}`,
      });
    }
  }

  // FAIL METADATA <CODE> [<target> [<key>]] :<text>. Only the user's own
  // command is told: Lurker's SUB failing is nothing the user can act on, and
  // a server with metadata off doesn't advertise the cap in the first place.
  // A RATE_LIMITED SET from Lurker or the user is retried from the saved row:
  // the profile editor's was saved before it went, and a typed one's retry
  // sends only what was saved before it, if the server lacks that.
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

  // A `METADATA <target> SYNC` after a wait: the server's 774 named it, or a
  // peer joined (syncPeerMetadata). One per target at a time; a peer join
  // landing on a pending one makes it one.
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
      // A peer gone again before we asked: nothing to ask about.
      if (entry?.peerJoin && !this.keepsUserMetadata(target)) {
        if (sync) this.dropPeerSync(sync);
        return;
      }
      // A peer sync's line is made as it goes out: queued behind pacing, it
      // names the nick a rename meanwhile gave them.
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
      // A `*ALL` or channel sync speaks for the members as the line goes out
      // (#1246): the server answers for who is there when it reads it.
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

  // A peer who just joined a channel we're in and shared none before (#1246):
  // their whole record. What we hold of them — a watched DM peer's record
  // outlives their QUIT — is their last session's, replaced when the reply
  // ends (endPeerSync).
  syncPeerMetadata(nick: string): void {
    if (!this.metadataLimits()) return;
    this.peerSyncs.set(nick.toLowerCase(), { nick, seen: new Set() });
    this.scheduleMetadataSync(nick, peerJoinSyncDelaySec(), true);
  }

  private dropPeerSync(sync: PeerSync): void {
    const key = sync.nick.toLowerCase();
    if (this.peerSyncs.get(key) === sync) this.peerSyncs.delete(key);
  }

  // A peer-join sync's query is over. Whole reply: the record is what it set
  // (and what else was set since the ask), nothing older. Postponed: the 774
  // handler asks again, the entry stays. A FAIL or a timeout said nothing
  // about the record. Either way, a peer who left again meanwhile goes.
  private endPeerSync(sync: PeerSync, how: QueryEnd): void {
    if (how === 'postponed') return;
    const nick = sync.nick;
    // Superseded — they left and came back while this was out — the newer
    // ask owns the record.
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

  // A peer-join sync follows a rename (#1246): one still waiting is asked by
  // the new name; one on the wire answers under it.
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

  // The nicks a `*ALL` or channel SYNC answers for: every channel's members,
  // or the one's. Ourselves aside — our own record has its own reconcile
  // (reconcileOwnMetadata).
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

  // A sweep's query is over. Whole reply: every record in scope is what it
  // named (and what else was set since the ask) — a key it didn't is gone,
  // a nick it didn't has none. A nick who left meanwhile, or whose own peer
  // sync is out, is theirs to settle. Anything else said nothing.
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

  // One change into state, and out to clients as the whole record. A value
  // that fails vetting (ircMetadata.ts) is an unset; so is a key we don't
  // subscribe to, which keeps the record to the keys we show.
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
      // Someone we hold nothing of — a WHOIS on a stranger, a bouncer
      // client's LIST: their last known from the start, dated like a
      // departure, so the snapshot's window and the prune both see it.
      this.metadataAbsent.set(lower, { nick, since: new Date().toISOString() });
    }
    this.noteMetadataDirty(lower);
    this.publishUserMetadata(nick, record);
    this.noteOwnedMetadataChange(nick, change.key, value);
  }

  // A change that came as somebody's reply — the web user's SET, Lurker's
  // SYNC, a bouncer client's — reaches no other bouncer client through the
  // raw relay, which hands a reply to its asker alone. Say it on the client
  // emitter so the other sessions can tell theirs (bouncer.ts). An unasked
  // line is relayed raw already, so it isn't said twice.
  private noteOwnedMetadataChange(target: string, key: string, value: string | null): void {
    const owner = this.conn.replyOwner;
    if (owner == null || owner === 'unasked') return;
    this.conn.client.emit('lurker metadata', { target, key, value, owner });
  }

  // Aimed at the server pseudo-buffer like peer-presence, so a closed DM's
  // guard doesn't drop it; `nick` is the client's key. `values: null` forgets.
  publishUserMetadata(nick: string, record: MetadataRecord | null): void {
    this.conn.publishEphemeral({
      type: 'user-metadata',
      target: this.conn.serverTarget(),
      nick,
      values: record ? userMetadataView(record, avatarClientUrl) : null,
    });
  }

  // A nick we share no channel with and don't watch gets no more updates.
  // Ourselves and tracked DM peers stay. Anyone else's record becomes their
  // last known profile (#1246): kept, so the lines they wrote keep their
  // avatar, and dated, so the snapshot can age it off the wire. One with no
  // line left to dress goes, and clients are told to forget it.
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

  // Forget a nick for good: the map, the row, and every client.
  private dropUserMetadata(lower: string, nick: string): void {
    this.userMetadata.delete(lower);
    this.metadataAbsent.delete(lower);
    this.metadataUnconfirmed.delete(lower);
    this.metadataNicks.delete(lower);
    this.noteMetadataDirty(lower);
    this.publishUserMetadata(nick, null);
  }

  // Whether the nick wrote a line on this network a record would dress. A
  // failed read keeps the record: a dropped avatar is the worse mistake.
  private hasChatLines(nick: string): boolean {
    try {
      return nickHasChatLines(this.conn.network.id, nick);
    } catch (e) {
      console.warn('[metadata] line probe failed:', (e as Error)?.message || e);
      return true;
    }
  }

  // The nick is here (a JOIN, a NAMES, a watch): their departure, if one was
  // dated, is over. Presence itself is read from the maps; this is the date.
  // A record the snapshot had aged off the wire is sent now: the sync that
  // follows says nothing when nothing changed.
  noteNickPresent(lower: string): void {
    if (!this.metadataAbsent.has(lower)) return;
    const shown = this.metadataInSnapshot(lower);
    this.metadataAbsent.delete(lower);
    this.noteMetadataDirty(lower);
    const record = this.userMetadata.get(lower);
    if (!shown && record) this.publishUserMetadata(this.nickSpelling(lower), record);
  }

  // The socket went: nobody is present now. The records stay as last known
  // (#1246); the next registration's SYNCs make those still there live again.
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

  // How the server last spelled a nick, for the row and the frames; the key
  // when it never did (a cache row written before the spelling was kept).
  nickSpelling(lower: string): string {
    return this.metadataNicks.get(lower) ?? lower;
  }

  // Whether a nick's record rides the snapshot (#1246): a present nick's
  // always; a departed one's for METADATA_ABSENT_SNAPSHOT_DAYS after they
  // left. On disk it stays as long as they have a line (pruneAbsentMetadata).
  metadataInSnapshot(lower: string): boolean {
    const absent = this.metadataAbsent.get(lower);
    if (!absent || this.keepsUserMetadata(lower)) return true;
    return Date.now() - Date.parse(absent.since) < METADATA_ABSENT_SNAPSHOT_DAYS * 86_400_000;
  }

  /**
   * Drop the departed nicks' records that have no line left to dress (#1246):
   * retention took the lines. Run after each retention pass (ircManager).
   */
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

  // ── The record cache (#1246): user_metadata_cache mirrors userMetadata ──

  // What the last process held of other nicks, every one absent until this
  // socket sees them. A row whose nick has no line left to dress goes now.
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
    // A disposed connection's rows are the next one's (or nobody's): dispose
    // flushed what it had, and the 'close' that follows must not write again.
    if (this.conn.disposed) return;
    this.metadataDirty.add(lower);
    if (this.metadataFlushTimer) return;
    this.metadataFlushTimer = setTimeout(() => this.flushMetadataCache(), metadataFlushDelayMs());
    this.metadataFlushTimer.unref?.();
  }

  // Every changed record as one write: the row is the map's entry (an empty
  // one deletes it) and the date it went absent, if it is. A present nick
  // with a stale date — NAMES brought them back and nothing said so — is
  // written present.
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
      // Still dirty: the next change's timer, or the next flush, writes them.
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

  // Whether a nick's record has a reason to be held: ourselves, a tracked DM
  // peer, or someone in a channel we're in.
  private keepsUserMetadata(nick: string): boolean {
    if (this.conn.isSelfNick(nick) || this.conn.isTrackedPeer(nick.toLowerCase())) return true;
    return this.conn.inSharedChannel(nick);
  }

  // After we leave a channel: everyone we only knew from there. Deleting the
  // current key while iterating a Map is defined behaviour.
  sweepUserMetadata(): void {
    for (const lower of this.userMetadata.keys()) this.forgetUserMetadata(lower);
  }

  // The socket closed: the syncs, sweeps and timers that were for it end, and
  // what the server held of our own record is unknown again.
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

  // Metadata rides the nick (#607): a rename changes none of it, and the
  // server sends nothing to say so. The new nick gets the record. The old
  // keeps a copy as its last known (#1246), so the lines under it stay
  // dressed, and goes the way of any nick that left.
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

  // Whether a nick's record is still unconfirmed with no sync of it under way.
  awaitsConfirmation(lower: string): boolean {
    return this.metadataUnconfirmed.has(lower) && !this.peerSyncs.has(lower);
  }

  // The records a snapshot carries, by lowercase nick.
  snapshotRecords(): Array<[string, MetadataRecord]> {
    return [...this.userMetadata].filter(([lower]) => this.metadataInSnapshot(lower));
  }
}
