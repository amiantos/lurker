// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { getActivePinia } from 'pinia';
import type { Ref } from 'vue';
import { ref, onMounted, watch, effectScope } from 'vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore, resetNamesAsked, type Buffer } from '../stores/buffers.js';
import { useAuthStore } from '../stores/auth.js';
import type { AccountRestrictions } from '../../../shared/accountRestrictions.js';
import { scopeOf, useSettingsStore } from '../stores/settings.js';
import type { SettingScope } from '../stores/settings.js';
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
import { sameName } from '../utils/foldName.js';
import { useDraftStore, pendingReplyFrom } from '../stores/drafts.js';
import { useChanlistStore } from '../stores/chanlist.js';
import { usePinsStore } from '../stores/pins.js';
import { useFavoritesStore, type FavoriteEntry } from '../stores/favorites.js';
import { useCategoriesStore, type Category, type SectionFolds } from '../stores/categories.js';
import { useBufferNumbersStore } from '../stores/bufferNumbers.js';
import { useTopReactionsStore } from '../stores/topReactions.js';
import { useNicklistCollapseStore } from '../stores/nicklistCollapse.js';
import { useChannelNotifyStore } from '../stores/channelNotify.js';
import { useFishTargetsStore } from '../stores/fishTargets.js';
import { useIgnoresStore } from '../stores/ignores.js';
import { useNickNotesStore } from '../stores/nickNotes.js';
import { useNickMetadataStore } from '../stores/nickMetadata.js';
import { useRelayBotsStore } from '../stores/relayBots.js';
import { useWhoisStore } from '../stores/whois.js';
import { useBookmarksStore } from '../stores/bookmarks.js';
import { useReactionsStore } from '../stores/reactions.js';
import { useRedactionsStore } from '../stores/redactions.js';
import { useDataExportStore } from '../stores/dataExport.js';
import { useDccStore } from '../stores/dcc.js';
import { useUploadsStore } from '../stores/uploads.js';
import { makeClientId } from '../utils/clientId.js';
import {
  createOutbox,
  isChatLine,
  notSentCaption,
  outboxHeld,
  type HeldLine,
} from '../lib/outbox.js';
import { useToastsStore } from '../stores/toasts.js';
import { statusmsgChannel } from '../utils/memberPrefix.js';

// Live DCC-chat offer toasts, keyed by network + peer.
const dccOfferToasts = new Map<string, number>();

function dccOfferKey(networkId: number, from: string): string {
  return `${networkId}::${from.toLowerCase()}`;
}

// The `dcc-chat-offer-closed` event can be missed (socket drop, server restart),
// leaving a toast whose Accept would send a fresh offer. Every snapshot lists the
// pending offers. Dismiss-only: re-showing would re-pop a toast the user dismissed.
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
import { notifyForEvent, playSound, soundsWhileHidden } from './useHighlightNotifier.js';
import { startVisibleTabLock } from './useTabSiblings.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { seenEventCursor, setSeenEventCursor } from '../lib/seenEventCursor.js';
import { flushMarkRead, resetMarkRead } from '../lib/markReadQueue.js';

export interface AckResult {
  ok: boolean;
  error?: string;
  // The reply of a request-shaped message. Absent on a plain send's ACK.
  data?: unknown;
  // A chat line whose buffer shows what became of it (lib/outbox.ts).
  quiet?: boolean;
}

export interface SocketAPI {
  connected: Ref<boolean>;
  send(payload: Record<string, unknown>): boolean;
  reconnect(): void;
}

type AckResolver = (result: AckResult) => void;

let socket: WebSocket | null = null;
// Aborting detaches every listener of the current socket, so resetSocket can
// close it without tripping the 'close' reconnect arm.
let socketListeners: AbortController | null = null;
// Exported so read-only consumers can reflect the link without calling
// useSocket(), which would re-register the connect lifecycle.
export const connected = ref(false);
// Tells "Connecting…" from "Reconnecting…". Per session, not per page:
// resetSocket clears it.
export const everConnected = ref(false);
// Consecutive attempts that failed before opening, in a session not yet
// connected (#1681). Attempts made off screen or offline are not counted.
export const openFailures = ref(0);
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
// Consecutive failed reconnect attempts, driving the backoff. Reset once a
// socket has survived RECONNECT_STABLE_MS, not on open.
let reconnectAttempts = 0;
// Null when no socket is open.
let socketOpenedAt: number | null = null;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
// How long a socket must stay open to reset the backoff. Resetting on `open`
// would retry an accept-then-close server (the backpressure reaper) at the base
// delay forever. Must exceed the server's BACKPRESSURE_GRACE_MS (30s).
const RECONNECT_STABLE_MS = 60_000;
// Exponential 1s→30s with ±25% jitter, matching the iOS client. The jitter
// keeps every tab from reconnecting in the same window after a restart.
function nextReconnectDelay(): number {
  const capped = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempts, RECONNECT_MAX_MS);
  return Math.round(capped * (0.75 + Math.random() * 0.5));
}
const openHandlers = new Set<() => void>();
// Outstanding ACKs keyed by clientId. Resolved by the server's send-result,
// socket close, or timeout, whichever fires first.
const pendingAcks = new Map<string, AckResolver>();
const ACK_TIMEOUT_MS = 8000;
// Live IRC events, for a view that must see rows its detached buffer drops (the
// channel modal, #727). Replays are not delivered. Returns the unsubscribe.
const ircEventListeners = new Set<(event: any) => void>();
export function onIrcEvent(listener: (event: any) => void): () => void {
  ircEventListeners.add(listener);
  return () => ircEventListeners.delete(listener);
}

export function onSocketOpen(handler: () => void): () => void {
  openHandlers.add(handler);
  return () => openHandlers.delete(handler);
}

// A tab hidden longer than this asks for a fresh snapshot on return, replacing
// a long queue of buffered live events with one backlog replace.
const HIDDEN_RESNAPSHOT_MS = 30_000;
let hiddenSince: number | null = null;
let visibilityWired = false;

