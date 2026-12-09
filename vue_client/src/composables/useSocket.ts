// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { getActivePinia } from 'pinia';
import type { Ref } from 'vue';
import { ref, onMounted, watch, effectScope } from 'vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore, resetNamesAsked, newestHeldId } from '../stores/buffers.js';
import { useAuthStore } from '../stores/auth.js';
import type { AccountRestrictions } from '../../../shared/accountRestrictions.js';
import { useSettingsStore } from '../stores/settings.js';
import { useThemesStore } from '../stores/themes.js';
import { AVATAR_SET_POINTER_KEY, useAvatarSetsStore } from '../stores/avatarSets.js';
import { THEME_POINTER_KEYS } from '../../../shared/themePresets.js';
import { WS_CLOSE_SESSION_REVOKED } from '../../../shared/wsCloseCodes.js';
import { primePreviews } from './useLinkPreview.js';
import { previewableEventTexts } from '../utils/previewEvents.js';
import { useConfigStore } from '../stores/config.js';
import { useHighlightRulesStore } from '../stores/highlightRules.js';
import { useAliasesStore } from '../stores/aliases.js';
import { useInputHistoryStore } from '../stores/inputHistory.js';
import { bufferClosed, applyBufferRenamed } from '../lib/bufferLifecycle.js';
import { useDraftStore, pendingReplyFrom } from '../stores/drafts.js';
import { useChanlistStore } from '../stores/chanlist.js';
import { usePinsStore } from '../stores/pins.js';
import { useFavoritesStore, type FavoriteEntry } from '../stores/favorites.js';
import { useCategoriesStore, type Category, type SectionFolds } from '../stores/categories.js';
import { useNicklistCollapseStore } from '../stores/nicklistCollapse.js';
import { useChannelNotifyStore } from '../stores/channelNotify.js';
import { useE2eChannelsStore } from '../stores/e2eChannels.js';
import { useFishTargetsStore } from '../stores/fishTargets.js';
import { useIgnoresStore } from '../stores/ignores.js';
import { useNickNotesStore } from '../stores/nickNotes.js';
import { useNickMetadataStore } from '../stores/nickMetadata.js';
import { useRelayBotsStore } from '../stores/relayBots.js';
import { useWhoisStore } from '../stores/whois.js';
import { useBookmarksStore } from '../stores/bookmarks.js';
import { useReactionsStore } from '../stores/reactions.js';
import { useRedactionsStore } from '../stores/redactions.js';
import { useThreadsStore } from '../stores/threads.js';
import { useDataExportStore } from '../stores/dataExport.js';
import { useDccStore } from '../stores/dcc.js';
import { useUploadsStore } from '../stores/uploads.js';
import { makeClientId } from '../utils/clientId.js';
import { useToastsStore } from '../stores/toasts.js';

// Live DCC-chat offer toasts, keyed by network + peer. Module-local rather than
// in a store for the same reason the toast action handlers are: this is
// transport bookkeeping, not state anything renders. An offer is sticky, so it
// needs an explicit way to be retired when the server says it is over.
const dccOfferToasts = new Map<string, number>();

function dccOfferKey(networkId: number, from: string): string {
  return `${networkId}::${from.toLowerCase()}`;
}

// ⚠ The offer toast is sticky, and normally the live `dcc-chat-offer-closed`
// event retires it. But that event can be missed: the tab's socket drops, or
// the server restarts, while an offer is pending — and then the toast outlives
// its offer, with an Accept button that now sends the peer a FRESH offer, a
// different act than the one it names. Every snapshot carries the offers still
// pending, so reconcile against it. (Deliberately dismiss-only: re-showing a
// pending offer here would re-pop a toast the user had already dismissed.)
function retireStaleDccOfferToasts(snapshot: any[]): void {
  const pending = new Set<string>();
  for (const net of snapshot || []) {
    for (const nick of net?.dccChatOffers ?? []) pending.add(dccOfferKey(net.networkId, nick));
  }
  for (const key of dccOfferToasts.keys()) {
    if (!pending.has(key)) dismissDccOfferToast(key);
  }
}

function dismissDccOfferToast(key: string): void {
  const id = dccOfferToasts.get(key);
  if (id === undefined) return;
  dccOfferToasts.delete(key);
  useToastsStore().dismiss(id);
}
import { downloadTextFile } from '../utils/download.js';
import { notifyForEvent, playSound, soundsWhileHidden } from './useHighlightNotifier.js';
import { startVisibleTabLock } from './useTabSiblings.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { seenEventCursor, setSeenEventCursor } from '../lib/seenEventCursor.js';

export interface AckResult {
  ok: boolean;
  error?: string;
  // What a request-shaped message answers with (get-mode-list's entries,
  // set-channel-modes' line count). Absent on a plain send's ACK.
  data?: unknown;
}

export interface SocketAPI {
  connected: Ref<boolean>;
  send(payload: Record<string, unknown>): boolean;
  reconnect(): void;
}

type AckResolver = (result: AckResult) => void;

let socket: WebSocket | null = null;
// Scopes the current socket's event listeners. Aborting it detaches all of
// them at once — used by resetSocket to strip handlers before closing so the
// 'close' reconnect arm can't fire.
let socketListeners: AbortController | null = null;
// Module-level singleton: the live WS link to the lurker service. Exported so
// read-only consumers (e.g. the sidebar status dot) can reflect it without
// calling useSocket() (which would re-register the connect lifecycle).
export const connected = ref(false);
// Whether this session has had a connection at all: what tells "Connecting…"
// from "Reconnecting…" (ConnectionBanner). The session's, not the page's, so
// resetSocket clears it.
export const everConnected = ref(false);
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
// Consecutive failed reconnect attempts, driving the backoff below. Deliberately
// NOT reset when a socket opens — only once one has survived RECONNECT_STABLE_MS,
// which the close handler decides. See that constant for why opening is too early
// to count as success.
let reconnectAttempts = 0;
// When the current socket opened, or null when there isn't one. Used to decide
// whether a connection lasted long enough to count as healthy.
let socketOpenedAt: number | null = null;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
// How long a socket must stay open before we treat it as a *successful*
// connection and reset the backoff.
//
// Resetting on `open` instead is the obvious version and it's wrong: it clears
// the backoff the instant the upgrade succeeds, before the connection has
// proved it can survive. Any accept-then-close pattern then retries forever at
// the base delay with no backoff at all — and the server's backpressure reaper
// is exactly such a pattern (accept → snapshot → drop → repeat), where each
// iteration costs the server a full synchronous snapshot.
//
// **This must exceed the server's `BACKPRESSURE_GRACE_MS` (30s), or it doesn't
// defend against the case it's named for.** That reaper can only fire after a
// full grace period of no progress, i.e. at least 30s after the socket opened —
// so a threshold below 30s classifies every backpressure drop as a healthy
// connection, resets the counter, and retries in ~1s. Which is the unthrottled
// loop. 60s keeps a comfortable margin; a normal session lasts hours, so the
// only connections this denies a fast retry to are ones that died young.
const RECONNECT_STABLE_MS = 60_000;
// How long to wait before the next reconnect: exponential 1s→30s with ±25%
// jitter, matching the iOS client's policy.
//
// The jitter is the load-bearing half. A flat interval (this was a hard 2s)
// means every tab the user has open — and on a hosted cell, every tab of every
// user on it — reconnects inside the same window after a restart, and each
// reconnect costs the server a full synchronous snapshot burst. That's a
// thundering herd aimed at a process that has just started and is least able to
// absorb it. Spreading the retries is what stops a routine deploy from looking
// like an outage.
function nextReconnectDelay(): number {
  const capped = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempts, RECONNECT_MAX_MS);
  return Math.round(capped * (0.75 + Math.random() * 0.5));
}
const openHandlers = new Set<() => void>();
// Outstanding send/action ACKs keyed by clientId. Resolver is called with
// { ok, error } when the server returns a send-result, on socket close, or on
// timeout — whichever fires first.
const pendingAcks = new Map<string, AckResolver>();
const ACK_TIMEOUT_MS = 8000;
// Highest event id this client has ever received in any buffer
// (lib/seenEventCursor.ts). Sent on reconnect as `?since=N` so the server can
// ship just the gap instead of re-issuing the whole last-50-per-buffer backlog.
// Per-buffer dedupe in buffers.pushLive handles any residual overlap if the gap
// is empty.

// Live IRC events, for a view that has to see its channel's rows even when the
// buffer's own list won't take them: a detached buffer drops live rows (the
// channel modal, #727). Only news — a replay of a row its buffer already had is
// not (applyEvent). Returns the unsubscribe.
const ircEventListeners = new Set<(event: any) => void>();
export function onIrcEvent(listener: (event: any) => void): () => void {
  ircEventListeners.add(listener);
  return () => ircEventListeners.delete(listener);
}

export function onSocketOpen(handler: () => void): () => void {
  openHandlers.add(handler);
  return () => openHandlers.delete(handler);
}

// If the tab has been hidden for more than this, ask the server for a fresh
// snapshot on return. This collapses a long queue of buffered live events
// (which would otherwise drip into the UI one frame at a time) into a single
// atomic backlog replace — i.e. the view "snaps" to current state.
const HIDDEN_RESNAPSHOT_MS = 30_000;
let hiddenSince: number | null = null;
let visibilityWired = false;

