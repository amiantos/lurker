// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { nextTick } from 'vue';
import { defineStore } from 'pinia';
import { useNetworksStore } from './networks.js';
import { useToastsStore } from './toasts.js';
import { socketSend } from '../composables/useSocket.js';
import { flushMarkRead, markRead } from '../lib/markReadQueue.js';
import { isAttended } from '../composables/useAttention.js';
import { viewedBuffer } from '../composables/useViewedBuffer.js';

// Buffers whose member list this socket has asked for (ensureMembers).
// Per socket, like the server's memo: reset on every socket open.
const namesAsked = new Set<string>();
export function resetNamesAsked(): void {
  namesAsked.clear();
}
import { seenEventCursor } from '../lib/seenEventCursor.js';
import { SYSTEM_KEY, VIRTUAL_BUFFERS } from '../lib/virtualBuffers.js';
import { setUnreadDividerShown, unreadDividerShown } from '../lib/unreadDivider.js';
import { historyCountBy } from '../lib/historyPaging.js';
import { scopeOf } from './settings.js';
import { readerPlace } from '../lib/readerPlace.js';
import { isChannelTarget, isDccChatTarget } from '../../../shared/channels.js';
import { foldName, folderFor, sameName } from '../utils/foldName.js';

export const MAX_PER_BUFFER = 500;
// Most rows an older page may add at once; a `countBy:'renderable'` page can be several times the ring.
// A trim keeps the end adjacent to the rows held and forces `hasMoreOlder` true.
const MAX_MERGE_ROWS = 250;
const MAX_SPEAKERS = 128;

// Drop the oldest speakers past MAX_SPEAKERS, never one of `keep`: a rename's old/new pair
// share one time, so either could be the oldest. A just-written entry is not protected: a
// backfilled line from a new nick can be the stale one.
function capSpeakers(speakers: Record<string, SpeakerEntry>, ...keep: string[]): void {
  const keys = Object.keys(speakers);
  for (let excess = keys.length - MAX_SPEAKERS; excess > 0; excess--) {
    let oldestKey: string | null = null;
    for (const k of keys) {
      if (keep.includes(k) || !(k in speakers)) continue;
      if (oldestKey == null || speakers[k].lastTime < speakers[oldestKey].lastTime) oldestKey = k;
    }
    if (oldestKey == null) return;
    delete speakers[oldestKey];
  }
}

const TYPING_DURATIONS: Record<string, number> = { active: 6000, paused: 30000 };

// Buffer handle → lowercased nick → expiry timer.
const typingTimers = new Map<string, Map<string, ReturnType<typeof setTimeout>>>();

// Pending joins (#260): the buffer is activated only once the server confirms with channel-joined.
// The timeout covers a server that drops the JOIN with no numeric.
const pendingJoins = new Map<string, ReturnType<typeof setTimeout>>();
const PENDING_JOIN_TIMEOUT = 10000;
function joinKey(networkId: number | string, channel: string) {
  // By the network's fold (#1425): the server confirms under the channel's own
  // spelling, which can differ from the one typed by more than letter case.
  return `${networkId}::${foldName(networkId, channel)}`;
}

// Targets this tab asked the server to open. `buffer-opened` fans out to every device, so only the asker activates.
// Claimed once; dropped on timeout, socket close and logout, because a refused `open-buffer` gets no
// `buffer-opened` and a stale entry would claim another device's open.
const pendingOpens = new Map<string, ReturnType<typeof setTimeout>>();
const PENDING_OPEN_TIMEOUT = 10000;
// While set, nothing takes the focus, now or when a reply lands: activate,
// the opens that wait for a buffer, and a join's confirmation. For commands
// that run with nobody at the keyboard for them (an alias after its `/wait`,
// #1731), which must not move the view from under what is being typed.
let focusHeld = false;
export function holdFocus<T>(run: () => T): T {
  const was = focusHeld;
  focusHeld = true;
  try {
    return run();
  } finally {
    focusHeld = was;
  }
}

function awaitOpen(networkId: number | string, target: string): string {
  const key = joinKey(networkId, target);
  if (focusHeld) return key;
  const existing = pendingOpens.get(key);
  if (existing) clearTimeout(existing);
  pendingOpens.set(
    key,
    setTimeout(() => pendingOpens.delete(key), PENDING_OPEN_TIMEOUT),
  );
  return key;
}

// A buffer is a row on the server, and its integer id is how it is named here too: `Buffer.key`,
// the key it is stored under and what networks.activeKey and the navHistory/recentBuffers trails
// hold, is that id as a string. So a buffer exists here only once a server frame has given its
// id (ensureBuffer), and a rename changes nothing but its name. The one exception is app-scoped
// (networkId == null, #355): the system buffer is here from the start under its bare sentinel,
// and learns its id from its first frame.
export function keyOfId(bufferId: number): string {
  return String(bufferId);
}

function bufferOfId(buffers: Record<string, Buffer>, bufferId: number): Buffer | null {
  const buf = buffers[keyOfId(bufferId)];
  if (buf) return buf;
  for (const k of Object.keys(VIRTUAL_BUFFERS)) if (buffers[k]?.id === bufferId) return buffers[k];
  return null;
}

/** The key of the buffer with this server id, if it is held. */
export function bufferKeyForId(bufferId: number): string | undefined {
  return bufferOfId(useBuffersStore().buffers, bufferId)?.key;
}

/** The server id for (networkId, target), if a buffer is held for it. Send sites attach it;
 *  JSON.stringify drops an undefined one. */
export function idFor(networkId: number | string | null, target: string): number | undefined {
  const store = useBuffersStore();
  const k = resolveExistingKey(store.buffers, networkId, target);
  return k ? store.buffers[k].id : undefined;
}

// Monotonic token on each loadAround / reattachToLive request; a response whose token
// was superseded is dropped.
let historyTokenCounter = 0;
function nextHistoryToken() {
  historyTokenCounter += 1;
  return historyTokenCounter;
}

/** The key of the buffer a name means, or null if none is held. */
export function keyFor(networkId: number | string | null, target: string): string | null {
  return resolveExistingKey(useBuffersStore().buffers, networkId, target);
}

// Exact spelling → key, so the common lookup is not a scan. Never trusted: a hit is checked
// against the buffer (resolveExistingKey), so an entry left by a rename or a close is harmless.
const keyByName = new Map<number, Map<string, string>>();

// The key of an open buffer for (networkId, target), folding case: servers send divergent
// casing (#289, #327). The ':'-sentinels are fixed keys, never folded.
function resolveExistingKey(
  buffers: Record<string, Buffer>,
  networkId: number | string | null,
  target: string,
): string | null {
  if (networkId == null) return buffers[target] ? target : null;
  const nid = Number(networkId);
  let names = keyByName.get(nid);
  const cached = names?.get(target);
  if (cached !== undefined) {
    const hit = buffers[cached];
    if (hit && hit.networkId === nid && hit.target === target) return cached;
  }
  if (!names) keyByName.set(nid, (names = new Map()));
  const remember = (k: string) => {
    names.set(target, k);
    return k;
  };
  // The ':'-sentinels (`:server:<id>`) match exactly only.
  if (target.startsWith(':')) {
    for (const [k, b] of Object.entries(buffers)) {
      if (b.networkId === nid && b.target === target) return remember(k);
    }
    return null;
  }
  // By the network's casemapping (#1425), as the server folds the registry:
  // `#foo[bar]` and `#foo{bar}` are one channel under rfc1459.
  const fold = folderFor(nid);
  const folded = fold(target);
  for (const [k, b] of Object.entries(buffers)) {
    if (b.networkId === nid && fold(b.target) === folded) return remember(k);
  }
  return null;
}

function clearTypingTimer(bufKey: string, nick: string) {
  const timers = typingTimers.get(bufKey);
  const id = timers?.get(nick.toLowerCase());
  if (id === undefined) return;
  clearTimeout(id);
  timers!.delete(nick.toLowerCase());
  if (!timers!.size) typingTimers.delete(bufKey);
}

function clearTypingTimers(bufKey: string) {
  for (const id of typingTimers.get(bufKey)?.values() ?? []) clearTimeout(id);
  typingTimers.delete(bufKey);
}

export interface BufferMember {
  nick: string;
  modes: string[];
  away: boolean;
  // JOIN-derived members may lack user/host.
  user?: string | null;
  host?: string | null;
  // Services account (#508): a string is logged in, null is logged out, undefined is never learned.
  account?: string | null;
}

export interface TypingEntry {
  // Display nick as on the wire; the map holding these is keyed by the lowercased nick.
  nick: string;
  state: string;
  expiresAt: number;
  userhost: string | null;
}

export interface SpeakerEntry {
  nick: string;
  lastTime: number;
}