// How long an attempt may sit in CONNECTING. Unbounded, a lost SYN waits out the
// browser's handshake timeout (minutes), during which open() and every reconnect
// pull-forward are no-ops.
const CONNECT_TIMEOUT_MS = 10_000;
let connectTimer: ReturnType<typeof setTimeout> | null = null;
// The current socket started connecting while the page was hidden. Suspect on
// return: the OS may have cut the page's network (Android does, within seconds).
let socketStartedHidden = false;
// Whether the current socket opened while visible, and when the page last
// returned with it still open. Inputs to socketLostInBackground.
let socketOpenedVisible = false;
let socketReturnedAt: number | null = null;
// How long after a return a close still counts as the background's doing. Must
// exceed LIVENESS_PROBE_TIMEOUT_MS: a dead socket still claiming OPEN is only
// found by the probe the return arms.
const BACKGROUND_LOSS_GRACE_MS = 15_000;
// The last opened socket was lost to the background, so a return to the page
// restarts the reconnect (reconnectNow). Cleared by an attempt that fails while
// the page is visible.
let lastLossInBackground = false;

function pageHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden;
}

// A mobile OS cuts a backgrounded page's network within seconds (Android resets
// an app's sockets ~6s after it leaves the screen), so such a loss says nothing
// about the server. Only a socket that opened while visible qualifies.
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

// Mobile OSes kill a backgrounded socket's TCP connection without telling the
// page: readyState stays OPEN. Any request with a guaranteed reply doubles as a
// probe; no inbound frame at all for the window means the link is dead.
const LIVENESS_PROBE_TIMEOUT_MS = 10_000;
let livenessProbeTimer: ReturnType<typeof setTimeout> | null = null;
// The probe in flight. `answered` is a flag, not a clock comparison: a waking
// phone may step its clock back.
// `due` is on the performance clock, which does not step.
let pendingProbe: { socket: WebSocket; answered: boolean; due: number } | null = null;

// A page that stays on screen is told nothing when its link dies under it (a
// change of network, a laptop waking), and a browser has no other way to ask
// (#1801). The server's own heartbeat is WS-level, which a page cannot see.
const HEARTBEAT_MS = 15_000;
// Nobody is waiting on the heartbeat's ping, so it rides out a stalled link
// that a request's probe would not.
const HEARTBEAT_PROBE_TIMEOUT_MS = 20_000;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
// Pings sent and pongs had on the current socket. A line whose ack is late
// waits for the pong to a ping sent after it (lib/outbox.ts).
let pingsOut = 0;
let pongsIn = 0;

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

// A hidden page is not pinged: its timers are throttled, and the return to it
// asks. A ping still unanswered keeps its deadline.
function startHeartbeat(): void {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (!pageHidden()) probeSocket(false, HEARTBEAT_PROBE_TIMEOUT_MS);
  }, HEARTBEAT_MS);
}

// The callback re-checks socket identity: a probe armed against a dead socket
// must not close its replacement. `fresh` (a return to the page) restarts the
// window: time spent hidden or frozen is not the socket's silence.
function probeUnanswered(): boolean {
  return !!livenessProbeTimer && pendingProbe?.socket === socket && !pendingProbe.answered;
}

function armLivenessProbe(fresh = false, windowMs = LIVENESS_PROBE_TIMEOUT_MS): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  // An unanswered probe keeps its deadline, or successive history fetches would
  // postpone the verdict on a dead socket indefinitely. Unless this one's is
  // sooner: a request under the heartbeat's ping has someone waiting on it.
  const due = performance.now() + windowMs;
  if (!fresh && probeUnanswered() && pendingProbe!.due <= due) return;
  const probe = { socket, answered: false, due };
  pendingProbe = probe;
  if (livenessProbeTimer) clearTimeout(livenessProbeTimer);
  livenessProbeTimer = setTimeout(() => {
    livenessProbeTimer = null;
    if (pendingProbe === probe) pendingProbe = null;
    // No verdict from a hidden page: a thawing one runs overdue timers before its
    // queued frames are delivered. The return that follows re-arms.
    if (pageHidden()) return;
    if (socket === probe.socket && socket.readyState === WebSocket.OPEN && !probe.answered) {
      abandonDeadSocket();
    }
  }, windowMs);
}

// Listeners are detached first: a browser keeps a socket on a dead link in
// CLOSING for tens of seconds, and its late 'close' must not run against a
// replacement.
function retireSocket(closeSocket = true): { lostInBackground: boolean; livedMs: number } {
  const lostInBackground = socketLostInBackground();
  const livedMs = socketOpenedAt === null ? 0 : Date.now() - socketOpenedAt;
  if (
    socket &&
    socketOpenedAt === null &&
    !everConnected.value &&
    !socketStartedHidden &&
    !pageHidden() &&
    navigator.onLine !== false
  ) {
    openFailures.value += 1;
  }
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
  stopHeartbeat();
  if (livenessProbeTimer) {
    clearTimeout(livenessProbeTimer);
    livenessProbeTimer = null;
  }
  pendingProbe = null;
  // Chat lines are held for the next socket; every other request fails.
  outbox.socketLost();
  failAllPendingAcks('disconnected');
  // In-flight history responses died with the socket; this unwedges the
  // per-buffer loadingHistory guards.
  try {
    useBuffersStore().failInFlightHistory();
  } catch (_) {
    /* store not yet initialized; nothing in flight */
  }
  return { lostInBackground, livedMs };
}

// A dead link never answers the closing handshake, so the reconnect is
// scheduled here instead of on 'close'.
function abandonDeadSocket(): void {
  const loss = retireSocket();
  if (useAuthStore().user) scheduleReconnect(loss);
  else outbox.dropAll('disconnected');
}

type SocketLoss = { lostInBackground: boolean; livedMs: number };
function scheduleReconnect(loss: SocketLoss): void {
  countLoss(loss);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  // The handle is nulled as the timer fires: reconnectNow reads a held handle as
  // a reconnect still wanted.
  reconnectTimer = setTimeout(
    () => {
      reconnectTimer = null;
      open();
    },
    loss.lostInBackground && !pageHidden() ? 0 : nextReconnectDelay(),
  );
}