// How long a connection attempt may sit in CONNECTING before it is given up
// as a failed attempt. Without a bound, an attempt whose SYN went nowhere (the
// phone's network was cut while the page was backgrounded, a wifi↔cellular
// handover) waits out the browser's own handshake timeout — minutes — and while
// it does, open() and every reconnect pull-forward are no-ops, because they see
// a socket that is still CONNECTING. 10s is generous: a working link completes
// TCP + TLS + the upgrade in well under a second.
const CONNECT_TIMEOUT_MS = 10_000;
let connectTimer: ReturnType<typeof setTimeout> | null = null;
// Whether the current socket started connecting while the page was hidden.
// Such an attempt is suspect on return: the OS may have cut the page's network
// under it (Android does, a few seconds after an app leaves the screen).
let socketStartedHidden = false;
// Whether the current socket opened while the page was visible, and when the
// page last came back on screen with it not yet seen to close. Together they tell
// a socket the OS killed in the background apart from one the server dropped —
// see socketLostInBackground.
let socketOpenedVisible = false;
let socketReturnedAt: number | null = null;
// How long after a return a close still counts as the background's doing. A
// frozen page is handed the close the moment it thaws, but a socket whose reset
// never reached the page still claims OPEN, and is only found dead by the
// liveness probe the return may arm — so this must exceed
// LIVENESS_PROBE_TIMEOUT_MS. Past it, the socket survived the trip away and a
// close is the server's or the network's: a tab that was hidden once, hours
// ago, must not have every later drop excused from the backoff.
const BACKGROUND_LOSS_GRACE_MS = 15_000;
// The last socket that had opened was lost to the background, not the server.
// A return to the page then starts the reconnect afresh (see reconnectNow).
// An attempt that fails in front of the user ends that: from there the outage
// is the server's or the network's, and its backoff is kept.
let lastLossInBackground = false;

function pageHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden;
}

// Whether the current socket, closing now, was lost to the background rather
// than to the server. A mobile OS cuts a backgrounded page's network within
// seconds (Android resets every socket of an app ~6s after it leaves the
// screen), so a socket opened in front of the user and lost while they were
// away says nothing about the server. Only a socket that OPENED while visible
// qualifies: one opened in the background and dropped there (the backpressure
// reaper) is a failed attempt like any other.
function socketLostInBackground(): boolean {
  if (socketOpenedAt === null || !socketOpenedVisible) return false;
  if (pageHidden()) return true;
  return socketReturnedAt !== null && Date.now() - socketReturnedAt <= BACKGROUND_LOSS_GRACE_MS;
}

function clearConnectTimer(): void {
  if (connectTimer) {
    clearTimeout(connectTimer);
    connectTimer = null;
  }
}

// Zombie-socket liveness probe. Mobile OSes routinely kill a backgrounded (or
// flaky-network) WebSocket's TCP connection without telling the page —
// readyState still claims OPEN, so sends go into the void and the user sits on
// stale or wedged-loading buffers until the OS TCP timeout errors the socket,
// minutes later. Any request with a guaranteed reply (the resume snapshot,
// every 'history' fetch) doubles as a probe: a live server always produces
// SOME inbound traffic after it, so total silence for the whole window means
// the link is dead — force-close it, which trips the normal 'close' arm (fail
// pending ACKs + in-flight history, schedule reconnect, and the hydration
// reconciler refetches on the reconnect edge).
//
// 10s, not lower: the probe fires only on TOTAL inbound silence since the
// send (any frame counts), so the window's only job is to out-wait worst-case
// link latency on a quiet connection. A false positive costs one spurious
// reconnect cycle (self-healing — the reconnect path arms no probe and the
// server re-sends a snapshot on connect), but there's no reason to shave
// seconds off a detector whose true-positive alternative is a minutes-long
// TCP timeout.
const LIVENESS_PROBE_TIMEOUT_MS = 10_000;
let livenessProbeTimer: ReturnType<typeof setTimeout> | null = null;
// The probe in flight: the socket it was armed against, and whether anything
// has come in on it since. A flag the message listener sets, not two clock
// readings compared: a waking phone may step its clock back between the send
// and the reply, and a live socket must not read as silent for it.
let pendingProbe: { socket: WebSocket; answered: boolean } | null = null;

// Arm (or re-arm) the probe against the CURRENT socket. The callback captures
// the socket instance it measured and re-checks identity before acting: a
// probe armed against socket A must never close A's healthy replacement B
// when A dies mid-window and the reconnect brings B up before the timer fires
// (B can be OPEN with its first snapshot frame still in flight — and with
// backoff the first retry can land in well under a second). The
// close handler also clears the timer outright, so identity is a second
// fence, not the only one.
//
// `fresh` is a return to the page, which starts the window over: time the page
// spent hidden or frozen is not the socket's silence, and an old probe's
// deadline may be overdue the moment the page thaws, before its queued reply
// has been handed over.
function armLivenessProbe(fresh = false): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  // Otherwise a probe still unanswered on this socket keeps its deadline.
  // Starting over for each later request would let one history fetch after
  // another push the verdict on a dead socket out, past the grace that reads
  // its loss as the background's.
  if (!fresh && livenessProbeTimer && pendingProbe?.socket === socket && !pendingProbe.answered) {
    return;
  }
  const probe = { socket, answered: false };
  pendingProbe = probe;
  if (livenessProbeTimer) clearTimeout(livenessProbeTimer);
  livenessProbeTimer = setTimeout(() => {
    livenessProbeTimer = null;
    if (pendingProbe === probe) pendingProbe = null;
    // No verdict from a hidden page. A thawing one runs its overdue timers
    // before it is told it is visible, and before the frames queued for it are
    // delivered; the return that follows asks again.
    if (pageHidden()) return;
    if (socket === probe.socket && socket.readyState === WebSocket.OPEN && !probe.answered) {
      abandonDeadSocket();
    }
  }, LIVENESS_PROBE_TIMEOUT_MS);
}

// Drop the current socket and everything tied to it, without waiting for it to
// close. Its listeners are detached first, so a late 'close' (the browser keeps a
// socket on a dead link in CLOSING for tens of seconds) can't run against a
// replacement. Shared by the close handler, the liveness probe and open(), so
// they can't drift apart. Returns what the close handler decides a reconnect by.
function retireSocket(closeSocket = true): { lostInBackground: boolean; livedMs: number } {
  const lostInBackground = socketLostInBackground();
  const livedMs = socketOpenedAt === null ? 0 : Date.now() - socketOpenedAt;
  if (socketOpenedAt !== null) lastLossInBackground = lostInBackground;
  else if (!pageHidden()) lastLossInBackground = false;
  socketOpenedAt = null;
  socketListeners?.abort();
  socketListeners = null;
  if (closeSocket) {
    try {
      socket?.close();
    } catch (_) {
      /* ignore */
    }
  }
  socket = null;
  connected.value = false;
  clearConnectTimer();
  // A probe armed against the socket being retired must not outlive it.
  if (livenessProbeTimer) {
    clearTimeout(livenessProbeTimer);
    livenessProbeTimer = null;
  }
  pendingProbe = null;
  // Anything we were waiting on is gone with the socket. Settle every pending ACK
  // as a disconnect so callers can surface the failure now instead of waiting out
  // the timeout.
  failAllPendingAcks('disconnected');
  // Same for in-flight history fetches: their responses died with the socket, and
  // the per-buffer loadingHistory guards would otherwise wedge every future fetch
  // for those buffers. Clearing here also makes the buffers eligible again for the
  // hydration reconciler's reconnect refetch.
  try {
    useBuffersStore().failInFlightHistory();
  } catch (_) {
    /* store not yet initialized; nothing in flight */
  }
  return { lostInBackground, livedMs };
}

// The probe found the link dead. Don't wait for the closing handshake: a dead
// link never answers it, so the reconnect would be held back for as long as the
// browser keeps the socket in CLOSING. Retire the socket and schedule the
// reconnect here, as the close handler would.
function abandonDeadSocket(): void {
  const loss = retireSocket();
  if (useAuthStore().user) scheduleReconnect(loss);
}

// Count the socket just lost and schedule its replacement. One place for the
// close handler and the probe, so the backoff rules are the same however the
// loss was found.
type SocketLoss = { lostInBackground: boolean; livedMs: number };
function scheduleReconnect(loss: SocketLoss): void {
  countLoss(loss);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  // Lost in the background and the page is visible again: the close is only
  // being delivered now because the page was frozen. The user is looking at
  // it, so reconnect at once rather than after the base delay. The handle is
  // dropped as the timer fires: reconnectNow reads a held handle as a
  // reconnect still wanted.
  reconnectTimer = setTimeout(
    () => {
      reconnectTimer = null;
      open();
    },
    loss.lostInBackground && !pageHidden() ? 0 : nextReconnectDelay(),
  );
}

// What a lost socket does to the backoff.
function countLoss({ lostInBackground, livedMs }: SocketLoss): void {
  // A socket that lived a while proves the server is healthy and this was an
  // ordinary drop — start over at the base delay. One that died young counts
  // as a failed attempt and escalates. Decided BEFORE scheduling, since the
  // delay is computed from the count.
  // ...unless it was lost to the background (socketLostInBackground). Counting
  // that as a failure is what made a user who switches apps often wait out a
  // backoff that had climbed to 30s while they looked at the screen.
  reconnectAttempts =
    livedMs >= RECONNECT_STABLE_MS || lostInBackground ? 0 : reconnectAttempts + 1;
}

function wsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const base = `${proto}://${window.location.host}/ws`;
  const since = seenEventCursor();
  return since > 0 ? `${base}?since=${since}` : base;
}

function trackSeenId(eventId: unknown): void {
  if (typeof eventId === 'number' && eventId > seenEventCursor()) {
    setSeenEventCursor(eventId);
  }
}

// Whether a live event is news, so its side effects (a member list or topic
// change, a speaker) apply — and whether its row went in. A detached buffer
// (the user is reading a history slice) keeps its rows out but is still told
// the news; only a replay is not (buffers.pushLive). Gating on pushMessage's
// boolean conflated the two and froze a detached channel's nicklist and topic.
function takeLive(
  buffers: ReturnType<typeof useBuffersStore>,
  event: any,
): { news: boolean; shown: boolean } {
  const outcome = buffers.pushLive(event);
  return { news: outcome === 'shown' || outcome === 'detached', shown: outcome === 'shown' };
}