export interface BufferMessage {
  tags?: Record<string, string>;
  id?: number | null;
  // null for the app-scoped system buffer (#355).
  networkId: number | null;
  target: string;
  type: string;
  nick?: string;
  body?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export type BufferKind = 'channel' | 'dm' | 'dcc' | 'server' | 'system';

// Mirrors the server's kindForTarget (server/db/buffers.ts); the two must agree. A `=nick` DCC
// chat classed as a DM would get a presence probe, a Friends entry and a whois menu.
function deriveKind(networkId: number | null, target: string): BufferKind {
  if (networkId == null) return 'system';
  if (isChannelTarget(target)) return 'channel';
  if (target.startsWith(':server:')) return 'server';
  if (isDccChatTarget(target)) return 'dcc';
  return 'dm';
}

export interface Buffer {
  // The key it is stored under: the server's buffer id as a string (see keyOfId), or a virtual
  // buffer's sentinel.
  key: string;
  // The server's buffer id. Undefined only for a virtual buffer that has not heard its own yet.
  id?: number;
  // null is app-scoped (the system buffer).
  networkId: number | null;
  kind: BufferKind;
  target: string;
  messages: BufferMessage[];
  members: BufferMember[];
  // What `members` is (#1292). 'none': render as loading. 'partial': a provisional list, shown
  // without a count. 'full': the list. Set only by setMembers and clearMembers, never by the
  // join/part/nick folds: a JOIN before the `names` frame makes a one-member list that is not the room.
  membersKnown: 'none' | 'partial' | 'full';
  topic: string | null;
  joined: boolean;
  unread: number;
  highlighted: number;
  highlightsCapped: boolean;
  lastReadId: number;
  dividerAfterId: number | null;
  // Where the divider was drawn when nobody was left at this client (pauseReading). It stays
  // there until a shown line lands past dividerAfterId.
  dividerHeldId?: number | null;
  // chat.open_at_unread has settled for this visit. Kept here because MessageList remounts
  // within a visit and must not jump twice.
  openedAtUnread?: boolean;
  // /clear marker: rows with id <= clearedBeforeId are hidden (0 = no clear), except in a jump's slice.
  // clearedAt is when /clear was issued; null when no clear is in effect.
  clearedBeforeId: number;
  clearedAt: string | null;
  typing: Record<string, TypingEntry>;
  oldestId: number | null;
  newestId: number | null;
  hasMoreOlder: boolean;
  hasMoreNewer: boolean;
  loadingHistory: boolean;
  speakers: Record<string, SpeakerEntry>;
  detached: boolean;
  liveDuringDetach: number;
  // Detached by scrolling back past the ring (#1711), not by a jump: the /clear filter still
  // applies (ignoresClear), and a reconnect leaves the reader in place.
  pagedAway?: boolean;
  // Id-less rows (a command's output), which can't be refetched; shown with the next live tail.
  heldLocal?: BufferMessage[];
  // A return to the present asked for while a page was loading; sent when the page is in.
  returnOwed?: boolean;
  // While a jump's reply is awaited: the prior state, restored if the server has nothing there.
  beforeJump?: BeforeJump;
  pendingHistoryToken: number | null;
  pendingRefetch: boolean;
  // The server shipped this buffer as a shell: no rows, hasMoreOlder true. Distinct from an empty
  // `messages` because a live line can land on a shell; activate() must still fetch the backlog
  // and not mark-read to that line.
  unseeded: boolean;
  // The newest id of the live tail as last known: recorded on detach, advanced by live events
  // taken while detached. The detached buffer's replay test.
  liveTailId?: number | null;
  modes?: string;
  // Values of the set param modes (`l` → '50'); never the key (#727).
  modeParams?: Record<string, string>;
  // Channel creation time (ISO), from 329.
  createdAt?: string | null;
  // topicSetAt is ISO; both null when the server hasn't said.
  topicSetBy?: string | null;
  topicSetAt?: string | null;
  // IRCv3 metadata on the channel (#607); the avatar URL is server-minted and opaque.
  // Replaced whole by `channel-metadata` frames.
  metadata?: ChannelMetadataEntry;
}

interface BeforeJump {
  detached: boolean;
  pagedAway: boolean;
  newest: number;
  liveTailId: number;
  clearedBeforeId: number;
  // It was on its way to the present, or has gone stale since (a merge).
  toPresent: boolean;
}

// Whether a buffer can go back to what it was before a jump: nothing has come, or been let go, since.
function untouchedSinceJump(buf: Buffer, before: BeforeJump): boolean {
  if (before.toPresent || buf.returnOwed || buf.unseeded || !buf.messages.length) return false;
  // A slice that ignores the /clear marker, and waits for the live tail anyway.
  if (before.detached && !before.pagedAway) return true;
  if (buf.clearedBeforeId !== before.clearedBeforeId) return false;
  if (before.detached) return true;
  return (
    !buf.liveDuringDetach &&
    (buf.liveTailId ?? 0) === before.liveTailId &&
    newestHeldId(buf.messages) === before.newest
  );
}

export interface ChannelMetadataEntry {
  displayName?: string;
  avatarUrl?: string | null;
}

// A message from `nick` ends their typing indicator.
function clearSpeakerTyping(buf: Buffer, nick: string | undefined): void {
  const speakerKey = nick?.toLowerCase();
  if (!speakerKey || !buf.typing[speakerKey]) return;
  clearTypingTimer(buf.key, nick!);
  delete buf.typing[speakerKey];
}

// Before a detach, record how far the live tail reached, so a replay isn't taken as news (pushLive).
// The newest row with an id is exact; the socket's resume cursor stands in only when there is none,
// since it assumes cross-buffer id order and would take a new row for a replay.
// Never for the system buffer: its ids are a separate sequence the cursor doesn't track.
function noteLiveTail(buf: Buffer): void {
  let tail = 0;
  for (let i = buf.messages.length - 1; i >= 0 && !tail; i--) tail = buf.messages[i].id ?? 0;
  const floor = buf.networkId == null ? 0 : seenEventCursor();
  buf.liveTailId = Math.max(buf.liveTailId ?? 0, tail || floor);
}

// A buffer can detach only if its newer rows can be paged back in; the system and server buffers have no pager.
function canPageNewer(buf: Buffer): boolean {
  return buf.networkId != null && !buf.target.startsWith(':server:');
}

// The reader scrolled back past the ring: the buffer holds a slice of history and live lines wait for the return.
function pageAway(buf: Buffer): void {
  if (!buf.detached) {
    noteLiveTail(buf);
    buf.detached = true;
    buf.pagedAway = true;
    buf.liveDuringDetach = 0;
  }
  buf.newestId = newestHeldId(buf.messages) || buf.newestId;
  buf.hasMoreNewer = true;
}

// The rows only this client has, which no fetch brings back: a command's output.
function localRows(buf: Buffer): BufferMessage[] {
  const held = buf.heldLocal ?? [];
  return buf.pagedAway ? [...buf.messages.filter((m) => m.id == null), ...held] : held;
}

// The first row can be id-less command output; pages are asked for from the oldest row with an id.
function oldestHeldId(messages: BufferMessage[]): number | null {
  return messages.find((m) => m.id != null)?.id ?? null;
}

// What the list on screen says about dropping rows to add this many.
function readerPlaceFor(buf: Buffer, adding: number): ReturnType<typeof readerPlace> {
  const over = buf.messages.length + adding - MAX_PER_BUFFER;
  return readerPlace(buf.key, over);
}

// How many of the oldest rows to drop to add this many.
function ringDrop(buf: Buffer, adding: number, place: ReturnType<typeof readerPlace>): number {
  const over = buf.messages.length + adding - MAX_PER_BUFFER;
  if (over <= 0) return 0;
  if (place === 'fine') return over;
  let drop = 0;
  if (typeof place === 'number') {
    const last = Math.min(over, buf.messages.length);
    while (drop < last && (buf.messages[drop].id ?? 0) < place) drop++;
  }
  return drop;
}

/** A jump's slice shows lines from before a /clear; the buffer's own view does not. */
export function ignoresClear(buf: { detached?: boolean; pagedAway?: boolean }): boolean {
  return !!buf.detached && !buf.pagedAway;
}

function makeBuffer(networkId: number | string | null, target: string, key: string): Buffer {
  const nid = networkId == null ? null : Number(networkId);
  return {
    key,
    networkId: nid,
    kind: deriveKind(nid, target),
    target,
    messages: [],
    members: [],
    membersKnown: 'none',
    topic: null,
    // False for a parted channel; DMs and server buffers stay true so they never render dimmed.
    joined: true,
    unread: 0,
    highlighted: 0,
    highlightsCapped: false,
    // Server-owned read pointer.
    lastReadId: 0,
    // lastReadId as of activation; the unread divider stays there until switch-away (as WeeChat).
    dividerAfterId: null,
    clearedBeforeId: 0,
    clearedAt: null,
    typing: {},
    oldestId: null,
    // Authoritative only while detached or paging down; otherwise the last row's id is the newest.
    newestId: null,
    // Provisional; the buffer's `backlog` frame sets the real value.
    hasMoreOlder: true,
    hasMoreNewer: false,
    loadingHistory: false,
    speakers: {},
    // Viewing a bounded historical slice, not the live tail: live lines are counted in
    // liveDuringDetach, activate skips mark-read, and replaceBacklog is a no-op.
    detached: false,
    liveDuringDetach: 0,
    pendingHistoryToken: null,
    // The slice was wiped on switch-away from detach; activate() refetches latest on re-entry.
    pendingRefetch: false,
    unseeded: false,
  };
}

/** Trim an `around` slice to `max` rows, keeping the anchor with context either side. Reports which ends were trimmed. */
export function windowAroundAnchor(
  events: BufferMessage[],
  anchorId: unknown,
  max: number,
): { events: BufferMessage[]; trimmedOlder: boolean; trimmedNewer: boolean } {
  if (events.length <= max) return { events, trimmedOlder: false, trimmedNewer: false };
  // At or after: a `nearest` slice has a place in it for the anchor, not the row.
  const idx = typeof anchorId === 'number' ? events.findIndex((e) => (e.id ?? 0) >= anchorId) : -1;
  // Anchor unknown or not in the slice: keep the newest rows.
  if (idx === -1) return { events: events.slice(-max), trimmedOlder: true, trimmedNewer: false };
  const half = Math.floor(max / 2);
  // Clamped so an anchor near either edge still yields a full window.
  let start = Math.max(0, idx - half);
  const end = Math.min(events.length, start + max);
  start = Math.max(0, end - max);
  return {
    events: events.slice(start, end),
    trimmedOlder: start > 0,
    trimmedNewer: end < events.length,
  };
}

// bufferNeedsHydration is shared by activate() and useBufferHydration. `hasMoreOlder` gates the
// empty case so a truly empty buffer doesn't refetch forever.
export function bufferNeedsHydration(buf: Buffer): boolean {
  if (buf.networkId == null) return false;
  if (buf.detached || buf.loadingHistory) return false;
  if (buf.pendingRefetch) return true;
  return (buf.messages.length === 0 || buf.unseeded) && buf.hasMoreOlder;
}

/** The buffer a frame names: by its id (CLIENT_PROTOCOL §5.2), made here if this is the first the
 *  client hears of it. Without an id nothing is made: a name alone finds a buffer already held,
 *  or null. */
function ensureBuffer(
  state: { buffers: Record<string, Buffer> },
  networkId: number | string | null,
  target: string,
  bufferId?: number | null,
): Buffer | null {
  if (typeof bufferId !== 'number') {
    const k = resolveExistingKey(state.buffers, networkId, target);
    return k ? state.buffers[k] : null;
  }
  // The id is the identity, the name an attribute: a known id wins over a disagreeing name.
  const known = bufferOfId(state.buffers, bufferId);
  if (known) return known;
  if (networkId == null) {
    // App-scoped buffers are made at start; this is one learning its id.
    const virtual = state.buffers[target];
    if (virtual) virtual.id = bufferId;
    return virtual ?? null;
  }
  // The server holds one buffer per name. One held here under this name with another id is a
  // row since replaced (closed and reopened, or merged, while this client was away).
  const stale = resolveExistingKey(state.buffers, networkId, target);
  const k = keyOfId(bufferId);
  state.buffers[k] = makeBuffer(networkId, target, k);
  state.buffers[k].id = bufferId;
  if (stale) {
    const networks = useNetworksStore();
    const wasActive = networks.activeKey === stale;
    clearTypingTimers(stale);
    delete state.buffers[stale];
    if (wasActive) networks.setActive(k);
  }
  return state.buffers[k];
}

// The newest stored row's id; 0 when none. The tail can be a status line with
// no id, so read past those (#1270).
export function newestHeldId(messages: readonly { id?: number | null }[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const id = messages[i].id;
    if (id != null) return id;
  }
  return 0;
}

export const useBuffersStore = defineStore('buffers', {
  state: () => ({
    // The system buffer (#355) is app-scoped (no network) and always present.
    buffers: { [SYSTEM_KEY]: makeBuffer(null, SYSTEM_KEY, SYSTEM_KEY) } as Record<string, Buffer>,
  }),
  getters: {
    list: (state) => Object.values(state.buffers),
    byKey: (state) => (k: string) => state.buffers[k] || null,
    byId: (state) => (id: number) => bufferOfId(state.buffers, id),
    // Sum of every buffer's server-owned `highlighted` count; the active buffer
    // reads 0 while someone is at this client. Drives the PWA app-icon badge (#451).
    totalHighlights: (state) =>
      Object.values(state.buffers).reduce((sum, b) => sum + (b.highlighted || 0), 0),
    // The same over channels alone, which is what the activity feed lists.
    // Drives the Activity bell (#1529).
    channelHighlights: (state) =>
      Object.values(state.buffers).reduce(
        (sum, b) => sum + (isChannelTarget(b.target) ? b.highlighted || 0 : 0),
        0,
      ),
    // Case-insensitive (#327). A closed buffer is dropped from the store, so
    // callers check this before activate(), which would recreate an empty shell.
    isOpen: (state) => (networkId: number | string, target: string) =>
      resolveExistingKey(state.buffers, networkId, target) !== null,
    forNetwork: (state) => (networkId: number | string) =>
      Object.values(state.buffers).filter((b) => b.networkId === networkId),
    // The services account learned for a nick from extended-join / account-notify
    // (#508). Account is per-network, so any shared channel is a valid source.
    // undefined: no shared channel has data; null: the server says logged out.
    accountFor:
      (state) =>
      (networkId: number | string, nick: string): string | null | undefined => {
        if (!nick) return undefined;
        // Buffers store networkId as a number; a string would match nothing.
        const nid = Number(networkId);
        const fold = folderFor(nid);
        const lc = fold(nick);
        for (const b of Object.values(state.buffers)) {
          if (b.networkId !== nid) continue;
          const m = b.members?.find((x) => typeof x === 'object' && fold(x.nick || '') === lc);
          if (m && m.account !== undefined) return m.account;
        }
        return undefined;
      },
    // The server's word on an open DM's peer first (#646): it covers a peer
    // whose shared channel isn't loaded (#1292). Else the member lists held here.
    knownAccountFor(): (networkId: number | string, nick: string) => string | null {
      return (networkId, nick) =>
        useNetworksStore().peerAccountFor(networkId, nick) ||
        this.accountFor(networkId, nick) ||
        null;
    },
    // The peer's ident@hostname for a DM header. Live shared-channel member data
    // first; the DM's own rows as fallback for a peer with no shared channel.
    userhostFor:
      (state) =>
      (networkId: number | string, nick: string): string | null => {
        if (!nick) return null;
        const nid = Number(networkId);
        const fold = folderFor(nid);
        const lc = fold(nick);
        for (const b of Object.values(state.buffers)) {
          if (b.networkId !== nid) continue;
          const m = b.members?.find((x) => typeof x === 'object' && fold(x.nick || '') === lc);
          if (m?.user && m?.host) return `${m.user}@${m.host}`;
        }
        for (const b of Object.values(state.buffers)) {
          if (b.networkId !== nid || fold(b.target) !== lc) continue;
          for (let i = b.messages.length - 1; i >= 0; i--) {
            const msg = b.messages[i];
            if (msg.self || fold(msg.nick || '') !== lc) continue;
            const uh = msg.userhost;
            if (typeof uh === 'string' && uh) {
              // Rows store the full mask (nick!user@host).
              const bang = uh.indexOf('!');
              return bang === -1 ? uh : uh.slice(bang + 1);
            }
          }
        }
        return null;
      },
    findDm:
      (state) =>
      (networkId: number | string, nick: string): Buffer | null => {
        const nid = Number(networkId);
        const fold = folderFor(nid);
        const folded = fold(nick);
        return (
          Object.values(state.buffers).find(
            (b) =>
              b.networkId === nid &&
              fold(b.target) === folded &&
              !isChannelTarget(b.target) &&
              !b.target.startsWith(':'),
          ) ?? null
        );
      },
    // Resolves without creating. Case-insensitive, since some servers send
    // inconsistently-cased names (#289); the ':' sentinels match exactly only.
    findByTarget:
      (state) =>
      (networkId: number | string | null, target: string): Buffer | null => {
        const k = resolveExistingKey(state.buffers, networkId, target);
        return k ? state.buffers[k] : null;
      },
  },
  actions: {
    // A server frame has named this buffer by its id: the one place a buffer is made.
    ensure(networkId: number | string, target: string, bufferId: number): Buffer {
      return ensureBuffer(this, networkId, target, bufferId)!;
    },
    pushMessage(event: BufferMessage): boolean {
      return this.pushLive(event) === 'shown';
    },
    // 'replay': already held (a WS resume overlapping what arrived live); it
    // changes nothing. 'detached': the buffer shows a history slice, so the row
    // stays out, but the state it carries (members, topic) must still apply.
    pushLive(event: BufferMessage): 'shown' | 'replay' | 'detached' | 'none' {
      if (!event.target) return 'none';
      const buf = ensureBuffer(
        this,
        event.networkId,
        event.target,
        typeof event.bufferId === 'number' ? event.bufferId : undefined,
      );
      if (!buf) return 'none';
      if (buf.detached) {
        if (event.id != null) {
          if (event.id <= (buf.liveTailId ?? 0)) return 'replay';
          buf.liveTailId = event.id;
        }
        // Counted for the "Return to present" badge.
        buf.liveDuringDetach += 1;
        if (buf.pagedAway && event.id == null) (buf.heldLocal ??= []).push(event);
        // A line fetched after the fact (`replay`, a history backfill) says
        // nothing about what its sender is doing now.
        if (!event.replay) clearSpeakerTyping(buf, event.nick);
        return 'detached';
      }
      const prevMaxId = newestHeldId(buf.messages);
      // The server inserts in id order per buffer, so id <= prevMaxId is a replay.
      if (event.id != null && event.id <= prevMaxId) return 'replay';
      const over = buf.messages.length + 1 - MAX_PER_BUFFER;
      let drop = 0;
      // Not while an older page is loading: it was asked for from the row the
      // ring would drop, and would land with a hole under it.
      if (over > 0 && !buf.loadingHistory) {
        // The oldest rows may be the ones being read (#1711): leave them and let
        // the line wait at the live tail. Not a command's echo, which has no id.
        const place = readerPlaceFor(buf, 1);
        if (place === 'away' && canPageNewer(buf) && event.id != null) {
          pageAway(buf);
          return this.pushLive(event);
        }
        drop = ringDrop(buf, 1, place);
      }
      buf.messages.push(event);
      if (drop > 0) {
        buf.messages.splice(0, drop);
        // Re-anchor the cursor on what survived, or the next upward page asks
        // `before` an evicted id and prepends a non-contiguous slice.
        buf.oldestId = oldestHeldId(buf.messages) ?? buf.oldestId;
        buf.hasMoreOlder = true;
      }
      if (buf.oldestId == null && event.id != null) buf.oldestId = event.id;
      // Applies to the system buffer too (#355): it has a server-owned read
      // pointer, with networkId null.
      if (event.id != null) {
        const networks = useNetworksStore();
        // The resolved buffer's canonical key, not the event's possibly
        // differently-cased target (#327).
        const isActive = networks.activeKey === buf.key;
        // Only while someone is at this client (useAttention): a line landing
        // on a hidden or idle tab was not read; resumeReading catches up.
        // Nor while the buffer awaits its backlog (#1611): the divider and
        // pointer would pass every unread line the backlog is about to bring.
        const awaitingBacklog = buf.unseeded || (prevMaxId === 0 && buf.hasMoreOlder);
        if (isActive && isAttended() && !awaitingBacklog) {
          // The divider tracks the bottom unless an unread boundary is drawn.
          // The list (lib/unreadDivider) says whether one is, once it has spoken
          // this visit and the backlog has loaded; until then, no row past the
          // divider means none.
          if (buf.dividerAfterId != null) {
            const listSays = buf.unseeded ? null : unreadDividerShown(buf.key);
            const noBoundary = listSays === null ? buf.dividerAfterId >= prevMaxId : !listSays;
            if (noBoundary) buf.dividerAfterId = event.id;
          }
          // As lines land, not only on switch-away, so a tab close or dropped
          // socket leaves the buffer read. markRead paces them (#1721); the
          // server clamps with MAX().
          if (event.id > buf.lastReadId) {
            buf.lastReadId = event.id;
            markRead(buf.key, {
              bufferId: buf.id,
              networkId: buf.networkId,
              target: buf.target,
              messageId: event.id,
            });
          }
        }
      }
      if (!event.replay) clearSpeakerTyping(buf, event.nick);
      return 'shown';
    },
    replaceBacklog(
      networkId: number | string,
      target: string,
      events: BufferMessage[],
      speakers: SpeakerEntry[] | undefined,
      readState: any,
      joined: boolean | undefined,
      opts: { reset?: boolean; hasMoreOlder?: boolean; bufferId?: number | null } = {},
    ) {
      const buf = ensureBuffer(this, networkId, target, opts.bufferId);
      if (!buf) return;
      // Detached: gap-fill events would corrupt the slice's boundaries, and
      // reattach refetches anyway. Buffer-level state still applies.
      if (buf.detached) {
        // These rows count as delivered: a live frame resending one is a replay.
        for (const e of events) {
          if (e.id != null && e.id > (buf.liveTailId ?? 0)) buf.liveTailId = e.id;
        }
        if (speakers !== undefined) this.seedSpeakers(networkId, target, speakers);
        if (readState) this.applyReadState(networkId, target, readState);
        if (typeof joined === 'boolean') buf.joined = joined;
        return;
      }
      // Legacy per-buffer away/back rows linger in old databases; drop them.
      const filtered = events.filter((e) => e.type !== 'away' && e.type !== 'back');
      const existingMaxId = newestHeldId(buf.messages);
      if (existingMaxId === 0) {
        // Initial seed. The server's hasMoreOlder keeps an offline shell frame
        // (events: [], hasMoreOlder: true) fetchable; the length heuristic is
        // the fallback when it is absent.
        buf.messages = filtered.slice(-MAX_PER_BUFFER);
        buf.hasMoreOlder = opts.hasMoreOlder ?? filtered.length >= 50;
      } else if (opts.reset) {
        // The resume gap exceeded the server's cap, so this is a fresh latest
        // slice: appending would leave a permanent hole (#205).
        buf.messages = filtered.slice(-MAX_PER_BUFFER);
        buf.hasMoreOlder = opts.hasMoreOlder ?? filtered.length >= 50;
      } else {
        const fresh = filtered.filter((e) => e.id == null || e.id > existingMaxId);
        // The system buffer ships a latest-N slice with no resume cursor, so
        // after a long disconnect its oldest id can be newer than the held tail.
        // Appending would leave a permanent hole; replace instead (#355).
        const oldestIncomingId = filtered.find((e) => e.id != null)?.id;
        if (networkId == null && oldestIncomingId != null && oldestIncomingId > existingMaxId) {
          buf.messages = filtered.slice(-MAX_PER_BUFFER);
          buf.hasMoreOlder = opts.hasMoreOlder ?? filtered.length >= 50;
        } else if (fresh.length > 0) {
          const drop = ringDrop(buf, fresh.length, readerPlaceFor(buf, fresh.length));
          buf.messages = [...buf.messages, ...fresh].slice(drop);
          if (drop > 0) buf.hasMoreOlder = true;
        }
      }
      // An empty frame with hasMoreOlder (a shell) marks the buffer unhydrated,
      // but only if it is empty or already a shell: re-shelling a loaded buffer
      // must not un-hydrate it. activate() reads this to decide whether to fetch.
      if (filtered.length > 0) buf.unseeded = false;
      else if (existingMaxId === 0 || buf.unseeded) buf.unseeded = buf.hasMoreOlder;
      buf.oldestId = oldestHeldId(buf.messages);
      if (speakers !== undefined) this.seedSpeakers(networkId, target, speakers);
      if (readState) this.applyReadState(networkId, target, readState);
      if (typeof joined === 'boolean') buf.joined = joined;
    },
    prependHistory(
      networkId: number | string,
      target: string,
      events: BufferMessage[],
      hasMoreOlder: boolean,
      speakers: SpeakerEntry[] | undefined,
    ) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      const existing = new Set<number>();
      for (const m of buf.messages) {
        if (m.id != null) existing.add(m.id);
      }
      const fresh = events.filter(
        (e) => (e.id == null || !existing.has(e.id)) && e.type !== 'away' && e.type !== 'back',
      );
      // Keep the newest rows of an oversized page: they adjoin what is held, so
      // the merged slice stays contiguous.
      const trimmed = fresh.length > MAX_MERGE_ROWS;
      const page = trimmed ? fresh.slice(-MAX_MERGE_ROWS) : fresh;
      buf.messages = [...page, ...buf.messages];
      const first = buf.messages[0];
      buf.oldestId = first?.id ?? buf.oldestId;
      buf.hasMoreOlder = trimmed || !!hasMoreOlder;
      buf.loadingHistory = false;
      buf.unseeded = false;
      if (speakers !== undefined) this.seedSpeakers(networkId, target, speakers);
      this.payReturn(buf);
    },
    // After an older page (#1711) the buffer is over the ring, and the next live
    // line would cut it from the old end, under the reader. The list names the
    // row to keep through; newer rows go and the downward pager refetches them.
    releaseNewest(networkId: number | string | null, target: string, keepThroughId: number) {
      const buf = this.findByTarget(networkId, target);
      if (!buf || !canPageNewer(buf) || buf.messages.length <= MAX_PER_BUFFER) return;
      const at = buf.messages.findIndex((m) => m.id === keepThroughId);
      if (at < 0) return;
      const keep = Math.max(MAX_PER_BUFFER, at + 1);
      if (buf.messages.length <= keep) return;
      // Before the rows go: pageAway notes the live tail from them.
      pageAway(buf);
      const local = buf.messages.slice(keep).filter((m) => m.id == null);
      if (local.length) buf.heldLocal = [...local, ...(buf.heldLocal ?? [])];
      buf.messages = buf.messages.slice(0, keep);
      buf.newestId = newestHeldId(buf.messages) || buf.newestId;
    },
    // The same for a newer page: the oldest rows go, up to the one the list
    // says has to stay.
    releaseOldest(networkId: number | string | null, target: string, keepFromId: number) {
      const buf = this.findByTarget(networkId, target);
      // At the live tail the ring does this (pushLive).
      if (!buf?.detached) return;
      const at = buf.messages.findIndex((m) => m.id === keepFromId);
      const drop = Math.min(at, buf.messages.length - MAX_PER_BUFFER);
      if (drop <= 0) return;
      buf.messages = buf.messages.slice(drop);
      buf.oldestId = oldestHeldId(buf.messages) ?? buf.oldestId;
      buf.hasMoreOlder = true;
    },
    // The 'after' pager, while detached. It takes the whole page (the server
    // sized it in lines that draw) and leaves trimming to releaseOldest: evicting
    // by count here can take rows off the screen, since 500 folded joins draw five lines.
    appendHistory(
      networkId: number | string,
      target: string,
      events: BufferMessage[],
      hasMoreNewer: boolean,
      speakers: SpeakerEntry[] | undefined,
    ) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      const existing = new Set<number>();
      for (const m of buf.messages) {
        if (m.id != null) existing.add(m.id);
      }
      const fresh = events.filter(
        (e) => (e.id == null || !existing.has(e.id)) && e.type !== 'away' && e.type !== 'back',
      );
      buf.messages = [...buf.messages, ...fresh];
      buf.oldestId = oldestHeldId(buf.messages) ?? buf.oldestId;
      buf.newestId = buf.messages[buf.messages.length - 1]?.id ?? buf.newestId;
      buf.hasMoreNewer = !!hasMoreNewer;
      buf.loadingHistory = false;
      if (speakers !== undefined) this.seedSpeakers(networkId, target, speakers);
      this.payReturn(buf);
    },
    // Detach without fetching: jump-to-message uses it when the target row is
    // loaded but hidden by the /clear marker, which a detached list ignores.
    detachForJump(networkId: number | string, target: string) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      buf.pagedAway = false;
      buf.returnOwed = false;
      if (buf.detached) return;
      noteLiveTail(buf);
      buf.detached = true;
      buf.liveDuringDetach = 0;
    },
    // Detaches before the send, so a live row arriving before the reply stays
    // out of the slice about to be replaced. applyAroundSlice matches the token.
    // Returns null when the socket was closed and nothing was sent.
    loadAround(
      networkId: number | string,
      target: string,
      anchorId: number,
      { halfLimit = 100, nearest = false } = {},
    ): number | null {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return null;
      const token = nextHistoryToken();
      const wasDetached = buf.detached;
      const wasPagedAway = buf.pagedAway;
      if (!wasDetached) noteLiveTail(buf);
      if (buf.beforeJump) {
        // A second jump before the first one's reply: back to where that began.
        buf.beforeJump.toPresent ||= !!buf.returnOwed;
      } else {
        buf.beforeJump = {
          detached: wasDetached,
          pagedAway: !!wasPagedAway,
          newest: newestHeldId(buf.messages),
          liveTailId: buf.liveTailId ?? 0,
          clearedBeforeId: buf.clearedBeforeId,
          // A token with no jump out is a fetch of the live tail.
          toPresent: !!buf.returnOwed || buf.pendingHistoryToken != null,
        };
      }
      buf.detached = true;
      buf.pagedAway = false;
      buf.returnOwed = false;
      buf.pendingHistoryToken = token;
      buf.loadingHistory = true;
      const sent = socketSend({
        type: 'history',
        mode: 'around',
        networkId,
        target,
        bufferId: buf.id,
        anchorId,
        ...(nearest ? { nearest } : {}),
        token,
        limit: halfLimit,
        countBy: historyCountBy(scopeOf(buf)),
      });
      // A failed send gets no reply to clear the loading flag. Detached returns
      // to its prior state, since an earlier jump may have set it.
      if (!sent) {
        buf.loadingHistory = false;
        buf.pendingHistoryToken = null;
        buf.detached = wasDetached;
        buf.pagedAway = wasPagedAway;
        buf.beforeJump = undefined;
        return null;
      }
      return token;
    },
    // A mismatched token means a fresher request superseded this one.
    applyAroundSlice(networkId: number | string, target: string, payload: any) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      if (payload.token !== buf.pendingHistoryToken) return;
      const filtered = (payload.events || []).filter(
        (e: BufferMessage) => e.type !== 'away' && e.type !== 'back',
      );
      const before = buf.beforeJump;
      buf.beforeJump = undefined;
      // Nothing there: the line is gone, to retention most likely. That says
      // nothing about the rows held, so they stay.
      if (!filtered.length) {
        buf.pendingHistoryToken = null;
        buf.loadingHistory = false;
        if (before && untouchedSinceJump(buf, before)) {
          buf.detached = before.detached;
          buf.pagedAway = before.pagedAway;
        } else {
          // A tick later, so who asked sees their request end, not this one's.
          void nextTick(() => this.returnToPresent(networkId, target));
        }
        return;
      }
      // Centred on the anchor, not `slice(-MAX)`: a busy channel's noise can push
      // the window past the ring, and keeping the tail would discard the older
      // half, or the anchor itself.
      const win = windowAroundAnchor(filtered, payload.anchorId, MAX_PER_BUFFER);
      buf.messages = win.events;
      buf.oldestId = buf.messages[0]?.id ?? null;
      buf.newestId = buf.messages[buf.messages.length - 1]?.id ?? null;
      // Trimming can happen at either end, so each flag follows its own end.
      buf.hasMoreOlder = win.trimmedOlder || !!payload.hasMoreOlder;
      buf.hasMoreNewer = win.trimmedNewer || !!payload.hasMoreNewer;
      buf.pendingHistoryToken = null;
      buf.loadingHistory = false;
      this.payReturn(buf);
    },
    // reattachToLive sends nothing while a page is loading or the socket is
    // down; the return is then owed, and paid when the page is in or the socket
    // is back.
    returnToPresent(networkId: number | string, target: string): void {
      const buf = this.findByTarget(networkId, target);
      if (!buf?.detached) return;
      buf.returnOwed = !this.reattachToLive(networkId, buf.target);
    },
    payReturn(buf: Buffer): void {
      if (buf.returnOwed && buf.networkId != null) this.returnToPresent(buf.networkId, buf.target);
    },
    // Detached stays true until the reply lands, as in loadAround. Returns true
    // when the request went out, so callers leave one-shot flags like
    // pendingRefetch armed after a failed send.
    reattachToLive(networkId: number | string, target: string, limit = 200): boolean {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return false;
      // No detached guard: activate() also calls this to refetch the live tail
      // after a switch-away wiped a detached slice.
      if (buf.loadingHistory) return false;
      buf.beforeJump = undefined; // its reply is stale from here on
      const token = nextHistoryToken();
      buf.pendingHistoryToken = token;
      buf.loadingHistory = true;
      const sent = socketSend({
        type: 'history',
        mode: 'latest',
        networkId,
        target,
        bufferId: buf.id,
        token,
        limit,
        countBy: historyCountBy(scopeOf(buf)),
      });
      // A closed socket sends no reply to clear loadingHistory, which would
      // block every fetch guard until failInFlightHistory ran.
      if (!sent) {
        buf.loadingHistory = false;
        buf.pendingHistoryToken = null;
        return false;
      }
      return true;
    },
    // Idempotent (bufferNeedsHydration). pendingRefetch is consumed only when
    // the request went out, so the hydration reconciler retries on reconnect.
    ensureHydrated(networkId: number | string | null, target: string) {
      const buf = this.findByTarget(networkId, target);
      if (!buf || buf.networkId == null || !bufferNeedsHydration(buf)) return;
      const sent = this.reattachToLive(buf.networkId, buf.target);
      if (sent && buf.pendingRefetch) buf.pendingRefetch = false;
    },
    // An in-flight history request gets no reply once the socket dies, and
    // every fetch path returns early while loadingHistory is set. Called from
    // the socket 'close' handler, before the reconnect's snapshot arrives.
    failInFlightHistory() {
      for (const buf of Object.values(this.buffers)) {
        if (buf.loadingHistory || buf.pendingHistoryToken != null) {
          // With a token, what it was waiting for is the present (a jump is not
          // pagedAway): still owed.
          if (buf.pagedAway && buf.pendingHistoryToken != null) buf.returnOwed = true;
          buf.loadingHistory = false;
          buf.pendingHistoryToken = null;
          buf.beforeJump = undefined;
        }
      }
      // A reply that can no longer arrive must not leave pendingOpens primed to
      // claim another device's open. Timers first, or they fire into an empty Map.
      for (const id of pendingOpens.values()) clearTimeout(id);
      pendingOpens.clear();
    },
    // A write: reopens a closed row, mints a DM row, or JOINs a channel, so for
    // deliberate user intent only; hydration goes through ensureHydrated.
    // pendingOpens stops another device's open from stealing this tab's focus.
    openBuffer(networkId: number | string, target: string): boolean {
      const key = awaitOpen(networkId, target);
      const sent = socketSend({
        type: 'open-buffer',
        networkId,
        target,
        // undefined unless the buffer exists locally; minting and JOINing are
        // name-first.
        bufferId: idFor(networkId, target),
        // The reply re-seeds history, so it is a first screenful like any hydrate (§8).
        countBy: historyCountBy({
          networkId: Number(networkId),
          bufferId: idFor(networkId, target),
        }),
      });
      if (!sent) {
        clearTimeout(pendingOpens.get(key)!);
        pendingOpens.delete(key);
      }
      return sent;
    },
    // A DM this client holds is focused. One it does not is the server's to
    // make (openBuffer): its reply brings the buffer and the focus, so even an
    // empty DM is a real row that Pin and Add to Friends can act on (#1182).
    // `#chan` is not a DM (open-buffer would JOIN it), nor is `=bob`, a DCC
    // chat: those arrive with a join or a first line, and are focused then.
    openDm(networkId: number | string, nick: string): void {
      if (this.activate(networkId, nick)) return;
      // open-buffer would JOIN a channel.
      if (isChannelTarget(nick)) {
        useToastsStore().push({ kind: 'info', title: 'Buffer is closed', body: '', ttlMs: 4000 });
        return;
      }
      // A DCC chat's buffer comes with the session's first line, and the ask
      // makes none; it reopens one that was closed, which that line does not.
      if (this.openBuffer(networkId, nick)) return;
      useToastsStore().push({
        kind: 'warn',
        title: 'Not connected',
        body: `Can't open ${nick} while disconnected.`,
        networkId: typeof networkId === 'string' ? Number(networkId) : networkId,
        ttlMs: 5000,
      });
    },
    // Whether this tab asked for `target` to be opened. Consumes the record, so
    // the reply focuses exactly once.
    claimPendingOpen(networkId: number | string, target: string): boolean {
      const key = joinKey(networkId, target);
      const timer = pendingOpens.get(key);
      if (timer === undefined) return false;
      clearTimeout(timer);
      pendingOpens.delete(key);
      return true;
    },
    applyLatestReplace(networkId: number | string, target: string, payload: any) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      if (payload.token !== buf.pendingHistoryToken) return;
      const filtered = (payload.events || []).filter(
        (e: BufferMessage) => e.type !== 'away' && e.type !== 'back',
      );
      const all = [...filtered, ...localRows(buf)];
      buf.heldLocal = undefined;
      buf.messages = all.slice(-MAX_PER_BUFFER);
      // The server computed hasMoreOlder against the whole slice it sent, and
      // countBy:'renderable' can make a slice bigger than the ring.
      const evictedOlder = all.length > buf.messages.length;
      buf.oldestId = buf.messages[0]?.id ?? null;
      buf.newestId = newestHeldId(buf.messages) || null;
      // A token-matched reply is terminal hydration even when every row filtered
      // out client-side: honoring hasMoreOlder on an empty slice would refetch
      // the same empty slice forever.
      buf.hasMoreOlder = filtered.length > 0 ? evictedOlder || !!payload.hasMoreOlder : false;
      buf.hasMoreNewer = false;
      buf.detached = false;
      buf.pagedAway = false;
      buf.returnOwed = false;
      buf.beforeJump = undefined;
      buf.liveDuringDetach = 0;
      buf.pendingHistoryToken = null;
      buf.loadingHistory = false;
      buf.unseeded = false;
      // The primary place speakers load, so nick autocomplete works on open.
      if (payload.speakers !== undefined) this.seedSpeakers(networkId, target, payload.speakers);
      // Mark read up to the new tail, as activate() does. Not with nobody at
      // this client (a reconnect on an unattended tab refetches the tail), nor
      // for a buffer left before its reply landed.
      const stillIn = useNetworksStore().activeKey === buf.key;
      const lastId = newestHeldId(buf.messages);
      if (lastId > buf.lastReadId && stillIn && isAttended()) {
        buf.lastReadId = lastId;
        markRead(buf.key, {
          bufferId: buf.id,
          networkId,
          target,
          messageId: lastId,
        });
      }
    },
    // Drop detached state without refetching: on a buffer switch, and on WS
    // reconnect, where replaceBacklog only reseeds once detached is cleared.
    clearDetached(
      networkId: number | string | null,
      target: string,
      { wipeMessages = false } = {},
    ) {
      const buf = this.findByTarget(networkId, target);
      if (!buf || !buf.detached) return;
      if (wipeMessages) buf.heldLocal = localRows(buf);
      buf.detached = false;
      buf.pagedAway = false;
      buf.returnOwed = false;
      buf.beforeJump = undefined;
      buf.liveDuringDetach = 0;
      buf.pendingHistoryToken = null;
      buf.hasMoreNewer = false;
      buf.newestId = null;
      buf.loadingHistory = false;
      if (wipeMessages) {
        buf.messages = [];
        buf.oldestId = null;
        buf.hasMoreOlder = true;
        // The next activate() refetches the live tail.
        buf.pendingRefetch = true;
        // A shell again until it does: lines landing meanwhile are stray ones,
        // as on a buffer never opened (#1611).
        buf.unseeded = true;
      }
    },
    setLoadingHistory(networkId: number | string | null, target: string, loading: boolean) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      buf.loadingHistory = loading;
    },
    // `provisional`: the server says this frame is not the list (`membersPending`,
    // CLIENT_PROTOCOL §9.1). A 'full' list is kept; otherwise a non-empty
    // provisional list is taken as 'partial'. The real list is 'full'.
    setMembers(
      networkId: number | string,
      target: string,
      members: BufferMember[],
      opts: { provisional?: boolean } = {},
    ) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      if (opts.provisional) {
        if (buf.membersKnown === 'full') return;
        if (buf.membersKnown === 'partial' && members.length === 0) return;
        if (members.length === 0) return;
        buf.members = members;
        buf.membersKnown = 'partial';
        return;
      }
      buf.members = members;
      buf.membersKnown = 'full';
    },
    // After a part, kick or dropped connection the held list is no longer the
    // room, and the rejoin's own JOIN must not read as a one-member list.
    clearMembers(networkId: number | string, target: string) {
      const buf = resolveExistingKey(this.buffers, networkId, target);
      if (!buf) return;
      this.buffers[buf].members = [];
      this.buffers[buf].membersKnown = 'none';
    },
    // Ask for a joined channel's list (`names` verb) when a reader needs it and
    // hydration has not brought it. Once per (socket, buffer): the asked set is
    // cleared when a socket opens.
    ensureMembers(networkId: number | string | null, target: string): boolean {
      if (networkId == null) return false;
      const key = resolveExistingKey(this.buffers, networkId, target);
      if (!key) return false;
      const buf = this.buffers[key];
      if (buf.kind !== 'channel' || !buf.joined || buf.membersKnown === 'full') return false;
      if (namesAsked.has(key)) return false;
      if (!socketSend({ type: 'names', networkId: Number(networkId), target: buf.target }))
        return false;
      namesAsked.add(key);
      return true;
    },

    // `meta` omitted leaves the held setter/time alone; passed, it replaces both.
    setTopic(
      networkId: number | string,
      target: string,
      topic: string | null,
      meta?: { setBy?: string | null; setAt?: string | null },
    ) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      buf.topic = topic;
      if (meta) {
        buf.topicSetBy = meta.setBy ?? null;
        buf.topicSetAt = meta.setAt ?? null;
      }
    },
    setChannelModes(
      networkId: number | string,
      target: string,
      modes: string,
      extra?: { modeParams?: Record<string, string> | null; createdAt?: string | null },
    ) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      buf.modes = modes || '';
      if (extra) {
        buf.modeParams = extra.modeParams ?? {};
        buf.createdAt = extra.createdAt ?? null;
      }
    },
    setChannelMetadata(
      networkId: number | string,
      target: string,
      values: ChannelMetadataEntry | null | undefined,
    ) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      buf.metadata = values ?? {};
    },
    removeMember(networkId: number | string, target: string, nick: string) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      buf.members = buf.members.filter((m) => (m.nick || m) !== nick);
    },
    addMember(networkId: number | string, target: string, nick: string) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      const existing = buf.members.find((m) => (m.nick || m) === nick);
      if (!existing) buf.members.push({ nick, modes: [], away: false });
    },
    // Case-insensitive: a CHGHOST/ACCOUNT echoes the nick as the server holds
    // it, which need not match the case NAMES gave.
    updateMember(
      networkId: number | string,
      target: string,
      nick: string | undefined,
      patch: Partial<BufferMember> | undefined,
    ) {
      if (!nick || !patch) return;
      // Resolve, never create: an attribute patch must not materialize a buffer.
      const bufKey = resolveExistingKey(this.buffers, networkId, target);
      if (!bufKey) return;
      const buf = this.buffers[bufKey];
      const fold = folderFor(buf.networkId);
      const lc = fold(nick);
      const m = buf.members.find((x) => typeof x === 'object' && fold(x.nick || '') === lc);
      if (!m) return;
      // A patch never changes the nick, and undefined keys are skipped, so a
      // chghost carrying only the changed half cannot wipe the other.
      for (const [k, v] of Object.entries(patch)) {
        if (k === 'nick' || v === undefined) continue;
        (m as unknown as Record<string, unknown>)[k] = v;
      }
    },
    renameMember(networkId: number | string, target: string, oldNick: string, newNick: string) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      for (const m of buf.members) {
        if ((m.nick || m) === oldNick) {
          if (typeof m === 'object') m.nick = newNick;
        }
      }
      const oldLc = oldNick?.toLowerCase();
      const newLc = newNick?.toLowerCase();
      // Copied, not moved: the smart filter asks whether a rename's actor spoke
      // just before it, under the old nick. Matches the server's history seed.
      if (oldLc && newLc && buf.speakers[oldLc]) {
        const lastTime = buf.speakers[oldLc].lastTime;
        const existing = buf.speakers[newLc];
        // A case-only rename folds to the same key, which still has to take the
        // new spelling or completion keeps offering the old one.
        if (!existing || existing.lastTime < lastTime || oldLc === newLc) {
          buf.speakers[newLc] = {
            nick: newNick,
            lastTime: Math.max(lastTime, existing?.lastTime ?? 0),
          };
          capSpeakers(buf.speakers, oldLc, newLc);
        }
      }
    },
    recordSpeaker(networkId: number | string, target: string, nick: string, time: number) {
      if (!nick || !time) return;
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      const lc = nick.toLowerCase();
      const existing = buf.speakers[lc];
      if (existing && existing.lastTime >= time) return;
      buf.speakers[lc] = { nick, lastTime: time };
      capSpeakers(buf.speakers);
    },
    seedSpeakers(networkId: number | string, target: string, list: SpeakerEntry[]) {
      if (!Array.isArray(list)) return;
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      const next: Record<string, SpeakerEntry> = {};
      for (const s of list) {
        if (!s?.nick || !s?.lastTime) continue;
        next[s.nick.toLowerCase()] = { nick: s.nick, lastTime: s.lastTime };
      }
      for (const [lc, existing] of Object.entries(buf.speakers || {})) {
        if (!next[lc] || next[lc].lastTime < existing.lastTime) next[lc] = existing;
      }
      buf.speakers = next;
    },
    drop(networkId: number | string, target: string) {
      // Case-insensitive (#327): the server doesn't canonicalize DM casing.
      const bufKey = resolveExistingKey(this.buffers, networkId, target);
      if (bufKey) this.dropBuffer(bufKey);
    },
    // Lifecycle hook (lib/bufferLifecycle.ts).
    dropBuffer(key: string) {
      const buf = this.buffers[key];
      // The system buffer is permanent.
      if (!buf || buf.networkId == null) return;
      clearTypingTimers(key);
      delete this.buffers[key];
    },
    // The same buffer under a new name: its handle, id and everything keyed by
    // either stay as they are.
    rename(key: string, to: string) {
      const buf = this.buffers[key];
      if (!buf || buf.networkId == null) return;
      buf.target = to;
      buf.kind = deriveKind(buf.networkId, to);
    },
    // The module-level timer Maps are not Pinia state, so $reset leaves them.
    resetTimers() {
      keyByName.clear();
      for (const k of typingTimers.keys()) clearTypingTimers(k);
      for (const id of pendingJoins.values()) clearTimeout(id);
      pendingJoins.clear();
      // Logout skips the socket-close path that clears this (resetSocket aborts
      // the listeners). A surviving latch would let a cross-device open steal
      // the next account's focus.
      for (const id of pendingOpens.values()) clearTimeout(id);
      pendingOpens.clear();
    },
    // Register intent to join without opening the buffer yet (#260). The
    // timeout covers a server that never replies.
    requestJoin(networkId: number | string, channel: string) {
      // Held focus: the join is confirmed like one from another device.
      if (focusHeld) return;
      const k = joinKey(networkId, channel);
      const existing = pendingJoins.get(k);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        pendingJoins.delete(k);
        useToastsStore().push({
          kind: 'warn',
          title: `No response joining ${channel}`,
          body: 'The server didn’t confirm the join.',
          networkId: typeof networkId === 'string' ? Number(networkId) : networkId,
          target: channel,
          ttlMs: 6000,
        });
      }, PENDING_JOIN_TIMEOUT);
      pendingJoins.set(k, timer);
    },
    confirmPendingJoin(networkId: number | string, channel: string) {
      const k = joinKey(networkId, channel);
      const timer = pendingJoins.get(k);
      if (!timer) return; // no pending join: leave focus untouched
      clearTimeout(timer);
      pendingJoins.delete(k);
      this.activate(networkId, channel);
    },
    cancelPendingJoin(networkId: number | string, channel: string) {
      const k = joinKey(networkId, channel);
      const timer = pendingJoins.get(k);
      if (!timer) return;
      clearTimeout(timer);
      pendingJoins.delete(k);
    },
    // Matches an existing buffer case-insensitively and reuses its target.
    // Returns false only when a JOIN had to be sent and the socket was closed.
    joinOrActivate(networkId: number | string, channel: string, key?: string): boolean {
      // forNetwork compares with === against the numeric Buffer.networkId.
      const nid = typeof networkId === 'string' ? Number(networkId) : networkId;
      const existing = this.forNetwork(nid).find((b) => sameName(nid, b.target, channel));
      if (existing) {
        this.activate(nid, existing.target);
        if (existing.joined) return true;
        return socketSend({ type: 'join', networkId: nid, channel: existing.target, key });
      }
      // A new channel is not opened optimistically (#260): confirmPendingJoin
      // focuses it on the channel-joined confirmation.
      const ok = socketSend({ type: 'join', networkId: nid, channel, key });
      if (ok) this.requestJoin(nid, channel);
      return ok;
    },
    joinOrToast(networkId: number | string, target: string): boolean {
      const ok = this.joinOrActivate(networkId, target);
      if (!ok) {
        useToastsStore().push({
          kind: 'warn',
          title: 'Not connected',
          body: `Can't join ${target} while disconnected.`,
          networkId: typeof networkId === 'string' ? Number(networkId) : networkId,
          ttlMs: 5000,
        });
      }
      return ok;
    },
    setJoined(networkId: number | string, target: string, joined: boolean) {
      const buf = this.findByTarget(networkId, target);
      if (!buf) return;
      buf.joined = !!joined;
    },
    // The server owns lastReadId / unread / highlights and broadcasts after each
    // countable message and mark-read; there are no client-side increments.
    applyReadState(networkId: number | string, target: string, payload: any) {
      // Never materialize: a stray broadcast for a closed buffer (mark-all-read
      // fans out over every target with history) would pop it back into the
      // sidebar (#319).
      const buf = this.findByTarget(networkId, target);
      if (!buf) return;
      const lastReadId = Number(payload?.lastReadId) || 0;
      const networks = useNetworksStore();
      // The resolved buffer's canonical key, not the broadcast's casing. Active
      // also requires someone at this client: otherwise its lines go unread.
      const isActive = networks.activeKey === buf.key && isAttended();
      // A broadcast can carry a non-zero unread for the active buffer when an
      // IRC event lands before the mark-read echo.
      buf.unread = isActive ? 0 : Number(payload?.unread) || 0;
      buf.highlighted = isActive ? 0 : Number(payload?.highlights) || 0;
      buf.highlightsCapped = isActive ? false : !!payload?.highlightsCapped;
      // The divider stays pinned while the user is in the buffer (set on
      // activate, cleared on leaving).
      if (buf.dividerAfterId == null) buf.lastReadId = lastReadId;
      else buf.lastReadId = Math.max(buf.lastReadId, lastReadId);
      // The /clear marker rides on backlog frames. A plain read-state broadcast
      // carries neither key and must not reset the marker.
      if (
        Object.prototype.hasOwnProperty.call(payload ?? {}, 'clearedBeforeId') ||
        Object.prototype.hasOwnProperty.call(payload ?? {}, 'clearedAt')
      ) {
        this.moveClearMarker(buf, payload);
      }
    },
    // A buffer scrolled back past the ring still filters by the marker, so a
    // /clear hides every row it holds, and an unclear puts old rows above the
    // reader. Either way what is left to show is the present.
    moveClearMarker(buf: Buffer, payload: any) {
      const was = buf.clearedBeforeId;
      buf.clearedBeforeId = Number(payload?.clearedBeforeId) || 0;
      buf.clearedAt = payload?.clearedAt || null;
      if (buf.pagedAway && buf.clearedBeforeId !== was && buf.networkId != null) {
        this.returnToPresent(buf.networkId, buf.target);
      }
    },
    // Separate from applyReadState: a buffer-cleared frame carries no read-state
    // fields and must not blank them.
    applyClearedState(networkId: number | string, target: string, payload: any) {
      const buf = ensureBuffer(this, networkId, target);
      if (!buf) return;
      const wasCleared = buf.clearedBeforeId > 0;
      this.moveClearMarker(buf, payload);
      // Unclear resets to the latest chat: rows hidden in memory during the
      // clear would otherwise all render at once. Local trim, no refetch; the
      // pager fetches older rows on demand. Detached views keep their slice.
      if (wasCleared && buf.clearedBeforeId === 0 && !buf.detached) {
        const KEEP = 200; // one standard backlog page (server's latest slice)
        if (buf.messages.length > KEEP) {
          buf.messages = buf.messages.slice(-KEEP);
          buf.hasMoreOlder = true;
        }
        buf.oldestId = null;
        buf.newestId = null;
      }
    },
    // The server picks the boundary id; its fan-out reaches applyClearedState.
    clearBuffer(networkId: number | string, target: string) {
      socketSend({ type: 'clear-buffer', networkId, target, bufferId: idFor(networkId, target) });
    },
    unclearBuffer(networkId: number | string, target: string) {
      socketSend({ type: 'unclear-buffer', networkId, target, bufferId: idFor(networkId, target) });
    },
    // Nobody is at this client (useAttention). The divider drops to the read
    // pointer, so what lands from here on falls under it. The list keeps drawing
    // the one on screen (dividerHeldId) until a line lands for the new one.
    pauseReading() {
      const networks = useNetworksStore();
      const key = networks.activeKey;
      const buf = key ? this.buffers[key] : null;
      if (!key || !buf || buf.dividerAfterId == null) return;
      // Only one the list is drawing at dividerAfterId. Otherwise the held
      // one, if any, is still what is on screen.
      if (unreadDividerShown(key) === true) buf.dividerHeldId = buf.dividerAfterId;
      buf.dividerAfterId = buf.lastReadId || 0;
      setUnreadDividerShown(key, null);
    },
    // Someone is back (useAttention): lines that landed meanwhile are on screen
    // now, so mark them read as activate() does. The divider stays above them.
    resumeReading() {
      const networks = useNetworksStore();
      const key = networks.activeKey;
      const buf = key ? this.buffers[key] : null;
      if (!key || !buf) return;
      // Only a buffer whose lines are on screen. activeKey lingers on the
      // Settings route and the phone's member list; the system console draws its
      // own list and never registers as viewed.
      if (key !== SYSTEM_KEY && viewedBuffer() !== key) return;
      buf.unread = 0;
      buf.highlighted = 0;
      buf.highlightsCapped = false;
      // Same two exceptions as activate(): a detached slice's tail is history,
      // and an unseeded shell's tail is one stray line.
      if (buf.detached || buf.unseeded) return;
      const lastId = buf.messages[buf.messages.length - 1]?.id ?? 0;
      if (lastId <= buf.lastReadId) return;
      buf.lastReadId = lastId;
      markRead(buf.key, {
        bufferId: buf.id,
        networkId: buf.networkId,
        target: buf.target,
        messageId: lastId,
      });
    },
    // What leaving a buffer drops: the pinned divider, the counts, and a
    // detached slice. The read pointer is already current (pushLive).
    dropVisitState(key: string, opts: { keepCounts?: boolean } = {}) {
      // The pointer held back goes first (#1721): a read-state echo landing
      // before it would show the lines just read as unread.
      flushMarkRead();
      const prev = this.buffers[key];
      if (!prev) return;
      prev.dividerAfterId = null;
      prev.dividerHeldId = null;
      prev.openedAtUnread = false;
      if (!opts.keepCounts) {
        prev.unread = 0;
        prev.highlighted = 0;
        prev.highlightsCapped = false;
      }
      // A detached slice is not carried across switches; re-entry reseeds.
      if (prev.detached) this.clearDetached(prev.networkId, prev.target, { wipeMessages: true });
    },
    // Leave the active buffer for no other: the phone's buffer list (#1527).
    // Left active, it would keep marking new lines read with nobody looking.
    leaveActive() {
      const networks = useNetworksStore();
      const key = networks.activeKey;
      if (!key) return;
      // An open still waiting for its reply must not pull focus off the list.
      for (const id of pendingOpens.values()) clearTimeout(id);
      pendingOpens.clear();
      // The counts stay: what landed with nobody at the client is still unread.
      this.dropVisitState(key, { keepCounts: true });
      networks.clearActive();
    },
    // Marks the entered buffer read on focus-in, not on leaving the previous
    // one, so a tab close or lost socket still leaves it read.
    // False for a name no buffer is held for: one is never made here (see
    // ensureBuffer). activateWhenHere waits for one the server is about to announce.
    activate(networkId: number | string | null, target: string): boolean {
      const networks = useNetworksStore();
      // The buffer the name means (#327), in its own casing.
      const buf = this.findByTarget(networkId, target);
      if (!buf) return false;
      // Held: the buffer is there, and the view stays where it is.
      if (focusHeld) return true;
      const canonTarget = buf.target;
      const newKey = buf.key;
      const prevKey = networks.activeKey;
      // A newer navigation wins over an open still waiting for its reply
      // (/query bob, then a click elsewhere), which would pull focus back.
      if (prevKey !== newKey) {
        for (const id of pendingOpens.values()) clearTimeout(id);
        pendingOpens.clear();
      }
      if (prevKey && prevKey !== newKey) this.dropVisitState(prevKey);
      networks.setActive(newKey);
      // Snapshot the divider from lastReadId before it advances below; it stays
      // pinned for the visit.
      if (buf.dividerAfterId == null) {
        buf.dividerAfterId = buf.lastReadId || 0;
        buf.dividerHeldId = null;
        buf.openedAtUnread = false;
        // A new visit: what the list said about the last one doesn't hold.
        setUnreadDividerShown(newKey, null);
      }
      buf.unread = 0;
      buf.highlighted = 0;
      buf.highlightsCapped = false;
      // The optimistic bump keeps a fast re-activate from snapshotting a stale
      // divider before the server's echo lands. Skipped while detached (the
      // tail is history), unseeded (the tail is one stray line; hydration marks
      // read against the real tail), or with nobody at this client.
      if (!buf.detached && !buf.unseeded && isAttended()) {
        const lastMsg = buf.messages[buf.messages.length - 1];
        const lastId = lastMsg?.id ?? 0;
        if (lastId > buf.lastReadId) {
          buf.lastReadId = lastId;
          markRead(buf.key, {
            bufferId: buf.id,
            networkId,
            target: canonTarget,
            messageId: lastId,
          });
        }
      }
      // bufferNeedsHydration decides, so this path and the hydration reconciler
      // (useBufferHydration) agree on what needs a fetch.
      this.ensureHydrated(networkId, canonTarget);
      // A silent WHOIS probe so a DM's presence is current. Not for a `=nick`
      // DCC chat: the probe reaches MONITOR on the server, and would put a name
      // that is not a nick on the IRC wire.
      if (
        canonTarget &&
        !isChannelTarget(canonTarget) &&
        !canonTarget.startsWith(':') &&
        !isDccChatTarget(canonTarget)
      ) {
        socketSend({ type: 'probe-presence', networkId, nick: canonTarget });
      }
      return true;
    },
    // Focus a buffer the server is about to tell this client of (a DCC chat's
    // first notice, the echo of a `/msg` to someone new): now if it is here,
    // else when its first frame lands (claimPendingOpen).
    activateWhenHere(networkId: number | string, target: string): void {
      if (this.activate(networkId, target)) return;
      awaitOpen(networkId, target);
    },
    setTyping(
      networkId: number | string,
      target: string,
      nick: string,
      state: string,
      userhost: string | null = null,
    ) {
      if (!nick) return;
      // Existing buffers only: a typing tag (TAGMSG +typing) must never
      // materialize a DM buffer (#292). Matched case-insensitively (#289).
      const buf = this.findByTarget(networkId, target);
      // A closed buffer's timers went with it (dropBuffer).
      if (!buf) return;
      const bufKey = buf.key;
      clearTypingTimer(bufKey, nick);

      // Lowercased key, so case-variant tags from one peer share an entry; the
      // display nick is in the value.
      const canon = nick.toLowerCase();
      const duration = TYPING_DURATIONS[state];
      if (!duration) {
        // 'done' or an unrecognized +typing value: without the delete the entry
        // has no timer to expire it.
        delete buf.typing[canon];
        return;
      }
      buf.typing[canon] = { nick, state, expiresAt: Date.now() + duration, userhost };

      const timer = setTimeout(() => {
        const b = this.buffers[bufKey];
        if (b && b.typing[canon]) {
          delete b.typing[canon];
        }
        clearTypingTimer(bufKey, nick);
      }, duration);
      let timers = typingTimers.get(bufKey);
      if (!timers) typingTimers.set(bufKey, (timers = new Map()));
      timers.set(canon, timer);
    },
  },
});