function countLoss({ lostInBackground, livedMs }: SocketLoss): void {
  // Runs before the reconnect is scheduled: the delay is computed from the count.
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

// `news`: the event's side effects apply. `shown`: its row went in. A detached
// buffer keeps rows out but still gets the news; only a replay is not news.
function takeLive(
  buffers: ReturnType<typeof useBuffersStore>,
  event: any,
): { news: boolean; shown: boolean } {
  const outcome = buffers.pushLive(event);
  return { news: outcome === 'shown' || outcome === 'detached', shown: outcome === 'shown' };
}

// Returns whether the event was news: the onIrcEvent listeners are told only
// of news. An event without a row (ephemeral state) always is.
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
      // Replaying would re-seed speakers with stale times. Unread/highlight counts
      // come from the server's read-state broadcast, not from here.
      const { news, shown } = take();
      if (!news) break;
      // Only for a row that went in: a detached buffer primes it on reattach.
      if (shown) primeEventPreviews([event]);
      // Speakers feed tab-complete and the nick picker, so own messages don't count.
      if (event.nick && !event.self) {
        buffers.recordSpeaker(
          event.networkId,
          event.target,
          event.nick,
          Date.parse(event.time) || Date.now(),
        );
      }
      notifyForEvent(event);
      break;
    }
    case 'notice':
      if (!take().news) break;
      notifyForEvent(event);
      break;
    // On a replay the mutation would re-apply stale state (e.g. revert the topic).
    // A row fetched after the fact (`event.replay`, a history fill) is likewise news
    // as a row but old as state.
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
      // The server decides via `event.notify`: only a kick of the user notifies (#968).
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
      // One of this tab's own, which the server shows from here on.
      outbox.taken(event.pending?.key);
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
    // Render only. The nicklist patch rides the accompanying `member-update`; the
    // raw event carries '' for a half the server kept unchanged.
    case 'chghost':
      take();
      break;
    case 'names':
      // Provisional while an engine re-attach has not heard the channel's NAMES yet
      // (#863).
      buffers.setMembers(event.networkId, event.target, event.members, {
        provisional: !!event.membersPending,
      });
      break;
    // Not persisted, so no dedupe.
    case 'member-update':
      buffers.updateMember(event.networkId, event.target, event.member?.nick, event.member);
      break;
    // IRCv3 metadata (#607): a nick's whole record (null forgets it), or a
    // channel's. Not persisted.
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
      // The id rides the frame, so the buffer never waits for its first line
      // to learn it: server-owned state is keyed by it.
      buffers.ensure(event.networkId, event.target, event.bufferId);
      buffers.setJoined(event.networkId, event.target, true);
      // A pending join waits for this confirmation before focusing the buffer
      // (#260). No-op for joins that weren't pending (e.g. reconnect rejoins).
      buffers.confirmPendingJoin(event.networkId, event.target);
      break;
    case 'join-error':
      // The buffer was never opened, so only the pending activation is cancelled
      // (#260).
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
      // Two shapes share this type (#261): a persisted channel line (target = the
      // channel), and the ephemeral inbound invite, which targets the server
      // pseudo-buffer and carries channel/from.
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
    // Caller ID (+g) discarded an inbound message (#206). Accept only lets the next
    // one through.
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
    // Sticky (ttlMs 0): a peer is waiting on an answer. Safe only because the
    // server sends `dcc-chat-offer-closed` however the offer ends, which retires the
    // toast.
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
          title: `${event.secure ? 'Secure DCC chat' : 'DCC chat'} from ${from}`,
          body: event.passive
            ? `${from} wants to chat directly (they're firewalled, so this server listens)`
            : `${from} wants to chat directly`,
          ttlMs: 0,
          // Later only puts the toast away; `/dcc chat <nick>` still accepts the
          // offer (#1085).
          dismissible: false,
          actions: [
            {
              label: 'Accept',
              tone: 'good',
              onClick: () => {
                dccOfferToasts.delete(key);
                // A peer can replace a pending SCHAT with a plain CHAT before this tab
                // hears of it; passing `secure` makes the server refuse rather than open
                // in the clear.
                void useDccStore()
                  .openChat(networkId, from, false, !!event.secure)
                  .then(() => buffers.openDm(networkId, `=${from}`))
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
      // The buffer stays for its history, marked un-joined. Resolve, never
      // materialize: a 470 forward announces a part for a channel that was never
      // open.
      if (buffers.findByTarget(event.networkId, event.target)) {
        buffers.setJoined(event.networkId, event.target, false);
        buffers.clearMembers(event.networkId, event.target);
      }
      // Stops the pending-join timer: after a forward the join was answered under a
      // different name.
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
      // Read before applying: the came-online toast fires only on a witnessed
      // transition.
      const prevPeerState =
        networks.states[event.networkId]?.peerPresence?.[String(event.nick).toLowerCase()]?.state ??
        null;
      networks.applyPeerPresence(event.networkId, event.nick, {
        state: event.state,
        stateAt: event.stateAt,
        awayMessage: event.awayMessage,
      });
      // Only on an offline→online transition: the server also reports current
      // state on the MONITOR seed and on a fresh watch. The toast shows only in a
      // visible tab; a hidden one is the server-side push's job.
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
              target: nick,
            });
          }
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
      // Keyed to :system: by its null networkId (#355).
      take();
      break;
    }
    case 'dcc':
      // A stored DCC status line (#1085), in the peer's DM. Never notifies; the
      // offer's toast does.
      take();
      break;
    case 'e2e': // An encryption status line (FiSH): routed as a server notice.
    case 'ctcp': // CTCP request/reply/echo status line (#263), same routing.
    case 'motd':
    case 'error': {
      const decorated = { ...event, target: event.target || `:server:${event.networkId}` };
      const { news } = take(decorated);
      // A 421 lands in the server buffer, invisible from a channel. The server says
      // it in the originating buffer when it knows which (#816); this toast covers
      // the rest. Gated on `news` so a replay can't re-fire it.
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
      // The modal watches inProgress and refreshes itself.
      break;
    }
  }
  return news;
}