// Returns whether the event was news: the onIrcEvent listeners hear only that.
// Every branch that puts a row in goes through take(), so a row its buffer
// already had is never news (takeLive); an event without a row (ephemeral
// state) always is.
function applyEvent(event: any): boolean {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  let news = true;
  const take = (e: any = event) => {
    const outcome = takeLive(buffers, e);
    news = outcome.news;
    return outcome;
  };

  switch (event.type) {
    case 'state':
      networks.applyState(event);
      break;
    case 'message':
    case 'action': {
      // Not news on a replay (takeLive): replaying would re-seed speakers with
      // stale times. Unread/highlight counts come from the server's read-state
      // broadcast (fired after every countable event), so we don't increment
      // them here.
      const { news, shown } = take();
      if (!news) break;
      // A reply joins its thread wherever that's on screen, and its first line's
      // chip counts it (stores/threads, #1225).
      const inPanel = !!event.replyTo?.root && useThreadsStore().applyLive(event);
      // A live message is the one case where growth is expected and harmless: it lands at the
      // bottom, where the list's existing stick-to-bottom logic follows it down. Only for a row
      // that went in — a detached buffer draws it when it reattaches, and primes it then — or
      // a reply the open thread panel just drew, whatever the buffer's list did with it.
      if (shown || inPanel) primeEventPreviews([event]);
      // Speakers feeds tab-complete and the nick-picker. Our own messages
      // would just clutter our own suggestions, so they don't count as
      // "people who recently spoke here."
      if (event.nick && !event.self) {
        buffers.recordSpeaker(
          event.networkId,
          event.target,
          event.nick,
          Date.parse(event.time) || Date.now(),
        );
      }
      // Skipped on dedupe (above), so replayed events from a resume gap
      // can't re-fire a toast or sound for highlights we've already seen.
      notifyForEvent(event);
      break;
    }
    case 'notice':
      if (!take().news) break;
      if (event.replyTo?.root) useThreadsStore().applyLive(event);
      notifyForEvent(event);
      break;
    // For events that carry an id AND mutate buffer state (member list,
    // topic): on a replay the mutation would re-apply stale state (e.g. revert
    // the topic) — skip it. A detached buffer still takes it (takeLive).
    // The same goes for a row fetched after the fact (`event.replay`, a
    // history fill): news as a row, old as state. The server moves nothing for
    // one either; the rejoin's NAMES and 332 already said where things stand.
    case 'join':
      if (!take().news || event.replay) break;
      buffers.addMember(event.networkId, event.target, event.nick);
      break;
    case 'part':
    case 'quit':
      if (!take().news || event.replay) break;
      buffers.removeMember(event.networkId, event.target, event.nick);
      break;
    case 'kick':
      if (!take().news) break;
      if (!event.replay) buffers.removeMember(event.networkId, event.target, event.kicked);
      // Only a kick of US notifies, and the server already decided that — this
      // call is gated on `event.notify` like every other one, so a kick of
      // someone else falls straight back out (#968). Behind the dedupe, so a
      // resume gap can't re-toast a kick we've already been told about.
      notifyForEvent(event);
      break;
    case 'nick':
      if (!take().news || event.replay) break;
      buffers.renameMember(event.networkId, event.target, event.nick, event.newNick);
      break;
    case 'own-nick':
      networks.applyOwnNick(event);
      break;
    case 'topic':
      if (!take().news || event.replay) break;
      buffers.setTopic(event.networkId, event.target, event.text, {
        setBy: event.nick,
        setAt: event.time,
      });
      break;
    case 'channel-topic':
      buffers.setTopic(
        event.networkId,
        event.target,
        event.topic,
        'setBy' in event ? { setBy: event.setBy, setAt: event.setAt } : undefined,
      );
      break;
    case 'mode':
      take();
      break;
    case 'channel-modes':
      buffers.setChannelModes(event.networkId, event.target, event.modes, {
        modeParams: event.modeParams,
        createdAt: event.createdAt,
      });
      break;
    case 'mode-spec':
      networks.applyModeSpec(event);
      break;
    case 'casemapping':
      networks.applyCasemapping(event);
      break;
    case 'react-support':
      networks.applyReactSupport(event);
      break;
    case 'line-budget':
      networks.applyLineBudget(event);
      break;
    case 'lag':
      networks.applyLag(event);
      break;
    case 'send-pending':
      networks.applySendPending(event);
      break;
    case 'send-pending-done':
      networks.applySendPendingDone(event);
      break;
    case 'usermode':
      networks.applyUserMode(event);
      break;
    case 'away-state':
      networks.applyAwayState(event);
      break;
    // Render only. The nicklist patch rides the `member-update` the server
    // sends alongside this — patching here too would double the work and, since
    // the raw event carries '' for a half the server chose to keep unchanged,
    // would briefly write the wrong value before member-update corrected it.
    case 'chghost':
      take();
      break;
    case 'names':
      // Provisional while an engine re-attach has not heard the channel's
      // NAMES yet (#863): keep the list already held, see setMembers.
      buffers.setMembers(event.networkId, event.target, event.members, {
        provisional: !!event.membersPending,
      });
      break;
    // Incremental nicklist patch — not persisted, so no pushMessage/dedupe.
    case 'member-update':
      buffers.updateMember(event.networkId, event.target, event.member?.nick, event.member);
      break;
    // IRCv3 metadata (#607): a nick's whole record (null forgets it), or a
    // channel's. State, not history: neither is persisted or rendered as a row.
    case 'user-metadata':
      networks.applyUserMetadata(event.networkId, event.nick, event.values ?? null);
      break;
    case 'channel-metadata':
      buffers.setChannelMetadata(event.networkId, event.target, event.values);
      break;
    case 'peer-account':
      networks.applyPeerAccount(
        event.networkId,
        event.nick,
        typeof event.account === 'string' ? event.account : null,
      );
      break;
    case 'channel-joined':
      buffers.ensure(event.networkId, event.target);
      buffers.setJoined(event.networkId, event.target, true);
      // A pending join (from the channel list or a typed /join) waits for this
      // confirmation before focusing the buffer (#260) — activate it now. No-op
      // for joins that weren't pending (e.g. reconnect rejoins).
      buffers.confirmPendingJoin(event.networkId, event.target);
      break;
    case 'join-error':
      // The server refused the join (invite-only, banned, needs registered
      // nick, …). The buffer was never opened, so just cancel the pending
      // activation and surface the reason as a toast on the channel (#260).
      buffers.cancelPendingJoin(event.networkId, event.target);
      useToastsStore().push({
        kind: 'warn',
        title: `Couldn’t join ${event.target}`,
        body: event.text || 'The server refused the join.',
        networkId: event.networkId,
        target: event.target,
        ttlMs: 6000,
      });
      break;
    case 'invite': {
      // Two shapes share this type (#261). A persisted channel line ("X invited
      // Y", target = the channel) renders inline like a join/kick. The inbound
      // "you've been invited" event is ephemeral, targets the server
      // pseudo-buffer, and carries channel/from — surface it as an actionable
      // toast with a one-click Join. The durable record for the latter lives in
      // the system buffer (logged server-side), so the long TTL is just a
      // convenience window, not the only chance to act.
      if (isChannelTarget(event.target as string)) {
        take();
        break;
      }
      const channel = event.channel as string;
      const from = event.from as string;
      useToastsStore().push({
        kind: 'notify',
        title: `Invitation to ${channel}`,
        body: `${from} invited you`,
        ttlMs: 15000,
        action: { label: 'Join', onClick: () => buffers.joinOrActivate(event.networkId, channel) },
      });
      break;
    }
    // Someone tried to message us and our caller ID (+g) discarded it (#206).
    // The invite's shape: ephemeral, read from `from`, with the system buffer
    // keeping the record. Not sticky — nothing waits on an answer, the message
    // is already gone — and Accept only lets the NEXT one through.
    case 'callerid-blocked': {
      const from = String(event.from ?? '');
      if (!from) break;
      const networkId = event.networkId as number;
      useToastsStore().push({
        kind: 'notify',
        title: `${from} tried to message you`,
        body: 'Caller ID blocked it. Accept to let their next message through.',
        networkId,
        ttlMs: 15000,
        action: {
          label: 'Accept',
          tone: 'good',
          onClick: () => socketSend({ type: 'raw', networkId, line: `ACCEPT ${from}` }),
        },
      });
      break;
    }
    // A peer wants to open a DCC chat. Same shape as the invite above —
    // ephemeral, server-pseudo-buffer target, read from `from` — but STICKY
    // (ttlMs 0): an invite you miss can be re-requested and the channel isn't
    // going anywhere, whereas a chat offer is one peer waiting on an answer,
    // and the window is finite. Dismissing is a real "no".
    //
    // Safe to make sticky only because the server broadcasts the offer's
    // lifecycle: accepted, declined, expired or torn down all send
    // `dcc-chat-offer-closed`, which retires the toast below. Otherwise the
    // Accept button would outlive the offer and quietly become "send THEM a
    // fresh offer", which is a different act than the one it names.
    case 'dcc-chat-offer': {
      const from = String(event.from ?? '');
      if (!from) break;
      const networkId = event.networkId as number;
      const toasts = useToastsStore();
      const key = dccOfferKey(networkId, from);
      dismissDccOfferToast(key);
      dccOfferToasts.set(
        key,
        toasts.push({
          kind: 'notify',
          // A secure (TLS) chat says so: it is what the peer asked for (#1157).
          title: `${event.secure ? 'Secure DCC chat' : 'DCC chat'} from ${from}`,
          body: event.passive
            ? `${from} wants to chat directly (they're firewalled, so this server listens)`
            : `${from} wants to chat directly`,
          ttlMs: 0,
          // The same three answers as a file offer (#1085). Later only puts
          // the toast away; `/dcc chat <nick>` still accepts the offer.
          dismissible: false,
          actions: [
            {
              label: 'Accept',
              tone: 'good',
              onClick: () => {
                dccOfferToasts.delete(key);
                // ⚠ Accepting what the toast SHOWED. A peer can replace a
                // pending SCHAT with a plain CHAT before the new event reaches
                // this tab; asking for `secure` makes the server refuse rather
                // than open in the clear the chat this toast called secure.
                void useDccStore()
                  .openChat(networkId, from, false, !!event.secure)
                  .then(() => buffers.activate(networkId, `=${from}`))
                  .catch(() => {});
              },
            },
            {
              label: 'Decline',
              tone: 'bad',
              onClick: () => {
                dccOfferToasts.delete(key);
                void useDccStore()
                  .closeChat(networkId, from)
                  .catch(() => {});
              },
            },
            {
              label: 'Later',
              tone: 'muted',
              onClick: () => dccOfferToasts.delete(key),
            },
          ],
        }),
      );
      break;
    }
    case 'dcc-chat-state': {
      const from = String(event.from ?? '');
      if (from) networks.applyDccChatState(event.networkId, from, !!event.live, !!event.secure);
      break;
    }
    case 'dcc-chat-offer-closed': {
      const from = String(event.from ?? '');
      if (from) dismissDccOfferToast(dccOfferKey(event.networkId as number, from));
      break;
    }
    case 'channel-parted':
      // Keep the buffer around so the user can still scroll history; just
      // mark it un-joined so it renders dimmed in the buffer list. /close
      // (or the server's buffer-closed broadcast) is what actually drops it.
      //
      // Resolve, never materialize: a 470-forward evicts a channel we never
      // had open (evictChannel announces the part for the forwarded-from
      // name), and setMembers' ensureBuffer would otherwise conjure a dead,
      // empty buffer for a channel we were never in.
      if (buffers.findByTarget(event.networkId, event.target)) {
        buffers.setJoined(event.networkId, event.target, false);
        buffers.clearMembers(event.networkId, event.target);
      }
      // Whether or not a buffer exists, this part is definitive: no join is
      // landing under this name (the forward case) — stop the pending-join
      // timer so its "no response" toast can't fire for a join that WAS
      // answered, just under a different name.
      buffers.cancelPendingJoin(event.networkId, event.target);
      break;
    case 'typing':
      buffers.setTyping(
        event.networkId,
        event.target,
        event.nick,
        event.state,
        event.userhost ?? null,
      );
      break;
    case 'peer-presence': {
      // Capture the prior known state BEFORE applying the update — the
      // came-online toast must fire only on a transition we actually witnessed.
      const prevPeerState =
        networks.states[event.networkId]?.peerPresence?.[String(event.nick).toLowerCase()]?.state ??
        null;
      networks.applyPeerPresence(event.networkId, event.nick, {
        state: event.state,
        stateAt: event.stateAt,
        awayMessage: event.awayMessage,
      });
      // Came-online notification for FRIENDS (favorited DMs): only on a real
      // offline→online transition. The server also reports current state on
      // the MONITOR seed and whenever a nick is freshly added to the watch,
      // so keying purely off `state === 'online'` would fire when you add an
      // already-online friend or on a first connect.
      //
      // The toast only when the tab is visible — the hidden case is the
      // server-side push's job (wsHub.maybePushFavoriteOnline). A hidden tab
      // no push reaches gets the sound when asked to, as in notifyForEvent.
      if (
        event.state === 'online' &&
        prevPeerState === 'offline' &&
        typeof document !== 'undefined'
      ) {
        const nick = String(event.nick);
        const settings = useSettingsStore();
        if (
          useFavoritesStore().isFavorite(event.networkId, nick) &&
          settings.effective('notifications.friend_online.enabled')
        ) {
          const hidden = document.hidden;
          if (!hidden) {
            useToastsStore().push({
              kind: 'notify',
              title: `${nick} came online`,
              body: '',
              networkId: event.networkId,
              // The normalized string, not the raw payload field — click-routing
              // downstream shouldn't meet whatever type the wire happened to carry.
              target: nick,
            });
          }
          // Optional sound, same enable/choice/volume model as the DM/highlight/
          // always-notify toasts (shared playSound helper).
          if (settings.effective('notifications.friend_online.sound.enabled')) {
            const play = () =>
              playSound(
                (settings.effective('notifications.friend_online.sound.choice') as string) ||
                  'knock',
                settings.effective('notifications.friend_online.sound.volume'),
              );
            if (hidden) {
              const key = `${event.networkId}:${nick}:${event.stateAt ?? ''}:friend_online`;
              void soundsWhileHidden(key).then((ok) => ok && play());
            } else play();
          }
        }
      }
      break;
    }
    case 'system': {
      // App-scoped system-buffer line. It now arrives as a normal buffer event
      // (the system buffer rides the unified backlog/irc/history path, #355), so
      // it just appends like any other — keyed to :system: by its null networkId.
      take();
      break;
    }
    case 'dcc':
      // A stored DCC status line (#1085), in the peer's DM: it opens that DM
      // like a PM would, and never notifies (the offer's toast does).
      take();
      break;
    case 'e2e': // RPE2E status line (#382) — same routing as a server notice.
    case 'ctcp': // CTCP request/reply/echo status line (#263) — same routing.
    case 'motd':
    case 'error': {
      const decorated = { ...event, target: event.target || `:server:${event.networkId}` };
      const { news } = take(decorated);
      // An unrecognized slash command (forwarded as raw IRC) only fails once
      // the server 421s, and that lands in the server buffer — invisible if
      // you typed in a channel. When the server knows which buffer that was
      // it says the error there and sends no line here (#816); this toast is
      // for when it doesn't: a DCC chat, a connect command, a buffer since
      // closed. Gated on `news` so a resume-gap replay of the same error
      // can't re-fire it (same guard the message path uses).
      if (news && event.unknownCommand) {
        useToastsStore().push({
          kind: 'warn',
          title: 'Unknown command',
          body: event.unknownCommand,
          networkId: event.networkId,
          target: decorated.target,
          ttlMs: 6000,
        });
      }
      break;
    }
    case 'whois_result': {
      const whois = useWhoisStore();
      whois.applyResult(event.networkId, event.whois || {});
      break;
    }
    case 'chanlist-start': {
      const chanlist = useChanlistStore();
      chanlist.applyStart(event.networkId);
      break;
    }
    case 'chanlist-progress': {
      const chanlist = useChanlistStore();
      chanlist.applyProgress(event.networkId, event.total);
      break;
    }
    case 'chanlist-end': {
      const chanlist = useChanlistStore();
      chanlist.applyEnd(event.networkId, event.total);
      // Re-run the current search so the just-cached rows replace whatever
      // was on screen. The modal listens for inProgress=false and triggers
      // its own refresh; rather than couple the two paths, we let the modal
      // own the resync since it knows the current filter + scroll position.
      break;
    }
  }
  return news;
}