// The only place previews are requested; rendering a row never fetches (see
// composables/useLinkPreview). Fire-and-forget: a history page must not wait on the network.
// Both ANDed with the instance flag: without it the server has no preview route.
function previewTogglesFor(scope: SettingScope): { inlineMedia: boolean; linkPreviews: boolean } {
  const on = useConfigStore().linkPreviews;
  const settings = useSettingsStore();
  return {
    inlineMedia: on && settings.effectiveFor('chat.inline_media.enabled', scope) === true,
    linkPreviews: on && settings.effectiveFor('chat.link_previews.enabled', scope) === true,
  };
}

// One call is one buffer's events: a frame names it once, a live event carries its own. The
// preview settings are read there (#1768).
function primeEventPreviews(
  events: any,
  fallbackNetworkId?: number | string | null,
  fallbackTarget?: string | null,
  fallbackBufferId?: number | null,
): void {
  if (!Array.isArray(events) || events.length === 0) return;
  // Without the instance flag the server has no preview route: a 404 per batch.
  if (!useConfigStore().linkPreviews) return;
  const networkId = events[0]?.networkId ?? fallbackNetworkId;
  const toggles = previewTogglesFor({
    networkId: networkId == null ? null : Number(networkId),
    bufferId: events[0]?.bufferId ?? fallbackBufferId ?? null,
  });
  if (!toggles.inlineMedia && !toggles.linkPreviews) return;
  primePreviews(previewableEventTexts(events, fallbackNetworkId, fallbackTarget), toggles);
}

let previewTogglesWired = false;

/**
 * Detached (#693): a watch created during a component's onMounted is owned by that component
 * and stops when it unmounts.
 */
let previewToggleScope = effectScope(true);

/**
 * Re-primes the loaded buffers that gained a preview setting, whether it was switched on for
 * everything or for that buffer or its network. Settings is a separate route, so a watcher
 * owned by the chat view is destroyed before the flip.
 * Called lazily: the stores do not exist until Pinia is installed.
 */
function wirePreviewToggles(): void {
  if (previewTogglesWired) return;
  previewTogglesWired = true;
  previewToggleScope.run(() => {
    const buffers = useBuffersStore();
    // Per loaded buffer, 'inlineMedia,linkPreviews' as it reads there.
    const held = (): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [key, buf] of Object.entries(buffers.buffers)) {
        const t = previewTogglesFor(scopeOf(buf));
        out[key] = `${t.inlineMedia},${t.linkPreviews}`;
      }
      return out;
    };
    watch(held, (now, before) => {
      for (const [key, buf] of Object.entries(buffers.buffers)) {
        // A buffer loaded since the last run primed itself as its events came in.
        const was = before?.[key] ?? now[key];
        if (now[key] === was) continue;
        const [media, links] = now[key].split(',');
        const [hadMedia, hadLinks] = was.split(',');
        const gained =
          (media === 'true' && hadMedia !== 'true') || (links === 'true' && hadLinks !== 'true');
        if (gained) primeEventPreviews(buf.messages, buf.networkId, buf.target, buf.id);
      }
    });
  });
}

/** Test-only. A stopped scope cannot be re-run, so this creates a new one. */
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
  useFishTargetsStore().applySnapshot(snapshot);
  ignores.applySnapshot(snapshot, globalIgnores);
  nickNotes.applySnapshot(snapshot);
  useNickMetadataStore().applySnapshot(snapshot);
  relayBots.applySnapshot(snapshot);
  retireStaleDccOfferToasts(snapshot);
  // Highlight rules are not in the snapshot; render-time highlight evaluation needs them (#349).
  useHighlightRulesStore()
    .fetchAll()
    .catch(() => {
      /* the server stamp (m.matched) still drives highlighting */
    });
  // Aliases (#276) are not in the snapshot. Reloaded on every connect: an aliases-changed
  // frame sent while disconnected never arrived.
  useAliasesStore().load();
  // Avatar sets (#607): likewise.
  useAvatarSetsStore()
    .fetchAll()
    .catch(() => {
      /* the last successful fetch keeps rendering */
    });
  for (const net of snapshot) {
    for (const ch of net.channels) {
      // The channel's id, ahead of the backlog frame that also carries it.
      buffers.ensure(net.networkId, ch.name, ch.bufferId);
      // Tolerates the legacy plain-string member shape.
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
    // reset: the resume gap overflowed the server cap, so `events` replaces the buffer.
    // bufferId: where the client learns each buffer's stable id.
    { reset: !!payload.reset, hasMoreOlder: payload.hasMoreOlder, bufferId: payload.bufferId },
  );
  if (payload.inputHistory) seedInputHistory(payload);
}

// inputHistoryReplies parallels inputHistory, index for index.
function seedInputHistory(payload: any): void {
  const replies = Array.isArray(payload.inputHistoryReplies)
    ? payload.inputHistoryReplies.map((r: any) =>
        pendingReplyFrom(r, payload.networkId, payload.target),
      )
    : undefined;
  useInputHistoryStore().seed(payload.bufferId, payload.inputHistory, replies);
}

// Events that say a target is not a buffer the client should make: a peer
// typing where no conversation is open (#292), and a part.
const NOT_AN_ANNOUNCEMENT = new Set(['typing', 'channel-parted']);

function announcesBuffer(payload: any): boolean {
  if (payload.kind === 'irc') return !NOT_AN_ANNOUNCEMENT.has(payload.type);
  return payload.kind === 'backlog' || payload.kind === 'buffer-opened';
}