// Kick off preview resolution for a batch of incoming events.
//
// ⚠ This is the ONLY place previews are requested. Rendering a row never triggers a fetch —
// see the header of composables/useLinkPreview. Priming here is what gives scrollback the
// Slack/Discord property: by the time a history page's rows are rendered their previews are
// usually already known, so the rows are laid out correctly on first paint instead of growing
// under the reader a moment later.
//
// Fire-and-forget by design. A history page must not wait on the internet before it can be
// read, and nothing here can fail in a way a reader should hear about.
function primeEventPreviews(
  events: unknown,
  fallbackNetworkId?: number | string | null,
  fallbackTarget?: string | null,
): void {
  if (!Array.isArray(events) || events.length === 0) return;
  // ANDed with the instance feature flag, matching MessageAttachments — priming a URL the
  // server has no route for would be a guaranteed 404 per batch.
  const config = useConfigStore();
  if (!config.linkPreviews) return;
  const settings = useSettingsStore();
  const toggles = {
    inlineMedia: settings.effective('chat.inline_media.enabled') === true,
    linkPreviews: settings.effective('chat.link_previews.enabled') === true,
  };
  if (!toggles.inlineMedia && !toggles.linkPreviews) return;
  primePreviews(previewableEventTexts(events, fallbackNetworkId, fallbackTarget), toggles);
}

let previewTogglesWired = false;

/**
 * Owns the preview-toggle watcher, so no component does.
 *
 * ⚠⚠ DETACHED, and that is the entire point (#693). `watch` registers with whatever effect scope
 * is ACTIVE when it runs — and `wirePreviewToggles` is called from `useSocket`'s `onMounted`,
 * which runs with the calling component's instance current. So the watcher was adopted by
 * whichever route mounted first, and stopped when that route unmounted; the `previewTogglesWired`
 * latch below then guaranteed it was never rebuilt. Declaring the watcher at module level did NOT
 * fix that, because declaration site is not ownership.
 *
 * Created here rather than inside the function so it exists before any component does, and
 * detached so it is never collected into a parent scope even if that changes.
 */
let previewToggleScope = effectScope(true);

/**
 * Re-prime what is ALREADY in the store when a preview setting is switched on.
 *
 * ⚠⚠ Wired once and owned by a module-level scope, deliberately — this lived in `MessageList` and
 * could not fire for the path almost everyone uses. Settings is a separate route with no
 * `KeepAlive`, so opening it destroys the chat view; a watcher owned by that view goes with it,
 * and coming back mounts a fresh one with no `immediate`, which therefore never observes the
 * flip. Nor does the remount re-ingest anything, because the buffer already has messages. The net
 * effect was that turning the setting on in the settings UI left every existing message without a
 * preview, forever — the exact outcome the watcher was written to prevent. It only ever worked
 * via `/set` and cross-device sync, which is why it survived QA.
 *
 * Every loaded buffer, not just the active one: `MessageList` is not keyed per buffer, so
 * priming only what happens to be on screen left every other buffer blank for the session.
 *
 * Still called lazily rather than at module load: it reads Pinia stores, which do not exist until
 * the app has installed Pinia.
 */
function wirePreviewToggles(): void {
  if (previewTogglesWired) return;
  previewTogglesWired = true;
  previewToggleScope.run(() => {
    const config = useConfigStore();
    const settings = useSettingsStore();
    watch(
      () => [
        config.linkPreviews && settings.effective('chat.inline_media.enabled') === true,
        config.linkPreviews && settings.effective('chat.link_previews.enabled') === true,
      ],
      ([inlineMedia, linkPreviews], previous) => {
        // Only on a flip TO enabled. Turning one off needs no work: the rows stop rendering.
        const gained = (inlineMedia && !previous?.[0]) || (linkPreviews && !previous?.[1]);
        if (!gained) return;
        const buffers = useBuffersStore();
        for (const buf of Object.values(buffers.buffers)) {
          primeEventPreviews(buf.messages, buf.networkId, buf.target);
        }
        // The open thread panel's lines, which needn't be in the buffer's loaded slice.
        const view = useThreadsStore().view;
        if (view) {
          primeEventPreviews(
            [...(view.root ? [view.root] : []), ...view.replies],
            view.networkId,
            view.target,
          );
        }
      },
    );
  });
}

/**
 * Test-only: tear the watcher down so a suite can re-wire it from a known state.
 * A stopped scope cannot be re-run, so this mints a fresh one rather than reusing it.
 */
export function resetPreviewToggleWiring(): void {
  previewToggleScope.stop();
  previewToggleScope = effectScope(true);
  previewTogglesWired = false;
}

function applySnapshot(snapshot: any[], globalIgnores: any[] = []): void {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  const pins = usePinsStore();
  const nicklistCollapse = useNicklistCollapseStore();
  const channelNotify = useChannelNotifyStore();
  const ignores = useIgnoresStore();
  const nickNotes = useNickNotesStore();
  const relayBots = useRelayBotsStore();
  networks.applySnapshot(snapshot);
  pins.applySnapshot(snapshot);
  nicklistCollapse.applySnapshot(snapshot);
  channelNotify.applySnapshot(snapshot);
  useE2eChannelsStore().applySnapshot(snapshot);
  useFishTargetsStore().applySnapshot(snapshot);
  ignores.applySnapshot(snapshot, globalIgnores);
  nickNotes.applySnapshot(snapshot);
  useNickMetadataStore().applySnapshot(snapshot);
  relayBots.applySnapshot(snapshot);
  retireStaleDccOfferToasts(snapshot);
  // Highlight rules aren't in the snapshot; load them now so client-side
  // render-time highlight evaluation (#349) works app-wide, not just after the
  // settings pane has been opened.
  useHighlightRulesStore()
    .fetchAll()
    .catch(() => {
      /* ignore — server stamp (m.matched) still drives highlighting */
    });
  // Command aliases (#276) aren't in the snapshot either, and the composer
  // needs them before the first line is typed. Every (re)connect, since an
  // aliases-changed frame sent while this device was away never arrived.
  useAliasesStore().load();
  // Uploaded avatar sets (#607): same reasoning.
  useAvatarSetsStore()
    .fetchAll()
    .catch(() => {
      /* ignore — the last successful fetch keeps rendering */
    });
  for (const net of snapshot) {
    for (const ch of net.channels) {
      // Snapshot members are already { nick, modes } objects from the server.
      // Tolerate the legacy plain-string shape in case an old snapshot is in flight.
      const normalized = ch.members.map((m: any) =>
        typeof m === 'string'
          ? { nick: m, modes: [], away: false }
          : { nick: m.nick, modes: m.modes || [], away: !!m.away },
      );
      buffers.setMembers(net.networkId, ch.name, normalized, {
        provisional: !!ch.membersPending,
      });
      buffers.setTopic(net.networkId, ch.name, ch.topic, {
        setBy: ch.topicSetBy,
        setAt: ch.topicSetAt,
      });
      buffers.setChannelModes(net.networkId, ch.name, ch.modes || '', {
        modeParams: ch.modeParams,
        createdAt: ch.createdAt,
      });
      // Absent from a server that predates metadata (#607): an empty record.
      buffers.setChannelMetadata(net.networkId, ch.name, ch.metadata);
    }
  }
}

function applyBacklog(payload: any): void {
  const buffers = useBuffersStore();
  buffers.replaceBacklog(
    payload.networkId,
    payload.target,
    payload.events,
    payload.speakers,
    {
      lastReadId: payload.lastReadId,
      unread: payload.unread,
      highlights: payload.highlights,
      highlightsCapped: payload.highlightsCapped,
      clearedBeforeId: payload.clearedBeforeId,
      clearedAt: payload.clearedAt,
    },
    payload.joined,
    // reset: the resume gap overflowed the server cap, so `events` is a fresh
    // latest slice meant to replace the buffer rather than gap-fill onto it.
    // bufferId: the burst doubles as the id directory (§5.2) — this is where
    // the client learns each buffer's stable id.
    { reset: !!payload.reset, hasMoreOlder: payload.hasMoreOlder, bufferId: payload.bufferId },
  );
  if (payload.inputHistory) seedInputHistory(payload);
}

// A buffer's up-arrow recall, with the reply each entry was sent as, where the
// frame says (inputHistoryReplies rides beside inputHistory, index for index).
function seedInputHistory(payload: any): void {
  const replies = Array.isArray(payload.inputHistoryReplies)
    ? payload.inputHistoryReplies.map((r: any) =>
        pendingReplyFrom(r, payload.networkId, payload.target),
      )
    : undefined;
  useInputHistoryStore().seed(payload.networkId, payload.target, payload.inputHistory, replies);
}