// A frame names its buffer by id (CLIENT_PROTOCOL §5.2). The client holds a
// buffer only because a frame said so: one it does not hold yet is made here,
// and nowhere else, from a frame that announces an open buffer. The name the
// handlers read is then the held buffer's own, whatever the frame spelled (the
// server's row and the ircd spell one channel two ways, and a frame can cross
// a rename). Returns the buffer if this frame made it.
function resolveFrameBuffer(payload: any): Buffer | null {
  if (typeof payload.bufferId !== 'number' || typeof payload.target !== 'string') return null;
  const buffers = useBuffersStore();
  const held = buffers.byId(payload.bufferId);
  const buf =
    held ??
    (payload.networkId != null && announcesBuffer(payload)
      ? buffers.ensure(payload.networkId, payload.target, payload.bufferId)
      : null);
  // The connect burst is the server's own list of its buffers. A name there that
  // is not a spelling of the held one is a rename missed while disconnected. A
  // live frame is not read so: it may have crossed a rename the other way.
  if (
    held?.networkId != null &&
    payload.kind === 'backlog' &&
    !sameName(held.networkId, held.target, payload.target)
  ) {
    applyBufferRenamed({
      networkId: held.networkId,
      from: held.target,
      to: payload.target,
      bufferId: payload.bufferId,
    });
  }
  if (buf?.networkId != null) payload.target = buf.target;
  return held ? null : buf;
}

function handleMessage(raw: string): void {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (_) {
    return;
  }
  const made = resolveFrameBuffer(payload);
  dispatchFrame(payload);
  // A buffer this tab was waiting for (activateWhenHere) takes the focus once
  // its first frame has been applied.
  if (made?.networkId != null) {
    const buffers = useBuffersStore();
    if (buffers.claimPendingOpen(made.networkId, made.target)) {
      buffers.activate(made.networkId, made.target);
    }
  }
}

function dispatchFrame(payload: any): void {
  if (payload.kind === 'pong') pongsIn += 1;
  if (payload.kind === 'snapshot') {
    applySnapshot(payload.networks, payload.globalIgnores || []);
    // Held lines go now and not on 'open': until this, the networks' states
    // are the last socket's, and a server just restarted has none connected.
    outbox.socketReady();
    // Learns how an export that was building when the socket dropped ended.
    void useDataExportStore().resync();
    // A disconnected device missed themes-changed frames. A server older than #1464 sends
    // no themes, so fetch. Before the settings below: a pointer at an unknown theme renders
    // as built-in Dark.
    const themes = useThemesStore();
    if (Array.isArray(payload.themes)) themes.hydrate(payload.themes);
    else {
      themes.fetchAll().catch(() => {
        /* the bootstrap list or the last successful fetch keeps rendering */
      });
    }
    // #1464: stored settings, for changes made elsewhere while disconnected. Absent on an
    // older server; absence is not "no overrides". The store ignores the snapshot until
    // loaded, so a failed boot fetch is retried instead.
    const settings = useSettingsStore();
    const stored = payload.settings;
    if (!settings.loaded) settings.fetchAll().catch(() => {});
    else if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      settings.applySnapshot(stored);
      // #1768: absent on an older server, which is not "nothing is set".
      if (payload.scopedSettings) settings.applyScopedSnapshot(payload.scopedSettings);
    }
    // #650: upload chunk size. Absent on an older server.
    useUploadsStore().chunkBytes =
      typeof payload.uploadChunkBytes === 'number' ? payload.uploadChunkBytes : null;
    // #1131: the instance ceiling, the bound on the user's own cap setting.
    useUploadsStore().ceilingBytes =
      typeof payload.uploadCeilingBytes === 'number' ? payload.uploadCeilingBytes : null;
    // #527: the instance's Jitsi server for /jitsi. Absent on an older server.
    useConfigStore().jitsiUrl = typeof payload.jitsiUrl === 'string' ? payload.jitsiUrl : null;
    void useDccStore().resync();
    // Fresh connects only. Shell buffers carry no rows to advance the cursor, so the server
    // sends its global max id; the next ?since then pulls only new events.
    if (typeof payload.cursor === 'number') trackSeenId(payload.cursor);
    // No frame replays saves made elsewhere while disconnected: the loaded bookmarks list
    // refetches on next open.
    useBookmarksStore().markListStale();
    // No cursor means a resume: reaction changes to loaded lines were not sent while away.
    if (typeof payload.cursor !== 'number') useReactionsStore().resync();
    return;
  }
  if (payload.kind === 'backlog') {
    // The ?since cursor tracks the `messages` id space only; the system buffer
    // (networkId null) has its own id sequence (#355).
    if (payload.networkId != null && Array.isArray(payload.events)) {
      for (const e of payload.events) trackSeenId(e?.id);
    }
    useBookmarksStore().noteFromEvents(payload.events, payload.networkId);
    useReactionsStore().noteFromEvents(payload.events, payload.networkId);
    useRedactionsStore().noteFromEvents(payload.events, payload.networkId);
    primeEventPreviews(payload.events, payload.networkId, payload.target, payload.bufferId);
    applyBacklog(payload);
    return;
  }
  if (payload.kind === 'history') {
    // mode: 'around' | 'latest' | 'after' | 'before' (default).
    const buffers = useBuffersStore();
    const mode = payload.mode || 'before';
    useBookmarksStore().noteFromEvents(payload.events, payload.networkId);
    useReactionsStore().noteFromEvents(payload.events, payload.networkId);
    useRedactionsStore().noteFromEvents(payload.events, payload.networkId);
    primeEventPreviews(payload.events, payload.networkId, payload.target, payload.bufferId);
    if (mode === 'around') {
      buffers.applyAroundSlice(payload.networkId, payload.target, payload);
    } else if (mode === 'latest') {
      buffers.applyLatestReplace(payload.networkId, payload.target, payload);
      // 'latest' also hydrates a fresh-connect shell, which omits inputHistory.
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
      // Older pages do not advance the resume cursor. hasMore is the legacy alias of
      // hasMoreOlder; either is accepted.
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
    // System-buffer lines (networkId null) carry system-table ids: kept out of the resume
    // cursor (#355).
    if (payload.networkId != null) trackSeenId(payload.id);
    // Judged per buffer (buffers.pushLive), not by the global cursor: a row arriving after
    // a higher id elsewhere still reaches listeners.
    if (applyEvent(payload)) for (const listener of ircEventListeners) listener(payload);
    return;
  }
  if (payload.kind === 'account-state') {
    // Paused or resumed out-of-band (operator or control plane). The server has already
    // torn down or re-established the IRC connections.
    const auth = useAuthStore();
    auth.setPaused(!!payload.paused);
    // A pause/resume frame carries no restrictions; absence is not "none".
    if (payload.restrictions && typeof payload.restrictions === 'object') {
      auth.setRestrictions(payload.restrictions as AccountRestrictions);
    }
    return;
  }
  if (payload.kind === 'scoped-settings') {
    useSettingsStore().applyScopedRemote(payload);
    return;
  }
  if (payload.kind === 'settings') {
    const settings = useSettingsStore();
    settings.applyRemote(payload);
    // #1131: an ordinary settings frame carries no limits; absence is not "no ceiling".
    if (typeof payload.uploadCeilingBytes === 'number') {
      useUploadsStore().ceilingBytes = payload.uploadCeilingBytes;
    }
    // #527: absent means unchanged, null means none.
    if ('jitsiUrl' in payload) {
      useConfigStore().jitsiUrl = typeof payload.jitsiUrl === 'string' ? payload.jitsiUrl : null;
    }
    // A cross-device theme apply races the async themes-changed refetch, and a pointer at
    // an unfetched theme resolves as built-in Dark: refetch when a pointer names an unknown id.
    const changed = payload.changes || {};
    const themes = useThemesStore();
    if (THEME_POINTER_KEYS.some((k) => k in changed && !themes.byId(String(changed[k])))) {
      themes.fetchAll().catch(() => {});
    }
    // The avatar-set pointer (#607), likewise.
    const avatarSets = useAvatarSetsStore();
    if (
      AVATAR_SET_POINTER_KEY in changed &&
      !avatarSets.byId(String(changed[AVATAR_SET_POINTER_KEY]))
    ) {
      avatarSets.fetchAll().catch(() => {
        /* the next avatar-sets-changed or connect refetches */
      });
    }
    return;
  }
  if (payload.kind === 'avatar-sets-changed') {
    useAvatarSetsStore()
      .fetchAll()
      .catch(() => {
        /* the last successful fetch keeps rendering */
      });
    return;
  }
  if (payload.kind === 'themes-changed') {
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
    // Also sent for an auto-nick rule created on (re)connect or nick change.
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
    applyBufferRenamed(payload);
    return;
  }
  if (payload.kind === 'buffer-closed') {
    bufferClosed(payload.networkId, payload.target, payload.bufferId);
    return;
  }
  if (payload.kind === 'input-history-added') {
    const inputHistory = useInputHistoryStore();
    inputHistory.add(
      payload.bufferId,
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
    // No `reply` key (a server that does not send one) leaves the local reply alone.
    drafts.applyRemoteUpdate(
      payload.networkId,
      payload.target,
      payload.body,
      'reply' in payload ? payload.reply : undefined,
      payload.rev,
      payload.bufferId,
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
  if (payload.kind === 'pins-changed') {
    const pins = usePinsStore();
    pins.setNetwork(payload.networkId, payload.pinnedIds);
    return;
  }
  if (payload.kind === 'networks-changed') {
    // Another device, or `/save`.
    void useNetworksStore()
      .fetchAll()
      .catch(() => {});
    return;
  }
  if (payload.kind === 'favorites-changed') {
    // The full ordered list, replaced wholesale; the same frame seeds the connect burst.
    useFavoritesStore().apply((payload.favorites as FavoriteEntry[]) || []);
    return;
  }
  if (payload.kind === 'categories-changed') {
    useCategoriesStore().apply(
      (payload.categories as Category[]) || [],
      payload.sections as SectionFolds | undefined,
    );
    return;
  }
  if (payload.kind === 'buffer-numbers-changed') {
    // The whole list, replaced wholesale; the same frame seeds the connect burst.
    useBufferNumbersStore().apply(payload.numbers);
    return;
  }
  if (payload.kind === 'top-reactions-changed') {
    useTopReactionsStore().apply(payload.values);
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
    nicklistCollapse.applyChange(payload.bufferId, !!payload.collapsed);
    return;
  }
  if (payload.kind === 'channel-notify-changed') {
    const channelNotify = useChannelNotifyStore();
    channelNotify.applyChange({
      bufferId: payload.bufferId,
      networkId: payload.networkId,
      target: payload.target,
      notifyAlways: !!payload.notifyAlways,
    });
    return;
  }
  if (payload.kind === 'fish-targets-changed') {
    useFishTargetsStore().applyChange(payload.networkId, payload.targets);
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
    // User-scoped, not a buffer message (#270). Reveals the Transfers affordance on the
    // first offer.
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
  if (payload.kind === 'bookmark-updated') {
    const bookmarks = useBookmarksStore();
    bookmarks.applyUpdate({ messageId: payload.messageId, saved: !!payload.saved });
    return;
  }
  if (payload.kind === 'buffer-opened') {
    const buffers = useBuffersStore();
    // Only the device that asked activates. A fan-out from another device has already
    // added the sidebar row; activating would drag this tab to that buffer.
    // The ack for a channel still being joined names no buffer yet: the ask stays
    // pending for the frame that makes it (handleMessage).
    if (
      buffers.findByTarget(payload.networkId, payload.target) &&
      buffers.claimPendingOpen(payload.networkId, payload.target)
    ) {
      buffers.activate(payload.networkId, payload.target);
    }
    return;
  }
  if (payload.kind === 'buffer-reopened') {
    // No-op: the matching `irc` event recreates the buffer.
    return;
  }
  if (payload.kind === 'send-result') {
    const result = { ok: !!payload.ok, error: payload.error, data: payload.data };
    if (outbox.handleAck(payload.clientId, result)) return;
    const resolver = pendingAcks.get(payload.clientId);
    if (resolver) resolver({ ok: !!payload.ok, error: payload.error, data: payload.data });
    return;
  }
  if (payload.kind === 'export') {
    useDataExportStore().apply(payload.job);
    return;
  }
  if (payload.kind === 'log-export') {
    useDataExportStore().applyLogs(payload.job);
    return;
  }
  if (payload.kind === 'upload-progress') {
    // Server-side upload progress (#545). Frames fan out to every socket; the store drops
    // those for another tab's upload.
    useUploadsStore().applyProgress(payload);
    return;
  }
  if (payload.kind === 'upload-thumbnail') {
    useUploadsStore().applyThumbnail(payload);
    return;
  }
}

function open() {
  // A CLOSING or CLOSED socket is retired first so its late 'close' can't
  // clobber the new one. Its close handler never runs, so the loss is counted
  // here; a close code it carried is not read, so a session revoked in that
  // instant is caught by the next REST 401.
  if (socket && socket.readyState >= WebSocket.CLOSING) countLoss(retireSocket());
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  )
    return;
  socket = new WebSocket(wsUrl());
  pingsOut = 0;
  pongsIn = 0;
  socketListeners = new AbortController();
  const opts = { signal: socketListeners.signal };
  const attempt = socket;
  socketStartedHidden = pageHidden();
  clearConnectTimer();
  connectTimer = setTimeout(() => {
    connectTimer = null;
    // Closing a CONNECTING socket fires 'close', which counts a failed attempt.
    if (socket === attempt && attempt.readyState === WebSocket.CONNECTING) attempt.close();
  }, CONNECT_TIMEOUT_MS);
  socket.addEventListener(
    'open',
    () => {
      connected.value = true;
      everConnected.value = true;
      openFailures.value = 0;
      // A new socket has been handed no member list yet.
      resetNamesAsked();
      // The backoff is not reset here: countLoss resets it when the socket is
      // lost, if the connection lasted RECONNECT_STABLE_MS.
      socketOpenedAt = Date.now();
      clearConnectTimer();
      socketOpenedVisible = !pageHidden();
      socketReturnedAt = null;
      startHeartbeat();
      // replaceBacklog skips detached buffers, so the reconnect snapshot would
      // leave them stale. Clear the detach synchronously, before any message
      // arrives on the new socket.
      try {
        const buffers = useBuffersStore();
        for (const buf of buffers.list) {
          // Except one its reader scrolled back into (#1711): the pager
          // fetches the missed rows on the way down. Not when a return to the
          // present is owed.
          if (buf.pagedAway && buf.hasMoreNewer && !buf.returnOwed) continue;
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
      // A network that just came up may have lines waiting on it.
      outbox.kick();
    },
    opts,
  );
  socket.addEventListener(
    'close',
    (ev) => {
      // This socket already delivered 'close'; retire it without closing again.
      const loss = retireSocket(false);
      const auth = useAuthStore();
      // The session was revoked by an account recovery; /ws would 401 on every
      // retry. Clearing the user stops the reconnect below. A full reload,
      // because the stores still hold the evicted account's data and
      // resetSession() can't be imported here without a cycle.
      if (ev.code === WS_CLOSE_SESSION_REVOKED) {
        auth.user = null;
        outbox.dropAll('disconnected');
        // The recovering tab is left alone: the server closes sockets before
        // minting the new session, so navigating would cancel the in-flight
        // redemption and lose its Set-Cookie with the single-use link spent.
        if (!window.location.pathname.startsWith('/recover/')) window.location.assign('/');
        return;
      }
      if (auth.user) scheduleReconnect(loss);
      else outbox.dropAll('disconnected');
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

// Chat lines the server has not answered for (lib/outbox.ts): held while the
// socket is down or was lost before the ack, and sent again on the next one.
const outbox = createOutbox(
  {
    send(wire) {
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      try {
        socket.send(JSON.stringify(wire));
      } catch (_) {
        return false;
      }
      // The ack may wait on the IRC server; a ping's reply waits on nothing.
      probeSocket(false);
      return true;
    },
    ping() {
      if (!sendPing()) return null;
      armLivenessProbe();
      return pingsOut;
    },
    pongs: () => pongsIn,
    network(networkId) {
      const networks = useNetworksStore();
      if (!networks.states[networkId]) return 'gone';
      // The target's own exception (a DCC chat) is the outbox's to make.
      return networks.takesChat(networkId, '') ? 'up' : 'down';
    },
    hasRow: (networkId, target) =>
      !!useBuffersStore().findByTarget(networkId, outboxRowTarget(networkId, target)),
    rowTarget: outboxRowTarget,
    // The row says so where it can be seen: the buffer on screen, at its tail.
    failed(networkId, target, text, error) {
      const buffer = useBuffersStore().findByTarget(networkId, outboxRowTarget(networkId, target));
      if (buffer && !buffer.detached && useNetworksStore().activeKey === buffer.key) return;
      useToastsStore().push({
        title: `${notSentCaption(error)} (${target})`,
        body: text,
        kind: 'error',
        ttlMs: 8000,
      });
    },
  },
  outboxHeld,
);

// A line to `@#chan` is the channel's (STATUSMSG, #1408).
function outboxRowTarget(networkId: number, target: string): string {
  const symbols = useNetworksStore().states[networkId]?.modeSpec?.statusmsg ?? '';
  return statusmsgChannel(target, symbols) ?? target;
}

// A failed line, sent again.
export function retryOutboxLine(id: string): void {
  outbox.retry(id);
}

// One line dropped by the user, which is returned.
export function discardOutboxLine(id: string): HeldLine | null {
  return outbox.discard(id);
}

// /flushq: drops a network's held lines and returns them.
export function flushOutbox(networkId: number): HeldLine[] {
  return outbox.flush(networkId);
}

// Returns null synchronously if the socket isn't open, so the caller can tell
// nothing was sent. Otherwise resolves on the server ACK, a socket close or
// the timeout. `timeoutMs` is for replies that wait on the IRC server.
//
// A chat line is never refused while signed in: with the socket down it is
// held, and its promise settles when the line has gone or been dropped.
// `hold: false` is for a caller that cannot have part of its work held.
export function socketSendWithAck(
  payload: Record<string, unknown>,
  { timeoutMs = ACK_TIMEOUT_MS, hold = true }: { timeoutMs?: number; hold?: boolean } = {},
): Promise<AckResult> | null {
  if (hold && isChatLine(payload) && useAuthStore().user) {
    return outbox.submit(payload, timeoutMs);
  }
  if (!socket || socket.readyState !== WebSocket.OPEN) return null;
  const clientId = makeClientId();
  const wire = { ...payload, clientId };
  return new Promise<AckResult>((resolve) => {
    // Server ACK, timeout and a synchronous send failure race; the first wins.
    let settled = false;
    const settle = (result: AckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pendingAcks.delete(clientId);
      // `settled` guards this; the linter can't see it across call sites.
      // eslint-disable-next-line promise/no-multiple-resolved
      resolve(result);
    };
    const sentOn = socket;
    const timer = setTimeout(() => {
      settle({ ok: false, error: 'timeout' });
      // The link may have died after the ping sent with the request was answered.
      if (socket === sentOn) probeSocket(false);
    }, timeoutMs);
    pendingAcks.set(clientId, settle);
    try {
      socket!.send(JSON.stringify(wire));
      // The ack may wait on the IRC server; a ping's reply waits on nothing. A
      // send into a dead link is found by it (#1801).
      probeSocket(false);
    } catch (_) {
      settle({ ok: false, error: 'disconnected' });
    }
  });
}

// Tears down the socket without triggering the auto-reconnect.
export function resetSocket(): void {
  // A read pointer held back is the leaving account's: sent while the socket
  // is still its own, and never on the next one.
  flushMarkRead();
  resetMarkRead();
  // Offer toasts are sticky and resetSession doesn't clear the toast store:
  // left alone, one would show to the next user with an Accept button bound
  // to the previous account's session.
  for (const key of dccOfferToasts.keys()) dismissDccOfferToast(key);
  // The file offers' toasts too (#1085). There is no store to ask before the
  // app has one.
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
  stopHeartbeat();
  if (socket) {
    // Abort the listeners so the 'close' reconnect arm can't fire.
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
  openFailures.value = 0;
  reconnectAttempts = 0;
  socketOpenedAt = null;
  hiddenSince = null;
  socketStartedHidden = false;
  socketOpenedVisible = false;
  socketReturnedAt = null;
  lastLossInBackground = false;
  setSeenEventCursor(0);
  outbox.dropAll('disconnected');
  failAllPendingAcks('disconnected');
}

// An OPEN socket may be a zombie after a short trip away: Android resets a
// backgrounded PWA's sockets within 3-8s, and the reset does not always
// reach the page (#1519).
function probeSocket(fresh = true, windowMs = LIVENESS_PROBE_TIMEOUT_MS): void {
  // No second ping while one is out: any frame answers it, and a burst of
  // requests would spend the server's flood allowance twice as fast.
  if (!fresh && probeUnanswered()) armLivenessProbe(false, windowMs);
  else if (sendPing()) armLivenessProbe(fresh, windowMs);
}

function sendPing(): boolean {
  if (!send({ type: 'ping' })) return false;
  pingsOut += 1;
  return true;
}

function refreshSnapshot() {
  if (socket && socket.readyState === WebSocket.OPEN) {
    send({ type: 'snapshot' });
    // The snapshot reply is guaranteed traffic, so it doubles as a liveness probe.
    armLivenessProbe(true);
    return;
  }
  // Skip the backoff wait: the user is looking at the tab. The attempt counter
  // is not reset, so later retries keep backing off if the server is down.
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  open();
}

// Acts only on a reconnect that is already wanted (a pending backoff timer, or
// an attempt started while hidden), so a signed-out or reset session stays down.
function reconnectNow(): void {
  if (socket) {
    // An attempt that opened, or started in front of the user, is left alone.
    if (socket.readyState === WebSocket.OPEN || socketOpenedAt !== null) return;
    if (!socketStartedHidden) return;
    // A background attempt may never be answered. Abandon it without tripping
    // the close handler, which would count a failure and back off. Nothing can
    // be waiting on it: sends need an OPEN socket. Also one already CLOSING: a
    // thawing page can run the overdue connect timer first.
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
  // The outage was the background, not the server, so the backoff built up
  // off screen is dropped. After a server-side loss the count stands.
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
    reconnectNow();
  });
  if (typeof window !== 'undefined') {
    // Lines held for a socket that is down exist only in this page. The
    // browser asks before a reload or a close loses them.
    window.addEventListener('beforeunload', (ev) => {
      if (outboxHeld.value.length === 0) return;
      ev.preventDefault();
      // Chrome asks only when this is set.
      ev.returnValue = '';
    });
    window.addEventListener('online', () => {
      if (pageHidden()) return;
      // A socket opened on the network just left still claims OPEN (#1801). A
      // ping already out keeps its deadline: the return that sent it is timed.
      if (socket && socket.readyState === WebSocket.OPEN) probeSocket(false);
      else reconnectNow();
    });
  }
}

export function useSocket(): SocketAPI {
  onMounted(() => {
    wireVisibility();
    wirePreviewToggles();
    open();
  });
  // No teardown: the socket and its reconnect timer are module-level singletons
  // shared by every view, so one view unmounting must not cancel them.
  // resetSocket() owns the lifecycle.
  return { connected, send, reconnect: open };
}

export function socketSend(payload: Record<string, unknown>): boolean {
  const sent = send(payload);
  // A 'history' request has a guaranteed reply. Without the probe, a fetch
  // swallowed by a half-open socket in a foregrounded tab wedges
  // loadingHistory until the OS TCP timeout fires 'close'.
  if (sent && payload.type === 'history') armLivenessProbe();
  return sent;
}