function handleMessage(raw: string): void {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (_) {
    return;
  }

  if (payload.kind === 'snapshot') {
    applySnapshot(payload.networks, payload.globalIgnores || []);
    // An export that was building when the socket dropped: how it ended.
    void useDataExportStore().resync();
    // Saved themes: the only live refresh is the themes-changed frame, which a
    // disconnected device never received, so every (re)connect restates them.
    // On the snapshot itself since #1464; an older server sends none and gets
    // the GET it always did. BEFORE the settings below: a pointer there at a
    // theme this tab has not heard of would render as built-in Dark meanwhile.
    const themes = useThemesStore();
    if (Array.isArray(payload.themes)) themes.hydrate(payload.themes);
    else {
      themes.fetchAll().catch(() => {
        /* ignore — the bootstrap list (or the last successful fetch) keeps rendering */
      });
    }
    // #1464: the user's settings as stored, so one changed on another device
    // while this one was disconnected lands on reconnect. Only when present: an
    // older server sends none, and absence is not "no overrides". A session
    // whose boot fetch failed has nothing loaded to refresh, so it asks again
    // instead (the store ignores the snapshot until then).
    const settings = useSettingsStore();
    const stored = payload.settings;
    if (!settings.loaded) settings.fetchAll().catch(() => {});
    else if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      settings.applySnapshot(stored);
    }
    // #650: a file over one chunk is sent in chunks. Absent on an older server.
    useUploadsStore().chunkBytes =
      typeof payload.uploadChunkBytes === 'number' ? payload.uploadChunkBytes : null;
    // #1131: the instance ceiling, the bound on the user's own cap setting.
    useUploadsStore().ceilingBytes =
      typeof payload.uploadCeilingBytes === 'number' ? payload.uploadCeilingBytes : null;
    // #527: the instance's Jitsi server for /jitsi. Absent on an older server.
    useConfigStore().jitsiUrl = typeof payload.jitsiUrl === 'string' ? payload.jitsiUrl : null;
    // DCC: whether the account has transfers or files to show the button for,
    // and what changed while the socket was down.
    void useDccStore().resync();
    // Fresh connect ships channel/DM buffers as empty shells (no message rows),
    // so their ids never advance our cursor. The server hands us the current
    // global max here as our "caught up to now" mark, so the next reconnect's
    // ?since pulls only genuinely-new events rather than re-gap-filling history
    // the shells intentionally omitted. Present on fresh connects only.
    if (typeof payload.cursor === 'number') trackSeenId(payload.cursor);
    // Saves made elsewhere while we were away are replayed by no frame — the
    // backlogs that follow reconcile the id set row by row, but the loaded
    // bookmarks LIST would stay as it was before the gap. Re-arm it so the next
    // modal open refetches. This is what the departed `bookmark-ids-snapshot`
    // used to do as a side effect of overwriting the store.
    useBookmarksStore().markListStale();
    // No cursor = a resume: our loaded lines stayed, but reaction changes to
    // them while we were away weren't sent to us. Ask. (A fresh connect holds
    // no lines yet, and each backlog that follows carries its own reactions.)
    if (typeof payload.cursor !== 'number') useReactionsStore().resync();
    return;
  }
  if (payload.kind === 'backlog') {
    // The `?since` resume cursor tracks the `messages` id space only. The system
    // buffer (networkId null) has its own id sequence, so its ids must NOT feed
    // the cursor — it's delivered fresh every connect instead (#355).
    if (payload.networkId != null && Array.isArray(payload.events)) {
      for (const e of payload.events) trackSeenId(e?.id);
    }
    useBookmarksStore().noteFromEvents(payload.events, payload.networkId);
    useReactionsStore().noteFromEvents(payload.events, payload.networkId);
    useRedactionsStore().noteFromEvents(payload.events, payload.networkId);
    primeEventPreviews(payload.events, payload.networkId, payload.target);
    // A gap-fill's replies count on their loaded first lines (stores/threads,
    // #1225): the newest row held BEFORE the fill is the line between a replay
    // and a reply the live path never saw.
    const held =
      payload.mode === 'append' && payload.networkId != null
        ? useBuffersStore().findByTarget(payload.networkId, payload.target)
        : null;
    const heldMax = held ? newestHeldId(held.messages) : 0;
    applyBacklog(payload);
    if (held && Array.isArray(payload.events)) {
      useThreadsStore().noteGapFill(payload.events, heldMax);
    }
    return;
  }
  if (payload.kind === 'history') {
    // 'around' / 'latest' / 'after' / 'before' (default). The detached jump
    // path replaces the slice; reattach replaces too; 'after' appends paged
    // forward; legacy 'before' prepends paged backward. All use the same
    // 'history' kind — disambiguated by `mode`.
    const buffers = useBuffersStore();
    const mode = payload.mode || 'before';
    // Every mode carries `events`; reconcile before the mode-specific dispatch so
    // one call covers around/latest/after/before alike.
    useBookmarksStore().noteFromEvents(payload.events, payload.networkId);
    useReactionsStore().noteFromEvents(payload.events, payload.networkId);
    useRedactionsStore().noteFromEvents(payload.events, payload.networkId);
    primeEventPreviews(payload.events, payload.networkId, payload.target);
    if (mode === 'around') {
      buffers.applyAroundSlice(payload.networkId, payload.target, payload);
    } else if (mode === 'latest') {
      buffers.applyLatestReplace(payload.networkId, payload.target, payload);
      // The 'latest' reply is also how a fresh-connect SHELL hydrates on open;
      // it carries inputHistory so up-arrow recall is restored (shells omit it).
      if (payload.inputHistory) seedInputHistory(payload);
    } else if (mode === 'after') {
      buffers.appendHistory(
        payload.networkId,
        payload.target,
        payload.events,
        payload.hasMoreNewer,
        payload.speakers,
      );
    } else {
      // 'before' or absent — historical legacy path. Pages of older events
      // don't advance the resume cursor; the existing prependHistory writes
      // hasMoreOlder under the new field name and consumes either field for
      // back-compat with server response shapes.
      const hasMoreOlder = payload.hasMoreOlder != null ? payload.hasMoreOlder : payload.hasMore;
      buffers.prependHistory(
        payload.networkId,
        payload.target,
        payload.events,
        hasMoreOlder,
        payload.speakers,
      );
    }
    return;
  }
  if (payload.kind === 'irc') {
    // System-buffer lines (networkId null) ride the same 'irc' frame now but
    // carry system-table ids — keep them out of the `messages`-space resume
    // cursor (#355).
    if (payload.networkId != null) trackSeenId(payload.id);
    // Judged per buffer (buffers.pushLive), not by the global cursor, so a new
    // row isn't withheld from a listener for arriving after a higher id elsewhere.
    if (applyEvent(payload)) for (const listener of ircEventListeners) listener(payload);
    return;
  }
  if (payload.kind === 'account-state') {
    // The account was paused/resumed out-of-band (operator or control plane).
    // Flip the whole UI into/out of read-only in place; the server has already
    // torn down or re-established the IRC connections.
    const auth = useAuthStore();
    auth.setPaused(!!payload.paused);
    // Only when present: a pause/resume frame carries no restrictions, and
    // absence is not "none".
    if (payload.restrictions && typeof payload.restrictions === 'object') {
      auth.setRestrictions(payload.restrictions as AccountRestrictions);
    }
    return;
  }
  if (payload.kind === 'settings') {
    const settings = useSettingsStore();
    settings.applyRemote(payload);
    // #1131: the admin moved the instance ceiling (or this user touched their
    // own cap, which re-sends every limit). Only when present: an ordinary
    // settings frame carries no limits, and absence is not "no ceiling".
    if (typeof payload.uploadCeilingBytes === 'number') {
      useUploadsStore().ceilingBytes = payload.uploadCeilingBytes;
    }
    // #527: the admin changed the instance's Jitsi server. Only when present,
    // as above; null here is "none now".
    if ('jitsiUrl' in payload) {
      useConfigStore().jitsiUrl = typeof payload.jitsiUrl === 'string' ? payload.jitsiUrl : null;
    }
    // A cross-device theme APPLY lands here (pointer write + themed resets) and
    // races the themes-changed refetch, which is an async GET — a pointer at a
    // theme this tab hasn't fetched yet resolves as built-in Dark meanwhile.
    // When a pointer moved to an id we don't know, refetch right away; this
    // also heals a list left stale by an earlier fetch failing silently.
    const changed = payload.changes || {};
    const themes = useThemesStore();
    if (THEME_POINTER_KEYS.some((k) => k in changed && !themes.byId(String(changed[k])))) {
      themes.fetchAll().catch(() => {});
    }
    // The avatar-set pointer (#607), the same way: a set this tab hasn't
    // fetched resolves as the bundled one until the list arrives.
    const avatarSets = useAvatarSetsStore();
    if (
      AVATAR_SET_POINTER_KEY in changed &&
      !avatarSets.byId(String(changed[AVATAR_SET_POINTER_KEY]))
    ) {
      avatarSets.fetchAll().catch(() => {
        /* ignore — the next avatar-sets-changed or connect refetches */
      });
    }
    return;
  }
  if (payload.kind === 'avatar-sets-changed') {
    // Uploaded avatar sets changed somewhere (#607): refetch, the themes contract.
    useAvatarSetsStore()
      .fetchAll()
      .catch(() => {
        /* ignore — the last successful fetch keeps rendering */
      });
    return;
  }
  if (payload.kind === 'themes-changed') {
    // Saved theme list changed somewhere (this device's own writes included —
    // harmless double-fetch). Refetch like highlight rules: small list, no
    // payload contract to keep in sync.
    useThemesStore()
      .fetchAll()
      .catch(() => {});
    return;
  }
  if (payload.kind === 'aliases-changed') {
    useAliasesStore().applyServerChanged();
    return;
  }
  if (payload.kind === 'highlight-rules-changed') {
    // Re-fetch on any change (another tab/device, or an auto-nick rule created on
    // (re)connect / nick change). Re-fetch unconditionally so the client-eval set
    // stays current even if the settings pane was never opened.
    useHighlightRulesStore().applyServerChanged();
    return;
  }
  if (payload.kind === 'read-state') {
    const buffers = useBuffersStore();
    buffers.applyReadState(payload.networkId, payload.target, {
      lastReadId: payload.lastReadId,
      unread: payload.unread,
      highlights: payload.highlights,
      highlightsCapped: payload.highlightsCapped,
    });
    return;
  }
  if (payload.kind === 'buffer-cleared') {
    const buffers = useBuffersStore();
    buffers.applyClearedState(payload.networkId, payload.target, {
      clearedBeforeId: payload.clearedBeforeId,
      clearedAt: payload.clearedAt,
    });
    return;
  }
  if (payload.kind === 'buffer-renamed') {
    // A buffer kept its identity and changed names (a DM following a peer's
    // /nick; later, channel renames). One call moves every store.
    applyBufferRenamed(payload);
    return;
  }
  if (payload.kind === 'buffer-closed') {
    // ONE sweep over every store holding per-buffer state (the registry in
    // lib/bufferLifecycle.ts). The old inline version cleaned exactly four
    // stores and leaked the rest — pins, nicklist toggles, notify flags,
    // nav/recent trails all kept entries for a buffer nothing would reference
    // again.
    bufferClosed(payload.networkId, payload.target);
    return;
  }
  if (payload.kind === 'input-history-added') {
    const inputHistory = useInputHistoryStore();
    inputHistory.add(
      payload.networkId,
      payload.target,
      payload.text,
      pendingReplyFrom(payload.reply, payload.networkId, payload.target),
    );
    return;
  }
  if (payload.kind === 'draft-snapshot') {
    const drafts = useDraftStore();
    drafts.seed(payload.drafts || []);
    return;
  }
  if (payload.kind === 'draft-updated') {
    const drafts = useDraftStore();
    // No `reply` key: a server that doesn't send one — leave ours alone.
    drafts.applyRemoteUpdate(
      payload.networkId,
      payload.target,
      payload.body,
      'reply' in payload ? payload.reply : undefined,
      payload.rev,
    );
    return;
  }
  if (payload.kind === 'chanlist-state') {
    const chanlist = useChanlistStore();
    chanlist.applyState(payload);
    return;
  }
  if (payload.kind === 'chanlist-result') {
    const chanlist = useChanlistStore();
    chanlist.applyResult(payload);
    return;
  }
  if (payload.kind === 'e2eExport') {
    // Response to `/e2e export` — download the JSON as a file rather than render
    // it (it carries the private key). Reaches only the requesting tab.
    if (payload.ok) {
      const stamp = new Date().toISOString().slice(0, 10);
      downloadTextFile(`lurker-e2e-keyring-${stamp}.json`, payload.json as string);
      const c = (payload.counts as Record<string, number>) || {};
      useToastsStore().push({
        kind: 'info',
        title: 'E2E keyring exported',
        body: `Saved ${c.peers ?? 0} peer(s), ${c.incoming ?? 0} session(s). Keep this file private — it contains your private key.`,
      });
    } else {
      useToastsStore().push({
        kind: 'error',
        title: 'E2E export failed',
        body: String(payload.reason ?? 'unknown error'),
      });
    }
    return;
  }
  if (payload.kind === 'e2eImport') {
    if (payload.ok) {
      const c = (payload.counts as Record<string, number>) || {};
      const idNote = payload.identityChanged
        ? ' Your account identity changed — peers will need to reverify you.'
        : '';
      useToastsStore().push({
        kind: payload.identityChanged ? 'warn' : 'info',
        title: 'E2E keyring imported',
        body: `Replaced with ${c.peers ?? 0} peer(s), ${c.incoming ?? 0} session(s).${idNote}`,
      });
    } else {
      useToastsStore().push({
        kind: 'error',
        title: 'E2E import failed',
        body: String(payload.reason ?? 'unknown error'),
      });
    }
    return;
  }
  if (payload.kind === 'pins-changed') {
    const pins = usePinsStore();
    pins.setNetwork(payload.networkId, payload.pinned || []);
    return;
  }
  if (payload.kind === 'networks-changed') {
    // The saved networks changed somewhere else: another device, or `/save`.
    void useNetworksStore()
      .fetchAll()
      .catch(() => {});
    return;
  }
  if (payload.kind === 'favorites-changed') {
    // Full ordered global list, replace wholesale — the same frame seeds the
    // connect burst, so this one handler covers seed and every correction.
    useFavoritesStore().apply((payload.favorites as FavoriteEntry[]) || []);
    return;
  }
  if (payload.kind === 'categories-changed') {
    // Custom categories (#1531), the same way: the whole state, every time.
    useCategoriesStore().apply(
      (payload.categories as Category[]) || [],
      payload.sections as SectionFolds | undefined,
    );
    return;
  }
  if (payload.kind === 'network-collapsed-changed') {
    useNetworksStore().applyCollapsed(Number(payload.networkId), !!payload.collapsed);
    return;
  }
  if (payload.kind === 'network-hide-muted-changed') {
    useNetworksStore().applyHideMuted(Number(payload.networkId), !!payload.hideMuted);
    return;
  }
  if (payload.kind === 'nicklist-collapsed-changed') {
    const nicklistCollapse = useNicklistCollapseStore();
    nicklistCollapse.applyChange(payload.networkId, payload.target, !!payload.collapsed);
    return;
  }
  if (payload.kind === 'channel-notify-changed') {
    const channelNotify = useChannelNotifyStore();
    channelNotify.applyChange(payload.networkId, payload.target, {
      notifyAlways: !!payload.notifyAlways,
    });
    return;
  }
  if (payload.kind === 'fish-targets-changed') {
    useFishTargetsStore().applyChange(payload.networkId, payload.targets);
    return;
  }
  if (payload.kind === 'e2e-channels-changed') {
    useE2eChannelsStore().applyChange(payload.networkId, payload.channels);
    return;
  }
  if (payload.kind === 'ignore-list-updated') {
    const ignores = useIgnoresStore();
    ignores.applyUpdate(payload.networkId, payload.masks || []);
    return;
  }
  if (payload.kind === 'nick-note-updated') {
    const nickNotes = useNickNotesStore();
    nickNotes.applyUpdate(payload.networkId, payload.nick, payload.note || '', payload.updatedAt);
    return;
  }
  if (payload.kind === 'nick-metadata-updated') {
    useNickMetadataStore().applyUpdate(payload.networkId, payload.nick, payload.values ?? null);
    return;
  }
  if (payload.kind === 'relay-bot-updated') {
    const relayBots = useRelayBotsStore();
    relayBots.applyUpdate(
      payload.networkId,
      payload.nick,
      !!payload.marked,
      payload.pattern || '',
      payload.source || '',
    );
    return;
  }
  if (payload.kind === 'dcc-transfer') {
    // Live DCC transfer state change (#270 phase 2) — user-scoped, not a buffer
    // message. Upsert the row into the Transfers store; this also self-reveals
    // the Transfers affordance the first time an offer lands.
    useDccStore().applyTransfer(payload.transfer);
    return;
  }
  // A file the account now keeps, or one it no longer does (#1133).
  if (payload.kind === 'dcc-file') {
    useDccStore().applyFile(payload.file);
    return;
  }
  if (payload.kind === 'dcc-file-deleted') {
    useDccStore().dropFile(payload.id);
    return;
  }
  // Transfers cleared from the list; their files stay (#1133).
  if (payload.kind === 'dcc-transfers-cleared') {
    useDccStore().dropTransfers(payload.ids || []);
    return;
  }
  if (payload.kind === 'reaction') {
    useReactionsStore().applyFrame(payload);
    return;
  }
  if (payload.kind === 'message-redacted') {
    useRedactionsStore().applyFrame(payload);
    return;
  }
  if (payload.kind === 'reactions-sync') {
    useReactionsStore().applySync(payload);
    useRedactionsStore().applySync(payload);
    return;
  }
  if (payload.kind === 'thread') {
    // The thread panel's whole slice (stores/threads.ts, #1225). Decorated like
    // a history page, so its rows seed what a page's would.
    const rows = [
      ...(payload.root ? [payload.root] : []),
      ...(Array.isArray(payload.replies) ? payload.replies : []),
    ];
    if (payload.networkId != null) {
      useBookmarksStore().noteFromEvents(rows, payload.networkId);
      useReactionsStore().noteFromEvents(rows, payload.networkId);
      useRedactionsStore().noteFromEvents(rows, payload.networkId);
      primeEventPreviews(rows, payload.networkId, payload.target);
    }
    useThreadsStore().applyThread(payload);
    return;
  }
  if (payload.kind === 'threads') {
    useThreadsStore().applyList(payload);
    return;
  }
  if (payload.kind === 'threads-changed') {
    useThreadsStore().applyFollowed(payload.threads);
    return;
  }
  if (payload.kind === 'bookmark-updated') {
    const bookmarks = useBookmarksStore();
    bookmarks.applyUpdate({ messageId: payload.messageId, saved: !!payload.saved });
    return;
  }
  if (payload.kind === 'buffer-opened') {
    const buffers = useBuffersStore();
    // Two meanings, one frame — tell them apart by whether WE asked.
    //
    // Our own reply: the server resolved the canonical target — reopened a
    // since-closed buffer, or joined a new channel. Focus it. For a reopen the
    // `backlog` frame sent just before already recreated the buffer; for a join
    // the channel-joined flow will. activate() ensures it exists either way.
    //
    // Otherwise it's a fan-out: another of the user's devices opened this
    // buffer. The shell that travelled with this frame has already put the row
    // in the sidebar, and that's the whole job — activating here would drag this
    // tab to a buffer someone opened on their phone.
    if (buffers.claimPendingOpen(payload.networkId, payload.target)) {
      buffers.activate(payload.networkId, payload.target);
    }
    return;
  }
  if (payload.kind === 'buffer-reopened') {
    // Server cleared the closed flag because a new persisted message landed.
    // The client doesn't need to do anything here — the matching `irc` event
    // will recreate the buffer via pushMessage/ensureBuffer. We accept this
    // signal silently so future tabs/devices don't keep filtering.
    return;
  }
  if (payload.kind === 'send-result') {
    const resolver = pendingAcks.get(payload.clientId);
    if (resolver) resolver({ ok: !!payload.ok, error: payload.error, data: payload.data });
    return;
  }
  if (payload.kind === 'export') {
    // Background data-export progress / completion. The data settings pane
    // renders from this store; it stays current even when that pane is closed.
    useDataExportStore().apply(payload.job);
    return;
  }
  if (payload.kind === 'log-export') {
    // The same for a chat-log export (#1335), a job of its own.
    useDataExportStore().applyLogs(payload.job);
    return;
  }
  if (payload.kind === 'upload-progress') {
    // The server narrating the half of an upload the browser can't see: the
    // pipeline, then the server→provider send (#545). The store drops frames whose
    // token isn't the upload THIS tab is running — these fan out to every socket the
    // user has open, so a second tab's upload must not drive this one's bar.
    useUploadsStore().applyProgress(payload);
    return;
  }
  if (payload.kind === 'upload-thumbnail') {
    useUploadsStore().applyThumbnail(payload);
    return;
  }
}

function open() {
  // A socket already CLOSING (or CLOSED, its 'close' not yet run) counts as no
  // socket. Retire it before replacing it, so its late 'close' can't clobber the
  // new one, and a route change can't stack a second live socket on top of it.
  // Its close handler then never runs, so its loss is counted here, and a
  // close code it carried is not read: a session revoked in that instant is
  // caught by the next REST call's 401 (api.ts), not by this socket.
  if (socket && socket.readyState >= WebSocket.CLOSING) countLoss(retireSocket());
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  )
    return;
  socket = new WebSocket(wsUrl());
  socketListeners = new AbortController();
  const opts = { signal: socketListeners.signal };
  const attempt = socket;
  socketStartedHidden = pageHidden();
  clearConnectTimer();
  connectTimer = setTimeout(() => {
    connectTimer = null;
    // Closing a CONNECTING socket fails it: 'close' fires and the close handler
    // counts it as a failed attempt, so the backoff applies as for any refusal.
    if (socket === attempt && attempt.readyState === WebSocket.CONNECTING) attempt.close();
  }, CONNECT_TIMEOUT_MS);
  socket.addEventListener(
    'open',
    () => {
      connected.value = true;
      everConnected.value = true;
      // A new socket has been handed no member list yet; what this tab asked
      // for on the last one does not count (buffers.ensureMembers).
      resetNamesAsked();
      // Stamped, not reset — the backoff clears on a connection that PROVED
      // itself, which is decided in the close handler. See RECONNECT_STABLE_MS.
      socketOpenedAt = Date.now();
      clearConnectTimer();
      socketOpenedVisible = !pageHidden();
      socketReturnedAt = null;
      // Detached buffers won't survive a reconnect cleanly — the incoming
      // snapshot/backlog would otherwise be short-circuited by replaceBacklog's
      // detached guard, leaving the slice stale and the buffer cut off from
      // live. Drop the detach (and wipe each slice) before any server message
      // can arrive on the new socket so the snapshot reseeds them as live.
      // Synchronous: messages from the new socket arrive on later event-loop
      // turns, so the reseed sees the cleared state.
      try {
        const buffers = useBuffersStore();
        for (const buf of buffers.list) {
          if (buf.detached) {
            buffers.clearDetached(buf.networkId, buf.target, { wipeMessages: true });
          }
        }
      } catch (_) {
        /* store not yet initialized; nothing to clear */
      }
      for (const handler of openHandlers) {
        try {
          handler();
        } catch (_) {
          /* ignore */
        }
      }
    },
    opts,
  );
  socket.addEventListener(
    'message',
    (ev) => {
      if (pendingProbe) pendingProbe.answered = true;
      handleMessage(ev.data);
    },
    opts,
  );
  socket.addEventListener(
    'close',
    (ev) => {
      // Tears this socket down first (retireSocket), settling the ACKs and
      // in-flight history it took with it, then decides the reconnect below.
      // This socket already delivered 'close'; don't call close() a second time.
      const loss = retireSocket(false);
      const auth = useAuthStore();
      // The server evicted this device: the session behind this socket was
      // revoked mid-connection by an account recovery. Reconnecting is futile —
      // /ws will 401 for the rest of this tab's life — and an ordinary drop is
      // indistinguishable without the code, which is why the server sends one.
      //
      // Clearing the user first is what stops the reconnect arm below (the same
      // ordering the logout path relies on), then a full navigation to `/`
      // rebuilds the app against the dead cookie and lands on sign-in. That's
      // the mechanism api.ts already uses for a session that died under a REST
      // call; here it's the WS noticing first. A reload rather than an in-app
      // route change on purpose: every store still holds the evicted account's
      // data, and resetSession() can't be called from here without an import
      // cycle (useSessionReset imports resetSocket from this module).
      if (ev.code === WS_CLOSE_SESSION_REVOKED) {
        auth.user = null;
        // ...except in the tab doing the recovering. The server closes sockets
        // BEFORE it mints the new session, so on a browser that was still signed
        // in to this account the close frame beats the redemption response —
        // navigating here would cancel that in-flight fetch and throw away the
        // Set-Cookie, dumping the member at /login with their single-use link
        // already spent. That tab routes itself to `/` on success anyway, so
        // leaving it alone costs nothing.
        if (!window.location.pathname.startsWith('/recover/')) window.location.assign('/');
        return;
      }
      if (auth.user) scheduleReconnect(loss);
    },
    opts,
  );
  socket.addEventListener(
    'error',
    () => {
      if (socket) socket.close();
    },
    opts,
  );
}

function send(payload: Record<string, unknown>): boolean {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function failAllPendingAcks(error: string): void {
  if (!pendingAcks.size) return;
  const entries = Array.from(pendingAcks.values());
  pendingAcks.clear();
  for (const resolver of entries) resolver({ ok: false, error });
}

// Send a payload that expects a `send-result` ACK from the server. Returns
// null synchronously if the socket isn't open — so the caller can detect
// "not even sent" before doing anything destructive (clearing the input,
// recording history). On a successful queue, returns a Promise<{ok, error}>
// that resolves when the server ACKs, the socket closes, or the timeout
// elapses — whichever fires first. `timeoutMs` is for a message whose answer
// waits on the IRC server: get-mode-list can sit up to the server's 30 s reply
// timeout before it says no-reply, so the default 8 s would give up first.
export function socketSendWithAck(
  payload: Record<string, unknown>,
  { timeoutMs = ACK_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<AckResult> | null {
  if (!socket || socket.readyState !== WebSocket.OPEN) return null;
  const clientId = makeClientId();
  const wire = { ...payload, clientId };
  return new Promise<AckResult>((resolve) => {
    // Three racing paths can finish this send — server ACK, timeout, or a
    // synchronous send failure. settle() lets whichever fires first win and
    // makes the rest no-ops.
    let settled = false;
    const settle = (result: AckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pendingAcks.delete(clientId);
      // The `settled` flag above already makes this resolve run exactly once;
      // the linter just can't see the guard across settle()'s call sites.
      // eslint-disable-next-line promise/no-multiple-resolved
      resolve(result);
    };
    const timer = setTimeout(() => settle({ ok: false, error: 'timeout' }), timeoutMs);
    pendingAcks.set(clientId, settle);
    try {
      socket!.send(JSON.stringify(wire));
    } catch (_) {
      settle({ ok: false, error: 'disconnected' });
    }
  });
}

// Tear down the socket without triggering the auto-reconnect path. Used on
// logout (and any other session reset). Strips handlers before closing so the
// `onclose` reconnect arm can't fire even if `auth.user` is briefly truthy.
export function resetSocket(): void {
  // ⚠⚠ DISMISS the offer toasts, don't just forget them. resetSession never
  // clears the toast store, and every other toast expires within seconds — but
  // an offer toast is sticky, so it would sit on the NEXT user's screen after a
  // logout, with an Accept button bound to the previous account's session.
  for (const key of dccOfferToasts.keys()) dismissDccOfferToast(key);
  // The file offers' toasts too (#1085), which the DCC store keeps. (No store
  // to ask before the app has one.)
  if (getActivePinia()) useDccStore().dropOfferToasts();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (livenessProbeTimer) {
    clearTimeout(livenessProbeTimer);
    livenessProbeTimer = null;
  }
  pendingProbe = null;
  clearConnectTimer();
  if (socket) {
    // Detach every listener at once so the 'close' reconnect arm can't fire.
    socketListeners?.abort();
    socketListeners = null;
    try {
      socket.close();
    } catch (_) {
      /* ignore */
    }
    socket = null;
  }
  connected.value = false;
  everConnected.value = false;
  // A teardown ends the session (sign-out, or an explicit reset) — whatever
  // backoff the last outage had built up shouldn't be inherited by the next
  // sign-in's first reconnect.
  reconnectAttempts = 0;
  socketOpenedAt = null;
  hiddenSince = null;
  socketStartedHidden = false;
  socketOpenedVisible = false;
  socketReturnedAt = null;
  lastLossInBackground = false;
  setSeenEventCursor(0);
  failAllPendingAcks('disconnected');
}

// The page is back after a short trip away and the socket claims OPEN. It may
// be a zombie all the same: Android was measured resetting a backgrounded
// PWA's sockets 3-8s after it left the screen, and that reset does not always
// reach the page. Ask the cheapest question with a guaranteed answer and hold
// the socket to it; a longer trip sends the snapshot instead, which is the
// same test (#1519).
function probeSocket(): void {
  if (send({ type: 'ping' })) armLivenessProbe(true);
}

function refreshSnapshot() {
  if (socket && socket.readyState === WebSocket.OPEN) {
    send({ type: 'snapshot' });
    // The socket may be a zombie after a long background stint — the snapshot
    // reply is guaranteed traffic, so treat the request as a liveness probe.
    armLivenessProbe(true);
    return;
  }
  // Socket isn't open — pull the reconnect forward instead of waiting out the
  // backoff timer. The user is looking at the tab right now, so the wait that
  // protects a restarting server from a herd is the wrong trade here. The
  // attempt counter is deliberately NOT reset: if the server really is down,
  // the retries that follow this one should resume backing off rather than
  // restart at 1s. The fresh connection triggers the server-side sendSnapshot
  // path on its own.
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  open();
}

// Pull a wanted reconnect forward to now: the page has just come back on
// screen, or the browser reports the network is back. Acts only on a reconnect
// that is already wanted — a pending backoff timer, or an attempt that started
// while the page was hidden — so a signed-out or reset session stays down.
function reconnectNow(): void {
  if (socket) {
    // OPEN is the caller's business (refreshSnapshot probes it), a socket that
    // had opened and is CLOSING hands over to its own close handler, and an
    // attempt started in front of the user is already what they are waiting on
    // (CONNECT_TIMEOUT_MS bounds it).
    if (socket.readyState === WebSocket.OPEN || socketOpenedAt !== null) return;
    if (!socketStartedHidden) return;
    // An attempt started in the background, likely after the OS cut the page's
    // network: its SYN may never be answered. Abandon it without tripping the
    // close handler (it would count a failure and schedule a backed-off retry),
    // and start over. Nothing can be waiting on it: sends need an OPEN socket.
    // That holds for one already CLOSING too — a thawing page can run the
    // overdue connect timer before it is told it is visible.
    socketListeners?.abort();
    socketListeners = null;
    try {
      socket.close();
    } catch (_) {
      /* ignore */
    }
    socket = null;
    clearConnectTimer();
  } else if (!reconnectTimer) {
    return;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  // The outage was the background, not the server: don't make the retries
  // that may follow this one inherit a backoff built up while off screen.
  // After a server-side loss the count stands, as refreshSnapshot intends.
  if (lastLossInBackground) reconnectAttempts = 0;
  open();
}

function wireVisibility() {
  if (visibilityWired || typeof document === 'undefined') return;
  visibilityWired = true;
  startVisibleTabLock();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenSince = Date.now();
      return;
    }
    const elapsed = hiddenSince ? Date.now() - hiddenSince : 0;
    hiddenSince = null;
    // It may be dead already, with the close not yet delivered.
    if (socket) socketReturnedAt = Date.now();
    if (socket && socket.readyState === WebSocket.OPEN) {
      if (elapsed > HIDDEN_RESNAPSHOT_MS) refreshSnapshot();
      else probeSocket();
      return;
    }
    // Not connected, however briefly the page was away: reconnect now. This
    // used to wait for > HIDDEN_RESNAPSHOT_MS hidden, so a quick app switch
    // came back to a socket the OS had killed and sat out the backoff timer.
    reconnectNow();
  });
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      if (!pageHidden()) reconnectNow();
    });
  }
}

export function useSocket(): SocketAPI {
  onMounted(() => {
    wireVisibility();
    wirePreviewToggles();
    open();
  });
  // Deliberately no teardown. The socket, and the reconnect timer that revives
  // it, are module-level singletons shared by every view that calls this
  // (DesktopChat, MobileChat, Settings, Admin) — so cancelling the timer when
  // any ONE of them unmounts kills a reconnect the others still depend on. It
  // only ever looked harmless because the incoming route's onMounted → open()
  // papered over it, which also meant every route change during an outage fired
  // an immediate un-backed-off connect, defeating the backoff above. The
  // lifecycle that matters is the session's, and resetSocket() owns that.
  return { connected, send, reconnect: open };
}

export function socketSend(payload: Record<string, unknown>): boolean {
  const sent = send(payload);
  // Every 'history' request has a guaranteed reply, so each successful send is
  // also a liveness expectation. Without this, a fetch swallowed by a
  // half-open socket while the tab stays FOREGROUNDED wedges that buffer's
  // loadingHistory until the OS TCP timeout finally fires 'close' (minutes):
  // the close-handler sweep can't run without a close, and the resume-path
  // probe only arms after a ≥30s-hidden visibilitychange. Arming here closes
  // that gap — silence for the probe window forces the close, the sweep
  // clears the flags, and the hydration reconciler refetches on reconnect.
  if (sent && payload.type === 'history') armLivenessProbe();
  return sent;
}
