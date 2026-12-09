// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Server as HttpServer, IncomingMessage } from 'http';
import type { Socket } from 'net';
import type { WebSocket } from 'ws';
import type { User } from '../db/users.js';
import type { LogLine } from './systemLog.js';
import type { MessageEvent } from '../db/messages.js';
import type { PageUnit } from '../../shared/eventFilter.js';
import { asPageUnit } from '../../shared/eventFilter.js';
import { dccChatPeer, isChannelTarget, isDccChatTarget } from '../../shared/channels.js';
import { markupLevelOf, type MarkupLevel } from '../../shared/formatMarkup.js';
import { WS_CLOSE_SESSION_REVOKED } from '../../shared/wsCloseCodes.js';
import { parseDraftReplyRef } from '../../shared/replies.js';
import { WebSocketServer } from 'ws';
import cookie from 'cookie';
import cookieParser from 'cookie-parser';
import ircManager, { resolveAwayScope } from './ircManager.js';
import type { IrcConnection } from './ircConnection.js';
import { e2eManager } from './e2e/manager.js';
import { cleartextE2eLeak } from './e2e/rawGuard.js';
import fishManager from './fish/manager.js';
import { getChannelConfig as getE2eChannelConfig } from '../db/e2e.js';
import { contextKey, isChannelContext } from './e2e/context.js';
import { MAX_IMPORT_BYTES } from './e2e/portable.js';
import settingsService, { cachedSetting, forgetCachedSettings } from './settingsService.js';
import themesService from './themesService.js';
import avatarSetsService from './avatarSetsService.js';
import highlightRulesService from './highlightRulesService.js';
import aliasesService from './aliasesService.js';
import draftsService, { parseDraftGuard, type DraftWrite } from './draftsService.js';
import * as systemLog from './systemLog.js';
import * as pushService from './pushService.js';
import { channelMutesUnread, evaluateIgnores, type IgnoreVerdict } from './ignoreMatch.js';
import ignoreRulesService from './ignoreRulesService.js';
import { parseIgnoreInput, maskToRuleInput } from './ignoreRuleInput.js';
import { findSession } from '../db/sessions.js';
import { findUserById, restrictionsOf, touchUserLastSeen } from '../db/users.js';
import { advertisedUploadLimits } from './uploadLimits.js';
import {
  listMessages,
  listMessagesCounted,
  listMessagesAround,
  hasOlderRow,
  hasNewerRow,
  hasMoreThan,
  hasMessageForTarget,
  listSpeakers,
  countUnread,
  COUNTABLE_TYPES,
  countHighlightsNewer,
  maxIdByBuffer,
  maxIdForBuffer,
  maxMessageId,
  typeCountsForUnread,
  listThread,
  listBufferThreads,
  redactSendTarget,
  redactionsForMessages,
} from '../db/messages.js';
import { listFollowedThreads, markAllThreadsRead, markThreadRead } from '../db/threadFollows.js';
import {
  listReadStateForUser,
  getReadState,
  listClearedStateForUser,
  getClearedState,
  setClearedState,
} from '../db/bufferReads.js';
import {
  countNotableNewer,
  listSystemMessages,
  listSystemMessagesAround,
  hasOlderSystem,
  hasNewerSystem,
} from '../db/systemMessages.js';
import { addEntry as addInputHistory, inputHistoryFields } from '../db/inputHistory.js';
import {
  getBuffer,
  getState as getBufferState,
  ensureExists as ensureBufferExists,
  ensureOpen as ensureBufferOpen,
  reopen as reopenBufferRow,
  close as closeBufferRow,
  setAutojoin as setBufferAutojoin,
  listStatesForUser as listBufferStatesForUser,
  kindForTarget,
  foldTargetFor,
} from '../db/buffers.js';
import { getBufferById, resolveBuffer, requireBufferForUser } from '../db/bufferResolve.js';
import { mergeBuffers, type MergeRefusal } from '../db/renameBuffer.js';
import { effectiveRetentionLines } from './retentionLimits.js';
import { onUnreadFilled } from './unreadFiller.js';
import { onMergeDrained } from '../db/bufferMergeDrain.js';
import { getDraftForBuffer } from '../db/drafts.js';
import type { BufferStateRow } from '../db/buffers.js';
import {
  pinBuffer,
  unpinBuffer,
  unpinBufferCaseInsensitive,
  reorderPins,
  listPinnedWithIds,
} from '../db/pinnedBuffers.js';
import {
  favoriteBuffer,
  unfavoriteBuffer,
  reorderFavorites,
  listFavoritesForUser,
  isFavoriteDmPeer,
} from '../db/favoriteBuffers.js';
import {
  listCategoriesForUser,
  createCategory,
  renameCategory,
  deleteCategory,
  reorderCategories,
  setCategoryCollapsed,
  setSectionCollapsed,
  listSectionFolds,
  isSidebarSection,
  setBufferCategory,
  uncategorizeBuffer,
  reorderCategoryBuffers,
} from '../db/categories.js';
import { setNicklistCollapsed } from '../db/nicklistCollapsed.js';
import { addBookmark, removeBookmark } from '../db/bookmarks.js';
import { MAX_REACTION_SYNC_IDS, reactionsForMessages } from '../db/reactions.js';
import {
  getChannelNotifyAlways,
  setChannelNotifyAlways,
  getChannelFlags,
} from '../db/channelNotify.js';
import { getNetworkAwayState, isAwayRow, listNetworkAwayStates } from '../db/networkAwayState.js';
import { recordPushLog, type PushLogEntry, type PushSuppressedReason } from '../db/pushLog.js';
import type { PushPayloadKind } from './notificationContent.js';
import {
  evaluatePresence,
  clearAutoAway,
  rescheduleAutoAway,
  setPresenceSource,
} from './presence.js';
import { isValidTimeZone, wallClockParts } from '../utils/timeZone.js';
import {
  ownsNetwork,
  listNetworksForUser,
  setNetworkCollapsed,
  setNetworkHideMuted,
} from '../db/networks.js';
import * as chanlistDb from '../db/chanlist.js';
import { getUserSettings } from '../db/settings.js';
import { defaultsAsObject, validate } from './settingsRegistry.js';
import { setBufferRetentionById } from '../db/bufferRetention.js';
import { markBufferDirty } from '../db/retention.js';
import { SESSION_COOKIE, loadBearerCredential } from '../middleware/auth.js';
import { PROTOCOL_VERSION, MIN_PROTOCOL_VERSION } from '../protocol.js';
import { instanceJitsiUrl } from '../db/instanceSettings.js';
import { isAllowedBrowserOrigin } from '../utils/corsOrigins.js';
import { callVerb } from './verbRegistry.js';
import { timeSyncWork } from './syncWork.js';

// WebSocket extended with per-socket bookkeeping fields.
interface LurkerWebSocket extends WebSocket {
  userId?: number;
  sinceId?: number;
  // Channels (`networkId:folded target`) this socket has been handed a `names`
  // for on hydration (lurker#1292) — see sendNames.
  namesSent?: Set<string>;
  presence?: { visible: boolean };
  // What connected and when, for the "current clients" lists (#1272): a user
  // seeing "Safari on macOS, visible" is the answer to why a push was held.
  userAgent?: string | null;
  connectedAt?: string;
  // Liveness flag for the heartbeat reaper (see sweepWsHeartbeat). Set true on
  // connect and on every pong; set false right before each ping. A socket still
  // false at the next sweep missed a full interval's pong and is terminated as
  // dead. Without this, a client that dies uncleanly — a laptop sleeping with
  // the tab foregrounded, a phone dropping off the network — never sends a TCP
  // close, so the socket lingers OPEN with its last-reported presence (often
  // visible=true) and userHasVisibleClient() stays true forever, permanently
  // suppressing auto-away.
  isAlive?: boolean;
  // Set by closeSocketsForUser. `ws.close()` only sends a close FRAME and moves
  // to CLOSING; the `ws` library keeps dispatching inbound frames until the peer
  // echoes it (or its 30s CLOSE_TIMEOUT fires), and neither the library nor our
  // message handler checks readyState. A revoked socket is assumed to be held by
  // an attacker, and one that simply never replies to the close would otherwise
  // keep sending messages as the recovered account for that whole window. The
  // message handler drops everything once this is set.
  revoked?: boolean;
  // The current no-progress streak on this socket's outbound queue, or undefined
  // when it isn't over MAX_BUFFERED_BYTES. `since` is when the streak began,
  // `at` when we last looked, `floor` the lowest bufferedAmount seen during it.
  // See dropIfBackpressured for why all three are needed.
  backpressure?: { since: number; at: number; floor: number };
  // Mirrors the account's is_paused at connect time, then flipped live by the
  // user-suspended / user-resumed handlers so the read-only write guard never
  // needs a per-message DB read. (Named accountPaused, not isPaused, to avoid
  // colliding with the ws library's own WebSocket.isPaused.)
  accountPaused?: boolean;
  // Protocol version the client announced via `?v=` on the upgrade (#569), or
  // PROTOCOL_VERSION when it announced none (web client / legacy native build).
  protocolVersion?: number;
  // Per-socket inbound flood-control token bucket (#574). Lazily initialized on
  // the first message; see allowInboundMessage.
  floodTokens?: number;
  floodRefilledAt?: number;
  // The OAuth access token this socket authenticated with (#891), or undefined
  // for a session. Access is identical either way; this exists only so revoking
  // an app can find and close the sockets its token opened, and nothing else.
  oauthTokenId?: number;
}

// #574: cap a single inbound WS frame. The library default is 100 MB; client→
// server frames are IRC-shaped (a line of text plus a little JSON), so a low cap
// is safe and stops one frame from allocating a huge buffer. Uploads and imports
// go over REST, never the socket.
const MAX_WS_MESSAGE_BYTES = 256 * 1024;

// #574: per-socket inbound message-rate limiter. A token bucket sized well above
// any legitimate client — a human, plus the burst of open-buffer verbs a client
// fires right after connect, never approaches this — that caps an authenticated
// client trying to flood verbs. Checked BEFORE JSON.parse so a flood can't even
// pay parse cost.
const WS_MSG_BUCKET_CAPACITY = 120;
const WS_MSG_BUCKET_REFILL_PER_SEC = 40;

// Refill by elapsed time, spend one token. Returns false when the bucket is dry
// — the caller then closes the socket, since a client hitting this rate is
// misbehaving, not racing.
export function allowInboundMessage(ws: LurkerWebSocket): boolean {
  const now = Date.now();
  const last = ws.floodRefilledAt ?? now;
  const refilled = Math.min(
    WS_MSG_BUCKET_CAPACITY,
    (ws.floodTokens ?? WS_MSG_BUCKET_CAPACITY) +
      ((now - last) / 1000) * WS_MSG_BUCKET_REFILL_PER_SEC,
  );
  ws.floodRefilledAt = now;
  if (refilled < 1) {
    ws.floodTokens = refilled;
    return false;
  }
  ws.floodTokens = refilled - 1;
  return true;
}

// X-Forwarded-Host may carry a comma list when the request passed through a proxy
// chain; the first value is the original client-facing host. Node joins repeated
// headers into one comma-separated string (and hands back an array only in edge
// cases), so handle both.
function firstForwardedHost(raw: string | string[] | undefined): string | undefined {
  if (!raw) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const first = value?.split(',')[0]?.trim();
  return first || undefined;
}

// Same-origin when the Origin and the request's public host resolve to the same
// URL origin. Both sides are run through the URL parser under the Origin's own
// scheme, so the comparison is case-insensitive on the host and treats a default
// port that one side spells out and the other omits as equal — a browser omits
// `:443`/`:80` in Origin, but a proxy (e.g. the `$host:$server_port` idiom) may
// append it to Host. A raw string compare would let those cosmetic differences
// spuriously fall through to the allowlist and reintroduce a 403.
function isSameOriginHost(originUrl: URL, effectiveHost: string): boolean {
  try {
    return new URL(`${originUrl.protocol}//${effectiveHost}`).origin === originUrl.origin;
  } catch {
    return false;
  }
}

// #574: same-origin / allowed-origin check for the WS upgrade. Browsers always
// send Origin on a WS handshake; native clients send none. We reject only a
// *browser* upgrade whose Origin is neither same-origin as the request's public
// host nor an explicitly allowlisted origin (CORS_ORIGIN) — i.e. a cross-site
// attempt. Absent Origin (native) and same-origin always pass, so this can't
// wedge a working deployment.
//
// "Public host" is the subtle part behind a reverse proxy. The socket's own Host
// header is whatever the proxy forwarded, and a great many proxies rewrite it to
// the upstream address (e.g. `127.0.0.1:8015`) unless explicitly told to preserve
// it. That would never equal the browser's Origin host, pushing every legitimate
// request onto the CORS_ORIGIN allowlist path — exactly the regression 1.1.1 hit.
// So we accept a same-origin match on EITHER the proxy-advertised public host
// (X-Forwarded-Host) OR the socket's own Host — a match on either is proof of
// same-origin, and requiring one specific header would 403 a legitimate upgrade
// whenever a proxy forwards an unexpected value in the other (e.g. an outer hop
// sets X-Forwarded-Host to an internal name while Host is still the public host).
// This is safe against the cross-site WS hijack this check defends against: a
// browser cannot set X-Forwarded-Host on a WebSocket handshake (the WS API forbids
// custom request headers) and cannot forge Host either, so neither candidate is
// attacker-controlled in a browser; and a non-browser client sends no Origin and
// is already allowed, so it gains nothing by forging one.
export function isAllowedUpgradeOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const candidateHosts = [firstForwardedHost(req.headers['x-forwarded-host']), req.headers.host];
  if (candidateHosts.some((host) => host && isSameOriginHost(originUrl, host))) return true;
  return isAllowedBrowserOrigin(origin);
}

// The protocol version a client announces via `?v=<n>` on the /ws upgrade (#569).
// Returns null when the param is absent OR present-but-unparseable, and the
// caller treats null as "current" (no version gate). Conflating the two is
// deliberate and consistent: a client that omits `?v` and one that sends garbage
// have both failed to announce a valid version, so both are treated identically.
// This is not a security bypass of MIN_PROTOCOL_VERSION — omitting `?v` is itself
// the sanctioned "treat me as current" path, so there is nothing a malformed
// value could bypass that an absent one couldn't. The gate is a compatibility
// courtesy (tell a well-behaved old client to update), not an auth control.
// Mirrors parseSinceParam.
export function parseProtocolParam(rawUrl: string): number | null {
  try {
    const raw = new URL(rawUrl, 'http://localhost').searchParams.get('v');
    if (!raw) return null;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch (_) {
    return null;
  }
}

// Generic payload for outgoing WS messages.
type WsPayload = Record<string, unknown>;

// The frame's `type` as something safe to put in a log line or an error
// frame. Any coercion of the raw value — a template literal, String() — calls
// its toString, and `{"type":{"toString":null}}` makes that throw: inside a
// catch block, that is the crash the boundary exists to prevent.
function frameType(msg: WsPayload): string {
  return typeof msg.type === 'string' ? msg.type : `<${typeof msg.type}>`;
}

// A send frame's `markup` (#1610), for the verb: what the client asked the
// server to read in its text. A value this server does not know is no ask.
function markupOf(value: unknown): { markup?: MarkupLevel } {
  const level = markupLevelOf(value);
  return level ? { markup: level } : {};
}

// How a client must fold a `backlog` frame's `events` into what it already
// holds for that buffer. Shipped on EVERY backlog frame as of #668.
//
// Why this exists: the frame used to carry only `reset`, a boolean that wasn't
// one. `reset:false` meant "append this gap" on a resume, but "replace with
// this slice" on a fresh connect and on the system buffer — three meanings, two
// values, disambiguated by reading a DIFFERENT field (`networkId`) and by
// out-of-band knowledge of whether the socket sent `?since`. Both first-party
// clients derived it differently (iOS branched on networkId; the web client
// inferred from id non-overlap), and a third-party author had no way to get it
// right from the wire alone. The server always knew which slice it built; it
// just never said so.
//
//   'replace' — this slice stands alone; it is authoritative for the range it
//               covers and is NOT contiguous with your tail. (Resume-gap
//               overflow, fresh connect, an open-buffer/reopen hydrate, the
//               system buffer.) The invariant is "don't create a hole", not
//               "destroy everything": a client MAY keep older rows it already
//               holds when the incoming slice OVERLAPS them, and must replace
//               wholesale when it doesn't. That distinction matters because the
//               system buffer and offline :server: buffers ship a replace frame
//               on EVERY snapshot — reading this as unconditional truncation
//               throws away the user's paged-in scrollback each resync. See
//               CLIENT_PROTOCOL.md §8 rule 5.
//   'append'  — a contiguous gap-fill; splice onto your existing tail.
//   'shell'   — buffer EXISTS but no events are shipped (`events: []`). Do NOT
//               treat this as replace-with-empty: a shell for a buffer you have
//               already hydrated must leave its contents alone (the "never
//               un-hydrate" rule). Fetch content when the user opens it.
//
// `reset` is still sent wherever it was sent before, unchanged, for clients that
// predate this field — note that's only the resume/system frames; shells and
// open-buffer replies have never carried it. New clients should read `mode` and
// ignore `reset` entirely.
export type BacklogMode = 'replace' | 'append' | 'shell';

// The channel modal's WS messages (#727): each one's verb and the input it
// takes from the message. One table, so a message and its input can't drift.
const CHANNEL_MODAL_VERBS: Record<
  'get-mode-list' | 'set-channel-modes' | 'set-topic' | 'flush-send-queue',
  (msg: WsPayload) => [string, Record<string, unknown>]
> = {
  'get-mode-list': (m) => [
    'get_mode_list',
    { networkId: m.networkId, channel: m.channel, letter: m.letter },
  ],
  'set-channel-modes': (m) => [
    'set_channel_modes',
    { networkId: m.networkId, channel: m.channel, changes: m.changes },
  ],
  'set-topic': (m) => ['set_topic', { networkId: m.networkId, channel: m.channel, topic: m.topic }],
  // `/flushq` (#1322): the same shape, its `data` how many messages were dropped.
  'flush-send-queue': (m) => ['flush_send_queue', { networkId: m.networkId }],
};

// Inbound message types that mutate IRC state or produce outbound IRC traffic.
// A paused account is read-only, so these are rejected while reads (snapshot,
// history, chanlist-search) and local view state (read markers, pins,
// drafts, bookmarks, nicklist collapse) still work. open-buffer can resolve to
// a JOIN, so it's blocked; close-buffer is blocked because its disconnected
// fallback flips channels.joined=0 — a network-state mutation a read-only
// account shouldn't make (no PART goes out, since paused accounts hold no
// connection, but the persisted join intent would still change).
const PAUSED_BLOCKED_TYPES = new Set([
  'fish',
  'send',
  'action',
  'notice',
  'join',
  'open-buffer',
  'close-buffer',
  'part',
  'raw',
  'probe-presence',
  'list-channels',
  'away',
  'back',
  'typing',
  'react',
  'e2e',
  'ctcp',
  'get-mode-list',
  'set-channel-modes',
  'set-topic',
  'flush-send-queue',
]);

// Options bag for fanOut.
interface FanOutOpts {
  exceptWs?: LurkerWebSocket;
}

// A MessageEvent decorated by decorateMessage with the extra signal fields.
interface DecoratedEvent extends MessageEvent {
  dm: boolean;
  notifyAlways: boolean;
  /** This kick was of US — the signal behind the `kicked` push kind (#968).
   *  Absent (not `false`) on everything else, matching the producer in
   *  ircConnection and the reasoning behind `msgid`/`bookmarked`: a snapshot
   *  ships ~200 rows per buffer across every buffer, and a `false` on each one
   *  is pure wire weight for a flag that is true on almost no row. */
  selfKicked?: true;
  notify: boolean;
  kind: string;
}

function effectiveSetting(userId: number, key: string): unknown {
  const overrides = getUserSettings(userId) as Record<string, unknown>;
  if (key in overrides) return overrides[key];
  return (defaultsAsObject() as Record<string, unknown>)[key];
}

// Whether the user keeps replies in threads (`chat.threads`, #1225) — read by
// computeUnreadFor, which runs once per buffer on a connect snapshot, so it
// comes from the settings service's per-user cache (cleared on their next
// settings change, and at every snapshot for a value written behind the
// service's back, such as an import).
function threadsHiddenFor(userId: number): boolean {
  return cachedSetting(userId, 'chat.threads') === true;
}

// HH:MM (24h) into minutes-past-midnight, or null on a malformed value. The
// quiet-hours settings are plain strings rather than integers so the UI can
// use <input type="time"> directly without conversion juggling.
function parseHHMM(s: unknown): number | null {
  if (typeof s !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function currentMinutesInZone(date: Date, timeZone: unknown): number {
  const tz = isValidTimeZone(timeZone) ? timeZone : null;
  const p = wallClockParts(date, tz);
  return Number(p.hour) * 60 + Number(p.minute);
}

// True when current is inside [start, end). When start > end the window
// wraps midnight, e.g. 22:00–07:00 = [22:00, 24:00) ∪ [00:00, 07:00).
function isInQuietWindow(currentMin: number, startMin: number, endMin: number): boolean {
  if (startMin === endMin) return false;
  if (startMin < endMin) return currentMin >= startMin && currentMin < endMin;
  return currentMin >= startMin || currentMin < endMin;
}

// Message types that mark a target as a real DM conversation — used both to
// reopen a closed buffer on fresh activity (the fan-out guard) and to flag an
// event as a personal DM for notifications (isDirect). NOTICE is deliberately
// excluded (#439): a notice persists to the sender's buffer like a message, but
// it must NOT reopen a buffer the user explicitly closed (closed stays closed —
// the closed-buffer NOTICE is persisted as a durable copy in the server buffer
// instead) and a service notice (NickServ/ChanServ) must not fire a DM notification.
export const DM_ELIGIBLE_TYPES = new Set(['message', 'action']);

// Does this event outrank the user's closed flag and reopen the buffer?
//
// Two things qualify. A persisted message with a real id (DM, action) is a
// strong signal the buffer is wanted again. And a self-join is definitive — we
// ARE in that channel now — which is the same join-precedence the snapshot walk
// applies (eachUserBufferTarget). The two paths used to disagree on the second
// case: channel-joined carries no id, so the live event was dropped here while
// the snapshot showed the channel anyway. Rejoining a closed channel therefore
// did nothing visible until the user reloaded the client.
//
// Everything else — typing, away markers, names — stays out: ephemeral traffic
// must not resurrect a buffer the user closed.
export function reopensClosedBuffer(type: string, id: unknown): boolean {
  if (type === 'channel-joined') return true;
  return id != null && DM_ELIGIBLE_TYPES.has(type);
}

// Structural DM detection from a target string: ircConnection routes any direct
// message into a buffer keyed by the *other* person's nick, so a target that's
// not a channel (`#…`) and not a server pseudo-buffer (`:server:…`) is a direct
// conversation — that bucket includes both incoming DMs and your own outgoing
// DMs. Shared by isDirect (event path) and computeUnreadFor (read-state counts)
// so the two never drift on what counts as a DM.
function isDmTarget(target: string): boolean {
  return !!target && !isChannelTarget(target) && !target.startsWith(':server:');
}

function isDirect(event: MessageEvent): boolean {
  if (!DM_ELIGIBLE_TYPES.has(event.type)) return false;
  return isDmTarget(event.target || '');
}

// The user's ignore verdict for an event, off the cached compiled rule set (no
// DB scan per event). Shared by decorateMessage's notify fold, the push gate,
// and the closed-buffer reopen guard. Evaluates even for a nick-less event so a
// scope mute (mask null — a muted channel/network) still vetoes it; a
// sender-specific rule simply won't match a null nick.
function ignoreVerdictForEvent(
  userId: number,
  networkId: number,
  ev: {
    nick?: string | null;
    userhost?: string | null;
    target: string;
    text?: string | null;
    type: string;
    isDm: boolean;
  },
): IgnoreVerdict {
  const compiled = ignoreRulesService.getCompiled(userId, networkId);
  if (!compiled.length) return { hide: false, nohilight: false, nonotify: false };
  return evaluateIgnores(compiled, {
    nick: ev.nick ?? null,
    userhost: ev.userhost ?? null,
    target: ev.target,
    text: ev.text ?? '',
    type: ev.type,
    isDm: ev.isDm,
  });
}

// Match state is persisted on each message at insert time (see
// ircConnection.publish), so events already arrive with matched/matchedRuleId
// populated — either from the live IRC pipeline or from rowToEvent for
// backlog reads. This decoration adds the per-broadcast `dm` and
// `notifyAlways` content signals and the derived `notify` delivery decision,
// and normalizes the match fields so non-persisted events (typing, names,
// etc.) don't surface as undefined. The raw content signals stay separate on
// the wire so clients can route toast/sound per signal type; `notify` is the
// authoritative delivery gate — the union of those signals WITH the ignore/mute
// veto folded in (see below), consulted by push delivery and by every live
// client (web toast, native buzz).
/**
 * Whether a target can carry a notify-always setting at all.
 *
 * ONE definition, consulted by `decorateMessage`'s per-event guard and by `bufferNotifyAlways`
 * below, so the guard and the hoisted lookup cannot drift into disagreeing — which would show up
 * either as a query nothing reads, or as a hoisted answer the guard then throws away.
 */
function notifyAlwaysApplies(target: string): boolean {
  // ⚠ All four channel prefixes, not just `#` (#724). `set-channel-notify-always` has accepted
  // any of them since it moved to `kindForTarget`, so a `#`-only test here meant the setting
  // could be STORED for an `&`/`+`/`!` channel and then never consulted when a message arrived —
  // the toggle looked on and did nothing.
  return isChannelTarget(target);
}

/**
 * The notify-always answer for a whole single-buffer slice, or `undefined` when the target can't
 * have one.
 *
 * ⚠ The guard matters as much as the hoist. `decorateMessage` short-circuits before the query for
 * DMs and `:server:` buffers, so hoisting unconditionally would turn ZERO queries into one for
 * exactly those slices — making the common DM backlog slower, not faster, in the name of a
 * speedup. `undefined` keeps the per-event guard the authority: the `??` it feeds is only ever
 * reached once `isChannel` has already passed, so it can never trigger the query it replaced.
 */
export function bufferNotifyAlways(
  userId: number,
  networkId: number,
  target: string,
): boolean | undefined {
  return notifyAlwaysApplies(target)
    ? getChannelNotifyAlways(userId, networkId, target)
    : undefined;
}

// `channelNotifyAlways` lets a caller that decorates MANY rows of ONE buffer
// pass the notify-always answer in, instead of paying a DB point query per row
// for a value that's constant across the slice (#679 — 52k lookups / 51.9ms on
// a 104-buffer resume, vs 19 lookups / 0.047ms hoisted). Only the DB answer is
// hoisted; the per-event guards below (type, self, channel) still run per row.
// Omit it on the single-event live path, which is what the function was written
// for, and on any slice spanning multiple buffers (search results) where the
// answer genuinely varies per row.
export function decorateMessage(
  userId: number,
  event: MessageEvent,
  channelNotifyAlways?: boolean,
): DecoratedEvent {
  const matched = !!event.matched;
  const matchedRuleId = event.matchedRuleId ?? null;
  const dm = isDirect(event) && !event.self;
  const target = event.target || '';
  const isChannel = notifyAlwaysApplies(target);
  // Only conversation can notify. Every event a connection publishes reaches
  // here — persisted or ephemeral, `names` and `typing` and `channel-modes`
  // alongside real chat — and notify-always says "every message in this
  // channel", not "every frame about it". Without this gate the bell turned
  // nicklist and lifecycle churn into notifications, and the nick-less ones
  // (a `names` republish from away-notify, a channel-scoped `error`) pushed as
  // "someone in #channel" with an empty body (#965).
  //
  // COUNTABLE_TYPES is already the "this line is conversation" set — the one a
  // channel's unread count uses — so the two can't drift into disagreeing about
  // what a user is meant to be told about. (`:server:` counts `error` on top of
  // it, which never reaches here: notifyAlwaysApplies excludes that target.) It
  // subsumes the older CTCP exclusion (request/reply/echo lines are status, and
  // running /ctcp from a notify-always channel would otherwise self-notify on
  // your own echo, #263), and leaves the DM and highlight paths exactly where
  // they were: DM_ELIGIBLE_TYPES and matchEvent's eligible types are both
  // subsets of it.
  //
  // It also takes the PERSISTED lifecycle rows — join/part/quit/nick/mode/
  // topic/kick — out of the bell. They carry a real nick, so they pushed as
  // "bob in #channel" with an empty body: a join flood in a belled channel was
  // a notification each. That's the right trade for a toggle whose promise is
  // "every message in this channel".
  const isConversation = COUNTABLE_TYPES.has(event.type);
  const notifyAlways =
    isConversation &&
    isChannel &&
    !event.self &&
    // `??`, not `||`: a hoisted `false` is a real answer and must not fall
    // through to the query it was computed to replace.
    (channelNotifyAlways ?? getChannelNotifyAlways(userId, event.networkId, target));
  // Being kicked is the one event ABOUT you that isn't conversation, so it sits
  // outside the gate above rather than inside it (#968). It's a signal in its
  // own right, not a channel one: it fires whether or not the bell is on, for
  // the same reason a DM does — the channel vanishing from your sidebar with no
  // word is the thing people were asking not to happen. ircConnection decides
  // `selfKicked`, since only it knows the nick we were wearing at the time.
  const selfKicked = event.type === 'kick' && !!event.selfKicked;
  // Content says this line is notification-worthy: a highlight, a DM, a
  // notify-always channel, or a kick of us.
  const contentNotify = (isConversation && (matched || dm || notifyAlways)) || selfKicked;
  // Fold the ignore/mute veto into `notify` so it is the single authoritative
  // "alert the user" gate every consumer can trust — push, the web toast, and
  // native clients all read this one flag instead of each re-deriving the
  // verdict (a per-channel mute leaked through to native clients that trusted
  // `notify`; issue #359). The predicate mirrors the push path exactly: a
  // hide-level or NONOTIFY rule suppresses; a NOHIGHLIGHT rule does NOT — it's
  // display-only (decideStamp already nulled `matched`, and the message stays
  // visible and counted). Recomputed per serve off the cached compiled rules,
  // so /unignore reveals reactively. Only pay for the verdict when the content
  // is otherwise notify-worthy — most backlog rows aren't, so history serves
  // stay cheap.
  // A line Lurker fetched after the fact (a history backfill, #1283) is what
  // was missed, not what just happened: it counts as unread like any row, and
  // it is never a push or a toast. halloy, goguma and gamja all keep history
  // out of their notifications the same way.
  let notify = contentNotify && !event.replay;
  if (notify) {
    const verdict = ignoreVerdictForEvent(userId, event.networkId, {
      nick: event.nick,
      userhost: event.userhost,
      target,
      text: event.text,
      type: event.type,
      isDm: dm,
    });
    if (verdict.hide || verdict.nonotify) notify = false;
  }
  return {
    ...event,
    matched,
    matchedRuleId,
    dm,
    notifyAlways,
    // `|| undefined`, not a conditional spread: `...event` may already carry a
    // raw `selfKicked`, and every other signal here OVERWRITES what came in
    // rather than letting it through. Undefined both clears a stray one and
    // drops out of JSON.stringify, so the flag costs nothing on the wire for
    // the ~every row where it doesn't apply.
    selfKicked: selfKicked || undefined,
    notify,
    kind: event.kind ?? '',
  } as DecoratedEvent;
}

// The app-scoped system buffer's target sentinel (mirrors the client's
// SYSTEM_KEY). Its buffer_reads row carries a NULL network_id.
const SYSTEM_TARGET = ':system:';

// Which system-log lines mark the system buffer unread (#355). Mirrors
// countNotableNewer's WHERE clause — keep the two in sync. 'warn' is excluded on
// purpose (a routine, auto-reconnecting disconnect logs at 'warn'), so ambient
// connectivity noise never marks the buffer unread. Gates the live read-state
// refresh so routine lifecycle lines don't fan out a no-op read-state to every tab.
function systemLineNotifies(line: LogLine): boolean {
  return line.source === 'admin' || line.source === 'control-plane' || line.level === 'error';
}

// Whether a whole-buffer NOUNREAD rule covers this DM: the ladder's "Muted"
// rung on the DM itself, or a muted network (#1192). The same predicate the
// buffer lists run (channelMutesUnread), off the same compiled set the insert
// path reads, so a mute lands in the counts the moment the rule does. A
// per-sender (masked) NOUNREAD rule deliberately does not count — that is the
// insert-time unread accounting #359 deferred.
function dmMutesUnread(userId: number, networkId: number, target: string): boolean {
  return channelMutesUnread(ignoreRulesService.getCompiled(userId, networkId), target);
}

function computeUnreadFor(
  userId: number,
  networkId: number | null,
  target: string,
  lastReadId: number,
) {
  // System buffer: no network, and its content lives in system_messages (not
  // messages), so unread is the count of notable lines the user hasn't seen.
  // Notable lines double as highlights so the LURKER row lights up for them.
  if (networkId == null && target === SYSTEM_TARGET) {
    const unread = countNotableNewer(userId, lastReadId);
    return { lastReadId: lastReadId || 0, unread, highlights: unread, highlightsCapped: false };
  }
  const nid = networkId as number;
  // The server pseudo-buffer applies a notability filter (#470): routine
  // Lurker-generated connection-status notices don't mark it unread, but errors,
  // inbound notices, and closed-buffer mirrors do. Channels/DMs count normally.
  // With reply threads on, a channel's thread reply counts here only as a
  // highlight (#1225, THREADS_HIDDEN_SQL): the channel hides it, its thread
  // counts it. Threads are a channel feature: a DM keeps every line.
  const unread = countUnread(nid, target, lastReadId, {
    threadsHidden: !isDmTarget(target) && threadsHiddenFor(userId),
  });
  // A DM is inherently a mention of you, so — like the system buffer — every
  // unread line counts as a highlight. This lights the buffer-list row up in
  // the highlight color and shows the ● badge, surfacing unread DMs above
  // ordinary channel traffic. Display-only: notification/push decisions are
  // made per-message in highlightEngine and are unaffected. Channels keep their
  // real mention-only highlight count (an indexed query).
  //
  // A MUTED DM is the exception (#1192). Every client renders a muted buffer
  // as "highlights only" — that is what makes a muted channel go quiet while a
  // mention still badges — so a DM whose every line is a highlight could not be
  // muted at all: Muted looked exactly like Nothing. Withholding the promotion
  // here hands a muted DM the channel rule: plain lines are plain unread (which
  // the clients already hide), and only a real highlight-rule match badges.
  // Decided server-side so the three clients, the push badge total and the
  // snapshot all agree without re-deriving the mute each.
  let highlights = 0;
  if (unread > 0) {
    highlights =
      isDmTarget(target) && !dmMutesUnread(userId, nid, target)
        ? unread
        : countHighlightsNewer(nid, target, lastReadId);
  }
  return {
    lastReadId: lastReadId || 0,
    unread,
    highlights,
    highlightsCapped: false,
  };
}

// One yield per buffer.
export interface UserBufferTarget {
  networkId: number | null; // null == the app-scoped system buffer
  target: string;
  // buffers(id) — null only for the defensive no-row yield (a live-joined
  // channel the registry forgot mid-session).
  bufferId: number | null;
  conn: IrcConnection | null; // the live connection, or null (offline / system)
}

// THE single source of "which buffers belong in this user's client store". Every
// site that has to walk a user's whole buffer set — the connect snapshot's live
// loop, buildOfflineBacklogFrames, and the push-badge total — used to hand-roll
// this walk and re-derive the system / :server: / closed-vs-joined carve-outs
// slightly differently, which let the PWA app-icon badge total drift from the
// in-app count (#454). Now they all iterate this generator, so the set can't
// diverge.
//
// The set is the buffers registry: the app-scoped system buffer (networkId
// null, uncloseable) first, then per network its :server: pseudo-buffer
// (uncloseable, synthesized — no row) followed by that network's open buffer
// rows. A closed row hides its buffer unless the channel is currently joined
// (join-precedence, matching the live filter's channel-joined reopen: in the
// close→PART-echo window the buffer is still materially there). A live-joined
// channel with no row at all (its row was forgotten mid-session) is yielded
// defensively so the sidebar can never lose a channel the user is actually in.
// `conn` is the live connection or null so callers can choose shell-vs-backlog
// without re-deriving liveness. Rows exist independently of history, so a
// never-spoken empty buffer is still enumerated — the client counts it from
// lastReadId 0, and callers use getReadState (defaults to 0) the same way.
export function* eachUserBufferTarget(userId: number): Generator<UserBufferTarget> {
  const liveById = new Map<number, IrcConnection>(
    ircManager.listConnections(userId).map((c) => [c.network.id, c]),
  );
  // One pass over the registry sorts rows into per-network lists AND harvests
  // the sentinel row ids — the walk yields sentinels in their own fixed slots,
  // so their registry copies are skipped from the lists but their ids ride
  // along rather than costing a resolve per network.
  let systemBufferId: number | null = null;
  const serverBufferIdByNetwork = new Map<number, number>();
  const rowsByNetwork = new Map<number, BufferStateRow[]>();
  for (const row of listBufferStatesForUser(userId)) {
    if (row.networkId == null) {
      if (row.target === SYSTEM_TARGET) systemBufferId = row.id;
      continue; // app-scoped rows are yielded in the fixed slot below
    }
    if (row.target.startsWith(':')) {
      if (row.target === `:server:${row.networkId}`) {
        serverBufferIdByNetwork.set(row.networkId, row.id);
      }
      continue;
    }
    let list = rowsByNetwork.get(row.networkId);
    if (!list) rowsByNetwork.set(row.networkId, (list = []));
    list.push(row);
  }
  // System buffer first — app-scoped (networkId null), uncloseable.
  yield { networkId: null, target: SYSTEM_TARGET, bufferId: systemBufferId, conn: null };
  for (const net of listNetworksForUser(userId)) {
    const conn = liveById.get(net.id) ?? null;
    yield {
      networkId: net.id,
      target: `:server:${net.id}`,
      bufferId: serverBufferIdByNetwork.get(net.id) ?? null,
      conn,
    };
    // One folded view of the live channel set per network: both probes below
    // compare against registry folds (per-network since #707), and the
    // channels map's own keys are legacy-lowercased wire names, which diverge
    // from those folds on a declared network ('#a[b]' joined vs '#a{b}'
    // stored). Probing the map raw double-yielded the bracket variants.
    const joinedFolded = conn
      ? new Set(Array.from(conn.channels.values(), (ch) => foldTargetFor(net.id, ch.name)))
      : undefined;
    const seen = new Set<string>();
    for (const row of rowsByNetwork.get(net.id) ?? []) {
      seen.add(row.targetFolded);
      if (row.state === 'closed' && !joinedFolded?.has(row.targetFolded)) continue;
      yield { networkId: net.id, target: row.target, bufferId: row.id, conn };
    }
    if (conn) {
      for (const ch of conn.channels.values()) {
        if (!seen.has(foldTargetFor(net.id, ch.name))) {
          // Defensive: a live-joined channel whose row was forgotten
          // mid-session — genuinely no id to carry.
          yield { networkId: net.id, target: ch.name, bufferId: null, conn };
        }
      }
    }
  }
}

// Every buffer's read-state again, for a change that moves the counts without
// moving a pointer (the reply-threads setting, #1225). One frame per buffer,
// the shape the live path sends.
function rebroadcastAllReadState(userId: number): void {
  for (const { networkId, target, bufferId } of eachUserBufferTarget(userId)) {
    broadcastReadState(
      userId,
      networkId,
      target,
      getReadState(userId, networkId, target),
      bufferId,
    );
  }
}

// App-wide unread-highlight total for a user — the number the PWA app-icon badge
// shows while no client is open (#451). Must equal the client's `totalHighlights`
// getter (sum of every store buffer's `highlighted`), so it counts highlights
// over exactly the buffer set eachUserBufferTarget enumerates — the same set the
// snapshot ships. :server: pseudo-buffers are enumerated but isDmTarget excludes
// them, so they get no DM=unread shortcut — their only highlights are genuine
// mention-rule matches against server-notice text (normally none), which the
// client's snapshot counts identically, so the totals still agree. Only called on
// push delivery (no visible client), so the per-buffer indexed counts are cheap;
// computeUnreadFor skips the highlight query entirely when a buffer has no unread.
export function computeTotalHighlights(userId: number): number {
  let total = 0;
  for (const { networkId, target } of eachUserBufferTarget(userId)) {
    total += computeUnreadFor(
      userId,
      networkId,
      target,
      getReadState(userId, networkId, target),
    ).highlights;
  }
  return total;
}

// Single source of the "is this buffer joined?" rule: a #channel counts as
// joined only while a live connection is tracking it; DMs and the server
// pseudo-buffer have no join concept, so they always count as joined (never
// dimmed). `conn` is optional — an offline network passes none, which folds a
// #channel to parted. Centralized so the four snapshot/backlog sites can't drift
// (channel-case folding already bit this codebase — see #289/#269).
function channelJoined(target: string, conn?: JoinedProbe | null): boolean {
  return isChannelTarget(target) ? !!conn?.isChannelJoined(target) : true;
}

// The one membership surface (IrcConnection.isChannelJoined): fold-aware per
// the network's declared CASEMAPPING, so a refold-merged registry spelling
// still reads joined, and a Unicode case-twin on an ascii network doesn't.
// Never probe conn.channels with `.has(x.toLowerCase())` here — the map is
// keyed by legacy-lowercased wire names, which is the pre-#707 rule.
interface JoinedProbe {
  isChannelJoined(name: string): boolean;
}

// The per-buffer read/unread/cleared block shared by every backlog frame
// (buildBufferBacklog, buildBufferShell, the snapshot loop). `precomputed` lets
// the snapshot's hot path pass the values it already has from the bulk
// listReadStateForUser / listClearedStateForUser maps, so it doesn't re-issue a
// getReadState + getClearedState point query per buffer (the O(buffers) cost the
// shell optimization is meant to avoid). computeUnreadFor still runs per buffer —
// it's the unread count and has no bulk form.
function bufferStateFields(
  userId: number,
  networkId: number | null,
  target: string,
  precomputed?: {
    lastReadId?: number;
    cleared?: { clearedBeforeId: number; clearedAt: string | null };
    /** The buffer's id when the caller already holds it (the snapshot walk
     *  carries it); otherwise resolved here — one idx_buffers_key seek. */
    bufferId?: number | null;
  },
): {
  bufferId: number | null;
  lastReadId: number;
  unread: number;
  highlights: number;
  highlightsCapped: boolean;
  clearedBeforeId: number;
  clearedAt: string | null;
} {
  // `bufferId` rides every backlog variant: the connect burst doubles as the
  // client's id⇄name directory (docs/CLIENT_PROTOCOL.md §5.2). null only for
  // the defensive no-row case (a live-joined channel the registry forgot).
  const bufferId =
    precomputed?.bufferId !== undefined
      ? precomputed.bufferId
      : (resolveBuffer(userId, networkId, target)?.id ?? null);
  const lastReadId = precomputed?.lastReadId ?? getReadState(userId, networkId, target);
  const counts = computeUnreadFor(userId, networkId, target, lastReadId);
  const cleared = precomputed?.cleared ?? getClearedState(userId, networkId, target);
  return {
    bufferId,
    lastReadId: counts.lastReadId,
    unread: counts.unread,
    highlights: counts.highlights,
    highlightsCapped: counts.highlightsCapped,
    clearedBeforeId: cleared.clearedBeforeId,
    clearedAt: cleared.clearedAt,
  };
}

// Builds a one-off `backlog` frame for a single buffer — used when a closed
// buffer is reopened (the user clicked its channel name). Unlike the snapshot
// loop this ignores the resume cursor and always ships the recent slice; the
// client dedupes by id, so it's safe even if the buffer is already open.
// `countBy` is the same knob `history` carries (#10) and matters for the same
// reason: for a client that hydrates with `open-buffer` rather than
// `{mode:'latest'}` — iOS does — this frame IS the first screenful, so sizing it
// in stored rows is what leaves a netsplit-heavy channel looking blank on open.
// Defaults to 'event' so the snapshot's offline `:server:` frames (which have no
// caller to ask) are untouched.
export function buildBufferBacklog(
  userId: number,
  networkId: number,
  target: string,
  countBy: PageUnit = 'event',
): WsPayload {
  const conn = ircManager.getConnection(userId, networkId);
  const rows = listMessagesCounted(networkId, target, countBy, { limit: 200 });
  const notifyAlways = bufferNotifyAlways(userId, networkId, target);
  const events = rows.map((e) => decorateMessage(userId, e, notifyAlways));
  const oldestId = rows.length ? (rows[0].id ?? 0) : 0;
  return {
    kind: 'backlog',
    networkId,
    target,
    events,
    // Always the recent slice, never a gap — see the header comment.
    mode: 'replace' satisfies BacklogMode,
    // This frame answers `open-buffer`, i.e. it is a client's ONE hydrate of this
    // buffer, and omitting this field stranded the empty case forever.
    //
    // A shell is `events: [] + hasMoreOlder: true`, and a client that can't see
    // `hasMoreOlder` has to assume the shell reading — anything else would mark a
    // buffer hydrated that isn't and render it permanently blank. So on a buffer
    // with no messages this frame (`events: []`, field absent) was indistinguishable
    // from "fetch me later": the client stayed unhydrated, sat on its loading
    // spinner, and never asked again because it had already spent its one request.
    // Non-empty buffers hid the bug — any event at all reads as hydrated.
    hasMoreOlder: oldestId > 0 && hasOlderRow(networkId, target, oldestId),
    speakers: listSpeakers(networkId, target),
    joined: channelJoined(target, conn),
    ...bufferStateFields(userId, networkId, target),
    ...inputHistoryFields(userId, networkId, target, INPUT_HISTORY_SLICE),
  };
}

// Lightweight `backlog` frame for a buffer we're NOT hydrating up front: the
// buffer row + its read/unread/cleared state, but NO message rows (`events: []`)
// and no input history. Deliberately skips the per-buffer listMessages/
// listSpeakers/inputHistory reads — those are the bulk of the synchronous
// snapshot cost. Used for offline-network buffers AND, on a FRESH connect (empty
// client, no active buffer), for online channel/DM buffers too: Lurker never
// auto-focuses a buffer on load, so shipping any message backlog is wasted work.
// `hasMoreOlder: true` makes the client treat it as an unhydrated shell: the
// first time the user opens it, activate() fires reattachToLive → a 'history'
// mode:'latest' fetch that fills it from the DB on demand (the same lazy path a
// brand-new buffer uses). Unread counts come from indexed queries, so the
// sidebar badge stays correct without touching the message body. `joined` is
// passed in because it differs by caller (offline = parted; online = the live
// connection's current membership).
export function buildBufferShell(
  userId: number,
  networkId: number,
  target: string,
  joined: boolean,
  precomputed?: {
    lastReadId?: number;
    cleared?: { clearedBeforeId: number; clearedAt: string | null };
    bufferId?: number | null;
  },
): WsPayload {
  return {
    kind: 'backlog',
    networkId,
    target,
    events: [],
    // Deliberately OMIT `speakers` and `inputHistory` (rather than shipping []).
    // The client applies both under a presence guard — `if (speakers !==
    // undefined)` and truthy `if (payload.inputHistory)` — so an empty array is
    // read as "replace with nothing" and would WIPE existing state on a
    // re-snapshot (e.g. an isFreshNetwork reconnect re-shells a buffer the client
    // still holds speakers/recall for). Omitting them makes the client keep what
    // it has; a brand-new shell buffer defaults to empty locally anyway. On open,
    // reattachToLive's 'history' latest reply re-seeds both.
    joined,
    // Shell marker: no messages loaded yet, but there IS history to fetch on
    // open. The client's empty-seed branch honors this flag (see replaceBacklog).
    hasMoreOlder: true,
    // The empty `events` above is "nothing shipped", NOT "this buffer is empty".
    // 'shell' says so on the wire so a client can't read it as replace-with-
    // empty and wipe a buffer it already hydrated.
    mode: 'shell' satisfies BacklogMode,
    ...bufferStateFields(userId, networkId, target, precomputed),
  };
}

// Upper bound on how many missed rows a resume frame ships per buffer. Wider
// than the first-connect default so a normal flap fills in one shot, but
// bounded so a long disconnect can't produce an unbounded payload.
export const RESUME_GAP_CAP = 500;
// When the gap exceeds the cap we fall back to a fresh latest slice; size it
// to match the first-connect default.
export const RESUME_LATEST_LIMIT = 200;

// Per-buffer input-history slice shipped for up-arrow recall (on a :server:
// backlog, a resume frame, or a shell's 'history' latest hydrate). This is the
// recall DEPTH, not a first page: there is no client verb to fetch older input
// history, so entries beyond this slice are simply not reachable via up-arrow.
// Kept modest because it's N rows PER buffer on the connect path.
const INPUT_HISTORY_SLICE = 50;

// A synchronous snapshot slower than this is logged (console only) — it's a
// direct measure of how long the event loop was blocked serving one connect,
// the thing that starves IRC socket I/O when it gets large.
// A snapshot slower than this logs a per-phase breakdown. Env-tunable so a fast
// local/dev instance (which normally never crosses 250ms) can log every snapshot
// for comparison — e.g. LURKER_SNAPSHOT_SLOW_MS=0 in .env.
// One `snapshot` frame at or past this is warned about on its own, whatever it
// took to build (lurker#1292). Half of what iOS reads by default.
const SNAPSHOT_LARGE_BYTES = 512 * 1024;
const SNAPSHOT_SLOW_MS = (() => {
  const raw = Number(process.env.LURKER_SNAPSHOT_SLOW_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 250;
})();

// Per-phase timing of one snapshot, so a slow one says WHERE the time went
// (member-list blob vs seeds vs the per-buffer loop vs offline frames) instead
// of just a total. See the sendSnapshot wrapper's log.
interface SnapshotBreakdown {
  bufferCount: number;
  snapshotBytes: number; // the one `snapshot` frame, serialized
  fresh: boolean; // true = fresh connect → online loop shipped shells, not resume frames
  networksMs: number; // ircManager.snapshotForUser (per-network state; member lists left it in #1292)
  seedsMs: number; // drafts/system + the bulk read/cleared/closed maps
  onlineMs: number; // the live per-buffer loop (shells: unread counts; resume: +reads/speakers)
  offlineMs: number; // buildOfflineBacklogFrames
  // Online-loop op split (the rest of onlineMs is sends/input-history/overhead).
  // These are ms-resolution and each rounds independently, so treat as
  // approximate; `rest` is clamped at 0 in the log to avoid rounding negatives.
  // ≈computeUnreadFor plus a little frame/state-field assembly — read/cleared
  // lookups are NOT included (the loop passes precomputed values).
  unreadMs: number; // shell: buildBufferShell; resume: bufferStateFields
  sliceMs: number; // buildResumeSlice — message reads + decorate (resume path only)
  // Offline split: :server: buffers ship a REAL backlog read (server), all
  // other offline buffers ship shells whose cost is dominated by
  // computeUnreadFor — a large shells number usually means unread COUNT scans
  // (e.g. detached read pointers counting whole histories from lastReadId 0).
  offlineServerMs: number;
  offlineShellMs: number;
}

// Decide the slice a resume snapshot ships for ONE buffer.
//
// Normal case: ship just the gap the client missed (id > sinceId). The client
// appends it to its existing tail (replaceBacklog's gap-fill path).
//
// The catch: that gap is capped at RESUME_GAP_CAP to bound the payload, and
// the client only retains MAX_PER_BUFFER rows anyway. So if the buffer took on
// MORE than the cap while the client was away, appending the oldest slice of
// the gap would splice a PERMANENT hole between the client's stale tail and the
// live tail (the dropped middle is never re-sent — fanOut only carries events
// created after reconnect). That's issue #205: a "big gap" only a full reload
// clears. Because message ids are a single global sequence, the client can't
// detect the hole from id-sparseness alone (a quiet buffer is legitimately
// sparse) — only the server knows it truncated. So when we detect truncation we
// ship the LATEST contiguous slice instead and flag `reset`, telling the client
// to replace the buffer wholesale (land on live tail, page upward for older)
// rather than append into a gap.
export function buildResumeSlice(
  userId: number,
  networkId: number,
  target: string,
  sinceId: number,
): { events: DecoratedEvent[]; reset: boolean; mode: BacklogMode; hasMoreOlder: boolean } {
  // One query for the whole slice, whichever branch below ships it (#679).
  const notifyAlways = bufferNotifyAlways(userId, networkId, target);
  if (sinceId > 0) {
    // Ask whether the gap overflows BEFORE reading it. The truncation test used to
    // be "read RESUME_GAP_CAP rows, and if we filled the cap, is there another one
    // after the last?" — which meant a buffer that overflowed paid for a full
    // capped read plus a decorate pass, then discarded every row and re-read a
    // latest slice. That is the common case on a busy account after any real
    // disconnect (every channel overflows), so the discarded work dominated the
    // resume path. hasMoreThan settles the same question with one index-only
    // probe. Equivalent by construction: "more than CAP rows exist after the
    // cursor" is exactly what the old length-plus-hasNewerRow pair detected.
    if (!hasMoreThan(networkId, target, sinceId, RESUME_GAP_CAP)) {
      const gap = listMessages(networkId, target, { afterId: sinceId, limit: RESUME_GAP_CAP });
      // hasMoreOlder must be accurate even though a LOADED buffer ignores it
      // (gap-fill just appends): a client holding this buffer only as an empty
      // SHELL (the fresh-connect optimization) empty-seeds from this frame, and a
      // false here would leave it unopenable (activate()'s lazy-fetch is gated on
      // hasMoreOlder). Anchor "is there older?" at the gap's oldest row, or just
      // past the cursor when the gap is empty (then all the buffer's history is
      // older than what we shipped).
      const anchor = gap.length ? (gap[0].id ?? sinceId + 1) : sinceId + 1;
      return {
        events: gap.map((e) => decorateMessage(userId, e, notifyAlways)),
        reset: false,
        mode: 'append',
        hasMoreOlder: hasOlderRow(networkId, target, anchor),
      };
    }
    // Truncated: fall through to the latest-slice replace below.
  }
  const latest = listMessages(networkId, target, { limit: RESUME_LATEST_LIMIT });
  const oldestId = latest.length ? (latest[0].id ?? 0) : 0;
  return {
    events: latest.map((e) => decorateMessage(userId, e, notifyAlways)),
    // Only signal a replace on a real resume. First connect (sinceId<=0) lands
    // on the client's empty-buffer seed path, which already replaces — flagging
    // reset there is harmless but needlessly noisy.
    reset: sinceId > 0,
    // ...but `mode` says what the frame MEANS, not what's noisy, and both
    // branches here mean the same thing: this slice stands alone, replace with
    // it. That divergence is exactly why `reset` alone was never decodable —
    // `reset:false` reads as "append" for the gap branch above and as "replace"
    // here, and only the out-of-band `sinceId` told them apart.
    mode: 'replace',
    hasMoreOlder: oldestId > 0 && hasOlderRow(networkId, target, oldestId),
  };
}

// Map a system line (LogLine or persisted row — same shape) to the MessageEvent
// wire shape network lines use, so the system buffer rides the unified backlog/
// irc/history frames instead of the old system-log path (#355). This is the
// former client `systemLogToMessage`, relocated server-side so the wire is
// identical; type 'system' + originNetworkId drive the prefix-column rendering.
export function systemLineToEvent(line: {
  id: number;
  ts: string;
  level: string;
  scope: string;
  source: string;
  text: string;
  fields: Record<string, unknown> | null;
}): WsPayload {
  const fields = line.fields;
  const originNetworkId = fields && typeof fields.networkId === 'number' ? fields.networkId : null;
  return {
    id: line.id,
    networkId: null,
    originNetworkId,
    target: SYSTEM_TARGET,
    type: 'system',
    nick: null,
    text: line.text,
    time: line.ts,
    level: line.level,
    scope: line.scope,
    source: line.source,
  };
}

// The system buffer's 'backlog' frame. Deliberately ignores the socket's
// `?since` cursor: system_messages has its OWN id sequence, independent of the
// `messages` table the cursor tracks, so a network sinceId is meaningless here.
// Instead it always ships the latest slice and lets the client's per-buffer
// gap-fill (replaceBacklog dedupes against the system buffer's own max id)
// reconcile on reconnect — exactly what the old system-log snapshot did. No
// speakers / input history; read & cleared state are null-keyed already (#355).
export function buildSystemBacklog(userId: number): WsPayload {
  const rows = listSystemMessages(userId, { limit: RESUME_LATEST_LIMIT });
  const oldestId = rows.length ? rows[0].id : 0;
  const lastRead = getReadState(userId, null, SYSTEM_TARGET);
  const counts = computeUnreadFor(userId, null, SYSTEM_TARGET, lastRead);
  const cleared = getClearedState(userId, null, SYSTEM_TARGET);
  return {
    kind: 'backlog',
    networkId: null,
    target: SYSTEM_TARGET,
    // The app-scoped sentinel row's id (minted at account creation) — the
    // system console speaks the same id-keyed dialect as every other buffer.
    bufferId: resolveBuffer(userId, null, SYSTEM_TARGET)?.id ?? null,
    events: rows.map(systemLineToEvent),
    speakers: [],
    joined: true,
    lastReadId: counts.lastReadId,
    unread: counts.unread,
    highlights: counts.highlights,
    highlightsCapped: counts.highlightsCapped,
    clearedBeforeId: cleared.clearedBeforeId,
    clearedAt: cleared.clearedAt,
    inputHistory: [],
    // `reset:false` here has ALWAYS meant "replace" — the system buffer ships a
    // standalone latest slice and never a gap (it ignores the socket's ?since
    // cursor, having its own id sequence). Kept as-is for old clients; `mode`
    // states the real contract.
    reset: false,
    mode: 'replace' satisfies BacklogMode,
    hasMoreOlder: oldestId > 0 && hasOlderSystem(userId, oldestId),
  };
}

// Build the `history` reply for a system-buffer page request — the system-side
// counterpart to the network 'around'/'after'/'latest'/'before' handling, with
// the same reply shapes so the client's history dispatch is identical. Returns
// an `{kind:'error'}` payload for a bad anchor/after id. Extracted (and pure
// over system_messages) so it's unit-testable; the WS handler just sends it (#355).
export function buildSystemHistoryReply(userId: number, msg: WsPayload): WsPayload {
  const limit = Math.min(Math.max(Number(msg.limit) || 100, 1), 500);
  const mode = typeof msg.mode === 'string' ? msg.mode : 'before';
  const base = {
    kind: 'history',
    networkId: null,
    target: SYSTEM_TARGET,
    bufferId: resolveBuffer(userId, null, SYSTEM_TARGET)?.id ?? null,
    mode,
    token: msg.token ?? null,
    speakers: [] as never[],
  };
  if (mode === 'around') {
    const anchorId = Number(msg.anchorId);
    if (!Number.isInteger(anchorId) || anchorId <= 0) {
      return { kind: 'error', text: 'invalid anchorId' };
    }
    const slice = listSystemMessagesAround(userId, anchorId, limit);
    return {
      ...base,
      anchorId,
      events: slice.events.map(systemLineToEvent),
      hasMoreOlder: slice.hasMoreOlder,
      hasMoreNewer: slice.hasMoreNewer,
      anchorMissing: 'anchorMissing' in slice ? !!slice.anchorMissing : false,
      hasMore: slice.hasMoreOlder,
      before: null,
    };
  }
  if (mode === 'after') {
    const afterId = Number(msg.afterId);
    if (!Number.isInteger(afterId) || afterId < 0) {
      return { kind: 'error', text: 'invalid afterId' };
    }
    const rows = listSystemMessages(userId, { afterId, limit });
    const newestId = rows.length ? rows[rows.length - 1].id : afterId;
    return {
      ...base,
      afterId,
      events: rows.map(systemLineToEvent),
      hasMoreNewer: hasNewerSystem(userId, newestId),
      hasMoreOlder: true,
      hasMore: true,
      before: null,
    };
  }
  if (mode === 'latest') {
    const rows = listSystemMessages(userId, { limit });
    const oldestId = rows.length ? rows[0].id : 0;
    const more = oldestId > 0 && hasOlderSystem(userId, oldestId);
    return {
      ...base,
      events: rows.map(systemLineToEvent),
      hasMoreOlder: more,
      hasMoreNewer: false,
      hasMore: more,
      before: null,
    };
  }
  // 'before' (default): page older.
  const before = msg.before ? Number(msg.before) : undefined;
  const rows = listSystemMessages(userId, { before, limit });
  const oldestId = rows.length ? rows[0].id : 0;
  const more = oldestId > 0 && hasOlderSystem(userId, oldestId);
  return {
    ...base,
    before: msg.before || null,
    events: rows.map(systemLineToEvent),
    hasMoreOlder: more,
    hasMoreNewer: false,
    hasMore: more,
  };
}

// Backlog frames for every network the user owns that has NO live connection —
// a paused account (the is_paused gate forbids connecting), a manually
// disconnected network (stopNetwork deletes the connection), or one that was
// never autoconnected. The live snapshot path is connection-driven, so without
// these frames an offline network's persisted buffers stay invisible until a
// connection exists — which a paused user can never establish. Reuses
// buildBufferBacklog, which reads purely from the DB and reports joined:false
// when no connection is tracking the channel.
// The frame for one offline buffer. The server pseudo-buffer ships its real
// recent slice (one cheap read per network, and it's where the disconnect reason
// the user wants lives); channel/DM buffers ship as lazy-load shells — that's
// where the read cost and buffer count actually pile up on a long-lived account.
// No live conn, so channelJoined folds #channels to parted and DMs to joined
// (they never dim). Shared by buildOfflineBacklogFrames and the snapshot's single
// enumeration pass so the offline carve-out lives in exactly one place.
function buildOfflineFrame(
  userId: number,
  networkId: number,
  target: string,
  bufferId: number | null = null,
): WsPayload {
  return target.startsWith(':server:')
    ? buildBufferBacklog(userId, networkId, target)
    : buildBufferShell(userId, networkId, target, channelJoined(target), { bufferId });
}

// `targets` lets the snapshot hand in the enumeration it already materialized for
// the live loop, so a connect snapshot walks eachUserBufferTarget — and its
// listBufferStatesForUser/listNetworksForUser DB reads — exactly ONCE instead
// of once here and once in the live loop. Standalone callers (tests) omit it
// and get a fresh walk.
export function buildOfflineBacklogFrames(
  userId: number,
  targets: Iterable<UserBufferTarget> = eachUserBufferTarget(userId),
  timings?: { serverMs: number; shellMs: number },
): WsPayload[] {
  const frames: WsPayload[] = [];
  for (const { networkId, target, bufferId, conn } of targets) {
    // Offline backlog only: the app-scoped system buffer ships via its own frame,
    // and live networks are handled by the snapshot's live loop. eachUserBufferTarget
    // has already applied the closed-flag carve-out (nothing is joined offline, so
    // there's no autorejoin race to defend against here — unlike the live loop).
    if (networkId == null || conn) continue;
    const t0 = timings ? Date.now() : 0;
    frames.push(buildOfflineFrame(userId, networkId, target, bufferId));
    if (timings) {
      const dt = Date.now() - t0;
      if (target.startsWith(':server:')) timings.serverMs += dt;
      else timings.shellMs += dt;
    }
  }
  return frames;
}

// The pins-changed frame's dual payload: `pinned` (names, the original wire
// shape) and `pinnedIds` (parallel-indexed buffer ids) from one read.
export function pinsChangedFrame(userId: number, networkId: number): WsPayload {
  const rows = listPinnedWithIds(userId, networkId);
  return {
    kind: 'pins-changed',
    networkId,
    pinned: rows.map((r) => r.target),
    pinnedIds: rows.map((r) => r.bufferId),
  };
}

// Unfavorite and tell the user's devices. A friend leaving Friends also comes
// off the caller-ID accept list, if Lurker put them there (#1181).
function dropFavorite(userId: number, networkId: number, target: string): void {
  if (!unfavoriteBuffer(userId, networkId, target)) return;
  fanOut(userId, favoritesChangedFrame(userId));
  ircManager.getConnection(userId, networkId)?.unacceptFriend(target);
}

// The user's full favorites list in global order — one frame shape for the
// connect-burst seed and every later correction (clients replace wholesale,
// so a handler written for either covers both). Entry objects rather than
// pins' parallel arrays: favorites span networks, so each entry needs its own
// networkId and the parallel-array shape was pins-only back-compat anyway.
export function favoritesChangedFrame(userId: number): WsPayload {
  return { kind: 'favorites-changed', favorites: listFavoritesForUser(userId) };
}

// The user's custom categories (#1531), whole and in sidebar order, each with
// its buffers: one frame for the connect burst and for every change after it,
// replaced wholesale as favorites-changed is.
export function categoriesChangedFrame(userId: number): WsPayload {
  return {
    kind: 'categories-changed',
    categories: listCategoriesForUser(userId),
    // The folds of the built-in sections ride along: the same kind of state.
    sections: listSectionFolds(userId),
  };
}

// Take a buffer out of its category and tell the user's devices. One home per
// buffer: a favorite, a pin and a close each call this.
function dropCategory(userId: number, networkId: number, target: string): void {
  if (!uncategorizeBuffer(userId, networkId, target)) return;
  fanOut(userId, categoriesChangedFrame(userId));
}

// File the buffer a verb names in a category, or take it out of its own
// (`null`). Says nothing about categories itself: the caller sends the frame,
// written or not.
function fileBuffer(userId: number, msg: WsPayload, categoryId: number | null): void {
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  // The server and system pseudo-buffers are not rows to file anywhere.
  if (!networkId || !target || target.startsWith(':')) return;
  if (categoryId === null) {
    uncategorizeBuffer(userId, networkId, target);
    return;
  }
  if (!setBufferCategory(userId, networkId, target, categoryId)) return;
  // One home per buffer: it shows in the category, so a favorite or a pin
  // left under it would be a placement nobody can see.
  dropFavorite(userId, networkId, target);
  if (unpinBufferCaseInsensitive(userId, networkId, target)) {
    fanOut(userId, pinsChangedFrame(userId, networkId));
  }
}

// The user's followed reply threads (#1225), whole — one frame shape for the
// connect seed and every change after it (a thread followed, a reply in one,
// read), like favorites-changed. The server does the counting so tabs agree.
export function threadsChangedFrame(userId: number): WsPayload {
  return { kind: 'threads-changed', threads: listFollowedThreads(userId) };
}

// The list is rebuilt (a few reads per follow) and fanned out whole, so a burst
// of replies — a bridge answering in a thread the user is in — sends it once
// per event-loop turn, not once per line.
const threadsChangedPending = new Set<number>();
// A large merge's history has all arrived (#1307, db/bufferMergeDrain.ts).
// The read-state and thread list sent with the merge were counted over the
// part that had: serve them again, now that they are right. Not another
// buffer-renamed: clients were told of the merge once.
onMergeDrained((survivorId) => {
  const buf = getBufferById(survivorId);
  if (!buf || buf.state !== 'open') return;
  broadcastReadState(
    buf.userId,
    buf.networkId,
    buf.target,
    getReadState(buf.userId, buf.networkId, buf.target),
    buf.id,
  );
  scheduleThreadsChanged(buf.userId);
});

// A deep buffer's unread count has been built (#1436, services/unreadFiller.ts).
// What its badge showed until now was the capped walk: serve the whole number.
onUnreadFilled((bufferId) => {
  const buf = getBufferById(bufferId);
  if (!buf || !socketsByUser.has(buf.userId)) return;
  // Not for a closed buffer the sidebar doesn't hold: a client would
  // re-materialize it from the frame (#319). Closed but still joined is shown.
  if (buf.state === 'closed') {
    const conn = ircManager.listConnections(buf.userId).find((c) => c.network.id === buf.networkId);
    if (!conn?.isChannelJoined(buf.target)) return;
  }
  broadcastReadState(
    buf.userId,
    buf.networkId,
    buf.target,
    getReadState(buf.userId, buf.networkId, buf.target),
    buf.id,
  );
});

function scheduleThreadsChanged(userId: number): void {
  if (threadsChangedPending.has(userId)) return;
  threadsChangedPending.add(userId);
  setImmediate(() => {
    threadsChangedPending.delete(userId);
    fanOut(userId, threadsChangedFrame(userId));
  });
}

// Resolve a verb's optional id-form buffer address (docs/CLIENT_PROTOCOL §6):
// a numeric `msg.bufferId` wins over `(networkId, target)` and is validated
// for ownership. Returns the resolved address, `null` for an id that doesn't
// resolve to this user's buffer (callers DROP the verb — same path as an
// unknown name), or `undefined` when no id was supplied (fall back to names).
function verbBuffer(
  userId: number,
  msg: WsPayload,
): { networkId: number | null; target: string; bufferId: number } | null | undefined {
  if (typeof msg.bufferId !== 'number') return undefined;
  const b = requireBufferForUser(userId, msg.bufferId);
  if (!b) return null;
  return { networkId: b.networkId, target: b.target, bufferId: b.id };
}

// A buffer the user closed and isn't currently joined to is hidden from the
// sidebar; broadcasting a read-state frame for it would resurrect it (#319).
// The closed set is folded `${networkId}::${folded}` keys built from the
// buffers registry (closedBufferKeySet); fold the target the same way —
// per-network since #707, so 'john^' probes the 'john~' key an rfc1459
// network stored (servers also hand us inconsistently-cased names, #289). A
// currently-joined channel always beats a stale closed flag (defensive
// against autorejoin/state races). The joined probe is the RAW membership
// scan, not `channelJoined`: that helper answers true for anything that
// isn't '#'-prefixed — right for the display field it feeds (a DM is always
// "joined"), but here it would exempt every closed DM from hiding, and its
// '#'-only test would strip the joined-beats-closed defense from '&'/'+'/'!'
// channels, which the membership map covers regardless of prefix.
function isHiddenClosedBuffer(
  closed: Set<string>,
  conn: JoinedProbe | null | undefined,
  networkId: number,
  target: string,
): boolean {
  return (
    closed.has(`${networkId}::${foldTargetFor(networkId, target)}`) &&
    !conn?.isChannelJoined(target)
  );
}

// The folded closed-buffer key set for isHiddenClosedBuffer, from the registry.
function closedBufferKeySet(userId: number): Set<string> {
  const set = new Set<string>();
  for (const row of listBufferStatesForUser(userId)) {
    if (row.state === 'closed' && row.networkId != null) {
      set.add(`${row.networkId}::${row.targetFolded}`);
    }
  }
  return set;
}

// Handles a client `open-buffer` request (a clicked channel name). Resolves
// the requested target against the buffers registry — folded, since IRC names
// are case-insensitive but rows store one canonical casing. A row with
// persisted history (even a closed one) is reopened and re-seeded without a
// re-JOIN; a channel with no history is one we've never sat in — a bare
// registry row can exist for it (a config-seeded autojoin entry), but there is
// nothing to show, so it gets joined and surfaces on the echo. A bare nick
// becomes a real (possibly empty) DM row — under the registry an empty DM can
// exist and survive a reload, which the derived model couldn't express.
// Either way the requesting socket is told the canonical target to focus, so
// it never has to guess the casing.
export function handleOpenBuffer(
  ws: LurkerWebSocket,
  userId: number,
  networkId: number,
  requested: string,
  countBy: PageUnit = 'event',
): void {
  if (!networkId || !requested || requested.startsWith(':server:')) return;
  const row = getBuffer(userId, networkId, requested);
  // A channel we are CURRENTLY IN answers with its backlog even when that backlog is
  // empty. Gating purely on `hasMessageForTarget` sent a channel you're sitting in but
  // have no persisted lines for — freshly joined, or one whose history was cleared —
  // down the join branch below, which replies with `buffer-opened` and no `backlog` at
  // all. A client that hydrates on demand has then spent its one request on something
  // that can never be answered, and sits on a loading spinner for the rest of the
  // connection. `open-buffer` must always produce a backlog for a buffer that exists.
  // Live membership, checked for EVERY channel prefix rather than through
  // `channelJoined`. That helper answers `true` for anything not starting with '#',
  // which is right for the display field it feeds (a DM is always "joined") but wrong
  // as a branch condition: `kindForTarget` counts '&', '+' and '!' as channels too, so
  // routing through it would report an unjoined `&local` as joined and hand back a
  // backlog for a channel we aren't in. Fold-aware (#707): a refold-merged
  // buffer's registry spelling can differ from the joined wire spelling, and
  // a raw map probe would send a channel we're sitting in down the join
  // branch — the no-echo spinner this comment exists to prevent.
  const conn = ircManager.getConnection(userId, networkId);
  const inChannel = kindForTarget(requested) === 'channel' && !!conn?.isChannelJoined(requested);
  if (row && (hasMessageForTarget(networkId, row.target) || inChannel)) {
    reopenBufferRow(userId, networkId, row.target);
    sendNames(ws, userId, networkId, row.target);
    send(ws, buildBufferBacklog(userId, networkId, row.target, countBy));
    send(ws, { kind: 'buffer-opened', networkId, target: row.target, bufferId: row.id });
    announceOpen(ws, userId, networkId, row.target, conn, row.id);
    // ⚠ `#`-only on purpose, and NOT an oversight in the #724 sweep: this branch JOINs a channel
    // that has no registry row yet, and the join wiring below only exists for `#`. Widening it made
    // `open-buffer` on a never-visited `&local` mint an open kind='channel' row that never receives
    // a JOIN — a permanently dead buffer, which two tests in wsHub.test.ts exist to prevent.
    // `/join &local` reaches the real join path and works; this is the click-an-unvisited-row case.
  } else if (requested.startsWith('#')) {
    // No row yet — the JOIN echo mints it — so this is the one ack that
    // cannot carry a bufferId; the id arrives with the channel's first frames.
    ircManager.joinChannel(userId, networkId, requested);
    send(ws, { kind: 'buffer-opened', networkId, target: requested });
  } else if (kindForTarget(requested) === 'dm') {
    // A bare nick becomes a real (possibly empty) DM row that survives a
    // reload. Gated on the DM classification, NOT "not '#'": a history-less
    // '&'/'+'/'!' channel must not be minted as a permanently-dead channel
    // buffer that never JOINs — those fall through as a no-op, exactly as the
    // pre-registry code behaved.
    const { record } = ensureBufferOpen(userId, networkId, requested);
    send(ws, buildBufferBacklog(userId, networkId, record.target, countBy));
    send(ws, { kind: 'buffer-opened', networkId, target: record.target, bufferId: record.id });
    announceOpen(ws, userId, networkId, record.target, conn, record.id);
  }
}

// Tell the user's OTHER devices that a buffer is now open.
//
// Until this existed, an open was invisible to them until their next snapshot —
// a reconnect, or the in-band resync a hidden tab fires — so a user's devices
// quietly disagreed about whether a buffer existed. That was tolerable only
// while every hydration was accidentally an open; now that opening is deliberate
// (`{type:'history', mode:'latest'}` carries the reads), it's worth announcing.
//
// **The shell is what makes this safe, and it isn't optional.** `buffer-opened`
// is a reply first: the requesting client reads it as "here's the canonical
// target — focus it" (`useSocket.ts:787`). Fanned out on its own it would yank
// every other tab to a buffer the user opened somewhere else. Sending a shell
// alongside means the other devices already have the row when it lands, so the
// frame is a state signal there rather than an instruction — and it matches how
// every other buffer-materializing frame travels (§9.1: `buffer-opened` rides
// with a `backlog`).
//
// A shell rather than the full backlog on purpose: those devices may never look
// at this buffer, and a shell is precisely "it exists, fetch on open" — the same
// thing a fresh connect ships. They fill it in with `{type:'history',
// mode:'latest'}` if the user actually goes there.
function announceOpen(
  requester: LurkerWebSocket,
  userId: number,
  networkId: number,
  target: string,
  conn: JoinedProbe | null | undefined,
  bufferId: number | null = null,
): void {
  // Pass the live connection: `channelJoined` folds a #channel to parted without
  // one, which would land the other devices' rows dimmed for a channel we're
  // sitting in, until some later frame corrected them.
  const shell = buildBufferShell(userId, networkId, target, channelJoined(target, conn), {
    bufferId,
  });
  fanOut(userId, shell, { exceptWs: requester });
  fanOut(userId, { kind: 'buffer-opened', networkId, target, bufferId }, { exceptWs: requester });
}

// Per-user socket bookkeeping lives at module scope so the verb registry can
// reach into fanOut without importing the WSS instance. attachWsHub owns the
// state at runtime — addSocket/removeSocket are the only mutators — and
// everything else reads through it. closeSocketsForUser is the one outside
// caller that acts on the sockets themselves: it does NOT touch this map — it
// closes the sockets and lets removeSocket do the bookkeeping — but it does set
// `ws.revoked` on each, which the message handler checks. That flag is what
// closes the close-handshake window, so it is load-bearing rather than
// incidental; don't drop it while tidying.
const socketsByUser = new Map<number, Set<LurkerWebSocket>>();

// How many bytes of un-drained outbound frames a socket may hold before it
// counts as backpressured, and how long it must STAY that way before we give up
// on it.
//
// The heartbeat reaps DEAD sockets (no pong within a sweep, ~60s). It does not
// reap SLOW ones, and those are a different failure: a phone on a degraded link
// is genuinely OPEN and may still pong while its TCP window is closed. `ws`
// queues everything we hand it in the Node heap with no bound, so every live
// event fanned out to such a socket is memory we never get back — a leak whose
// only symptom is RSS climbing on a busy cell.
//
// Size alone is NOT the signal, and that's the whole subtlety here.
// `bufferedAmount` is one number covering everything queued on the socket,
// including the synchronous snapshot burst — legitimately megabytes on a large
// account (up to RESUME_GAP_CAP rows per buffer, across every buffer), taking
// real seconds to flush on a real link. A bare size check fires on the first
// live event that lands mid-drain, kills the socket, and the client reconnects
// into an identical burst: a permanent disconnect loop for exactly the accounts
// the cap is meant to protect.
//
// So the cap only decides when to START WATCHING. What condemns a socket is
// making no downward progress for the grace period — see dropIfBackpressured.
// A slow client drains steadily and is never touched; one whose window has
// closed goes flat and is dropped.
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const BACKPRESSURE_GRACE_MS = 30_000;

function send(ws: LurkerWebSocket, payload: WsPayload): void {
  // Checked before serializing: a burst to a socket that closed mid-way must
  // not pay for frames nobody will read.
  if (ws.readyState !== ws.OPEN) return;
  sendJson(ws, JSON.stringify(payload));
}

function sendJson(ws: LurkerWebSocket, json: string): void {
  if (ws.readyState === ws.OPEN) ws.send(json);
}

// The connect snapshot no longer carries any channel's member list
// (lurker#1292): a client shows one nicklist at a time, and every list in one
// frame was a multi-MB message on a large account — past what iOS reads by
// default, so the app never got its first frame (lurker-ios#257). The list
// arrives here instead, as the same `names` frame the 366 fan-out sends, the
// first time THIS socket is handed a real slice of the buffer: `history` of
// any mode (a jump from search opens a buffer too), `open-buffer`, and a
// resume connect's gap frame for a live channel (the client holds that buffer
// and will not ask for history, so the list rides what it does get; a shell
// gets none — its hydration asks). Once per socket per channel — a 2000-member
// list is ~300 KB and must not ride every scrollback page; a reconnect's new
// socket is clean, and the 366 path still reaches everyone on every join, so a
// rejoin never needs the memo cleared. Nothing for a channel the connection is
// not in: the client keeps what it holds. A miss is not memoized, so a channel
// joined later is still handed its list on open. Sent BEFORE the frame it
// accompanies, so a client that marks the buffer hydrated on the reply already
// holds the list. `force` is the `names` verb: a client asking outright is
// answered whether or not this socket has had the list.
function sendNames(
  ws: LurkerWebSocket,
  userId: number,
  networkId: number,
  target: string,
  opts: { force?: boolean } = {},
): void {
  if (kindForTarget(target) !== 'channel') return;
  const key = `${networkId}:${foldTargetFor(networkId, target)}`;
  if (!opts.force && ws.namesSent?.has(key)) return;
  const event = ircManager.getConnection(userId, networkId)?.namesEventFor(target);
  if (!event) return;
  (ws.namesSent ??= new Set()).add(key);
  send(ws, { ...event, kind: 'irc', networkId, time: new Date().toISOString() });
}

// Drop a socket that has been unable to drain for a full grace period. Called
// per fan-out; the first over-cap observation only starts the clock.
//
// `terminate()`, NOT `close(1013)`. A courteous close queues the close frame
// BEHIND the megabytes already stuck — on a socket that by definition isn't
// moving, the handshake can't complete, and `ws` only destroys the connection
// after its 30s closeTimeout (`ws/lib/websocket.js` setCloseTimer). The bytes
// this exists to reclaim would sit in the heap for another 30 seconds, and the
// socket would linger in socketsByUser, which inverts the whole point.
// Terminating frees both now. The client sees an abnormal close, reconnects
// through its normal path, and resumes from `?since` — so this costs a
// reconnect, not history, and the close code it doesn't get is one it could
// never have received anyway.
//
// Deliberately NOT applied to `send`, which is what the snapshot burst uses:
// judging a socket by the size of a burst the server itself just queued is what
// the grace period above exists to avoid, and inside the burst there hasn't even
// been an event-loop turn in which to drain.
//
// Exported (and pure over its arguments, like sweepWsHeartbeat) so the
// drop/keep decision is unit-testable without a live WSS. `now` is injectable
// for the same reason.
export function dropIfBackpressured(ws: LurkerWebSocket, now: number = Date.now()): boolean {
  const queued = ws.bufferedAmount;
  if (queued <= MAX_BUFFERED_BYTES) {
    // Under the line — it was a burst, not a wedge.
    ws.backpressure = undefined;
    return false;
  }
  const streak = ws.backpressure;
  // Restart the streak on a first sighting, OR when the last observation is
  // older than the grace period. We only look during fan-out, so a quiet
  // account can go minutes between calls — and a streak we weren't watching is
  // no evidence of anything. Without this, a socket that went over the cap
  // once, drained unobserved, and went over again on a later burst would be
  // judged against a timestamp from minutes ago and killed on the FIRST
  // sighting of the new burst, which is exactly what the grace exists to
  // prevent.
  if (streak === undefined || now - streak.at > BACKPRESSURE_GRACE_MS) {
    ws.backpressure = { since: now, at: now, floor: queued };
    return false;
  }
  // Did anything actually leave the machine? We only ever ADD on this path, so
  // a new low can only come from the socket flushing. That — not absolute size
  // — is what separates "slow but working" from "stopped".
  //
  // This is the difference between a big snapshot to a phone on a weak link
  // (megabytes queued, grinding steadily down, never dropped) and a socket
  // whose window has closed (queue flat or climbing, dropped after the grace).
  // Judging by size alone would kill the first case while it was behaving
  // correctly, and it would reconnect into an identical burst — a permanent
  // loop for exactly the clients least able to afford one.
  if (queued < streak.floor) {
    ws.backpressure = { since: now, at: now, floor: queued };
    return false;
  }
  streak.at = now;
  if (now - streak.since < BACKPRESSURE_GRACE_MS) return false;
  console.warn(
    `[wsHub] socket made no progress on ${queued} queued bytes for ${now - streak.since}ms; terminating (client resumes via ?since)`,
  );
  try {
    ws.terminate();
  } catch (_err) {
    // Already tearing down; the close handler prunes it either way.
  }
  return true;
}

function fanOut(userId: number, payload: WsPayload, opts: FanOutOpts = {}): void {
  const set = socketsByUser.get(userId);
  if (!set) return;
  const json = JSON.stringify(payload);
  const eventId = typeof payload.id === 'number' ? payload.id : null;
  for (const ws of set) {
    if (opts.exceptWs && ws === opts.exceptWs) continue;
    if (ws.readyState === ws.OPEN) {
      // Checked BEFORE the send: once a socket is provably wedged, adding to
      // its queue is exactly what we're trying to stop. The cursor is
      // deliberately not advanced for a dropped socket either — it never
      // received the event, and claiming it did would make the resume skip it.
      if (dropIfBackpressured(ws)) continue;
      ws.send(json);
      // Advance the per-socket cursor so a subsequent sendSnapshot ships
      // only the gap newer than what this socket has already received.
      if (eventId != null && eventId > (ws.sinceId || 0)) {
        ws.sinceId = eventId;
      }
    }
  }
}

// #1131: the admin raised or lowered the instance upload ceiling, which moves
// every account's effective cap at once. Each user's own cap change already
// rides their `settings` frame (below); this is the same frame, with nothing
// changed, for every connected user — lowered, a client sizing media against the
// old number would 413 on every upload until it reconnected.
export function fanOutUploadLimitsToAll(): void {
  for (const userId of socketsByUser.keys()) {
    fanOut(userId, {
      kind: 'settings',
      changes: {},
      ...advertisedUploadLimits(userId, findUserById(userId)?.role === 'admin'),
    });
  }
}

/** The admin changed the instance's Jitsi server (#527): every open client
 *  learns it now, on the `settings` frame as the upload limits do. */
export function fanOutJitsiUrlToAll(): void {
  const jitsiUrl = instanceJitsiUrl();
  for (const userId of socketsByUser.keys()) {
    fanOut(userId, { kind: 'settings', changes: {}, jitsiUrl });
  }
}

// Public alias for verb handlers that produce a value via MCP but still want
// the user's open WS tabs to react (e.g. set_nick_note). Same signature as
// the private fanOut; named to make the cross-module call site read clearly.
export function fanOutToUser(userId: number, payload: WsPayload, opts: FanOutOpts = {}): void {
  fanOut(userId, payload, opts);
}

// Single path for "tell every tab of this user what the buffer's unread
// counts are now." Used by mark-read echo, by the live IRC-event fan-out, and
// by the bouncer when an attached IRC client's MARKREAD moves the pointer — the
// client doesn't increment locally anymore, so this is the only source of badge
// state.
// `bufferId` is threaded from callers that already hold it (the live pipe's
// decorated event, an id-addressed mark-read) — this runs per countable
// event, so the resolve is a fallback, not a habit.
export function broadcastReadState(
  userId: number,
  networkId: number | null,
  target: string,
  lastReadId: number,
  bufferId?: number | null,
): void {
  const counts = computeUnreadFor(userId, networkId, target, lastReadId);
  fanOut(userId, {
    kind: 'read-state',
    networkId,
    target,
    bufferId:
      bufferId !== undefined ? bufferId : (resolveBuffer(userId, networkId, target)?.id ?? null),
    lastReadId: counts.lastReadId,
    unread: counts.unread,
    highlights: counts.highlights,
    highlightsCapped: counts.highlightsCapped,
  });
}

export type MergeBuffersAnswer =
  | { ok: true; networkId: number; bufferId: number; from: string; to: string }
  // `joined`: the buffer to merge away is a channel the user is in.
  | { ok: false; code: MergeRefusal | 'joined' };

/**
 * Merge one of the user's buffers into another because they asked (#1007):
 * `fromId` goes, `intoId` stays with its id and name and takes the history.
 * The row work is db/renameBuffer.mergeBuffers; this is everything around it,
 * which is what a DM's nick-follow does around its own merge
 * (ircConnection.renameDmForNickChange): the compiled rule sets, the presence
 * watch, and the `buffer-renamed` frame with its follow-ups.
 *
 * Refused for a channel the user is in. The network still has them there, and
 * its next line would mint the buffer again under the name just merged away.
 * With no connection there is no membership.
 */
export function mergeBuffersForUser(
  userId: number,
  fromId: number,
  intoId: number,
): MergeBuffersAnswer {
  const from = requireBufferForUser(userId, fromId);
  if (from?.networkId != null && from.kind === 'channel') {
    const conn = ircManager.getConnection(userId, from.networkId);
    // mayBeJoined, as closeBuffer: a JOIN still unanswered counts, or its
    // echo would mint the buffer again, empty.
    // And a PART still unanswered: until its echo the channel goes on
    // delivering, and the echo itself is a line filed under that name.
    if (conn?.mayBeJoined(from.target) || conn?.isLeaving(from.target)) {
      return { ok: false, code: 'joined' };
    }
  }
  // The looser of the two history caps as they are ENFORCED (an override, or
  // the account's setting; 0 keeps everything): lines one buffer kept on
  // purpose must not be trimmed by the other's cap. Stored on the survivor
  // only when its own cap is the tighter one.
  let retentionLines: number | undefined;
  if (from) {
    const kept = effectiveRetentionLines(userId, from.id);
    const own = effectiveRetentionLines(userId, intoId);
    const looser = kept === 0 || own === 0 ? 0 : Math.max(kept, own);
    if (looser !== own) retentionLines = looser;
  }
  const result = mergeBuffers(userId, fromId, intoId, undefined, retentionLines);
  if ('refused' in result) return { ok: false, code: result.refused };
  const { networkId } = result;

  // Before the announcement: the hub re-serves the buffer's counts on it, and
  // a mute that followed the history has to be in the compiled set by then.
  for (const scope of result.rulesMoved.ignore) ignoreRulesService.invalidate(userId, scope);
  if (result.rulesMoved.highlight) highlightRulesService.invalidate(userId);
  // Both frames go the way a connection's would, through the one handler that
  // owns them: `time` is the only thing a connection adds that it reads.
  const announce = (event: Record<string, unknown>): void => {
    ircManager.emit('event', { ...event, userId, networkId, time: new Date().toISOString() });
  };
  if (result.rulesMoved.ignore.length > 0) {
    announce({
      type: 'ignore-lists-moved',
      target: `:server:${networkId}`,
      scopes: result.rulesMoved.ignore,
    });
  }

  // A FiSH key the gone name had goes to the one that stays, unless that has
  // its own (#1607).
  fishManager.rename(userId, networkId, result.from, result.to);

  // The watch on the nick that is gone goes with it; the one that stays is
  // watched if it is open now (it may have been closed until this).
  if (result.kind === 'dm') {
    const conn = ircManager.getConnection(userId, networkId);
    conn?.untrackDmPeer(result.from);
    if (result.open) conn?.trackDmPeer(result.to);
  }

  // A closed survivor is never announced: clients hold no state for closed
  // buffers, and a merged frame would have them draw one.
  if (result.open) {
    announce({
      type: 'buffer-renamed',
      target: result.to,
      from: result.from,
      to: result.to,
      bufferId: result.bufferId,
      merged: true,
      mergedFromBufferId: result.mergedFromBufferId,
      draftChanged: result.draftChanged,
    });
    // The merge can have moved or lifted the survivor's `/clear` marker, and
    // no other frame carries one.
    fanOutToUser(userId, {
      kind: 'buffer-cleared',
      networkId,
      target: result.to,
      bufferId: result.bufferId,
      ...result.cleared,
    });
  }
  return { ok: true, networkId, bufferId: result.bufferId, from: result.from, to: result.to };
}

/**
 * Close a buffer: the whole of what `/close`, the Close menu item and a
 * bouncer client's second PART all mean. One implementation because the
 * bookkeeping is easy to half-do — a close that forgets the pin leaves an
 * invisible orphan, one that forgets the PART leaves the channel joined.
 *
 * ⚠ The PART is gated on MEMBERSHIP, which is what makes a close of a channel
 * we already left silent on the wire. Parting a channel the server knows we
 * are not on answers 442, and that 442 reaches every attached bouncer client
 * (it answers no tracked query, so replyRouter calls it 'unasked') as well as
 * the server buffer, where it badges the tab — so closing the window of a
 * channel some other client had already parted reported an error for a
 * command the user never issued (#967). gamja gates its own close the same
 * way (`if (buf.joined)`, app.js), and ZNC never forwards a PART for a
 * channel it isn't on (CClient::OnPartMessage).
 *
 * Autojoin comes down either way: partChannel lowers it, and with no
 * connection (or no membership) this does it directly, so a closed channel
 * doesn't come back on the next connect. Update-only — closing a buffer that
 * has no row must never conjure one.
 */
export function closeBuffer(
  userId: number,
  networkId: number,
  target: string,
  opts: { reason?: string; bufferId?: number | null; originWs?: unknown } = {},
): void {
  // Resolved BEFORE the close so the buffer-closed frame can carry the id even
  // though the row's state just flipped.
  const closedBufferId = opts.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null;
  closeBufferRow(userId, networkId, target);
  // A `=nick` DCC chat's buffer IS the chat, so closing it ends the session —
  // or cancels our pending offer, or declines theirs, whichever is there. irssi
  // does the same when a `=nick` window closes (fe-dcc-chat.c:198-210), and so
  // does WeeChat (xfer_chat_buffer_close_cb). Before this, Close only hid the
  // buffer: the chat ran on out of sight, and came back the next time the peer
  // spoke.
  //
  // ⚠ AFTER the row closes. Ending writes "DCC chat with bob closed." into the
  // buffer, and the live filter drops a non-reopening event for a closed buffer
  // (reopensClosedBuffer), so no client sees it. Ended first, the line went out
  // while the row was still open — and a client that had already removed the row
  // on Close (iOS does, optimistically) minted it again from that line until
  // buffer-closed arrived.
  const dccPeer = dccChatPeer(target);
  if (isDccChatTarget(target) && dccPeer) ircManager.dccChatClose(userId, networkId, dccPeer);
  // The client renders the pinned section by intersecting pins with open
  // buffers, so a pin on a now-closed buffer is invisible — and leaving the
  // row would diverge the client's pin set from ours (issue #112). Close
  // implies unpin. Match case-insensitively: the registry hides closed buffers
  // folded, so a differently-cased close would otherwise hide the buffer while
  // leaving the exact-cased pin row stranded — an invisible orphan (issue #405).
  if (unpinBufferCaseInsensitive(userId, networkId, target)) {
    fanOut(userId, pinsChangedFrame(userId, networkId));
  }
  // Same reasoning for favorites: the sections render favorites ∩ open
  // buffers, so a favorite on a closed buffer is an invisible orphan.
  // Close implies unfavorite.
  dropFavorite(userId, networkId, target);
  // And a category row on a closed buffer is the same orphan (#1531).
  dropCategory(userId, networkId, target);
  if (isChannelTarget(target)) {
    const conn = ircManager.getConnection(userId, networkId);
    // mayBeJoined, not isChannelJoined: a close owes a PART for a channel we
    // are about to be in as well as one we are in, since the channels map
    // reads "no" between a JOIN and its echo. Without that, closing in the
    // gap sent nothing, the echo reopened the buffer (reopensClosedBuffer)
    // and the user was left in a channel they had just closed.
    //
    // For the one we are about to be in, the PART waits for the JOIN's echo
    // (cancelPendingJoin, #971). Sent now it would follow the JOIN on the
    // wire, the echo would still come back first, and the buffer closed here
    // would reopen, dimmed, when the PART's own echo followed.
    //
    // Nothing goes out mid-restore, though — hence the explicit `restoring`
    // check rather than leaving it to membership. The map is PRUNED against
    // the engine's channel set on `attached`, not cleared, so after a link
    // blip we still read as joined and would PART here; the replay then PARTs
    // the same channel again for its closed row, and one of the two draws the
    // 442. The replay's is the one that's owed: lowering the flag IS the
    // close, and the PART follows when that channel's JOIN is replayed. A
    // reconnect's gap is a third thing again — there the socket really died,
    // we really are out, and the lowered autojoin is all that's owed.
    //
    // Fold-aware, so closing `#foo{1}` while joined as `#foo[1]` is the same
    // channel and still owes its PART (#707).
    if (conn && !conn.restoring && conn.mayBeJoined(target)) {
      if (conn.cancelPendingJoin(target, opts.reason)) {
        setBufferAutojoin(userId, networkId, target, false);
      } else {
        ircManager.partChannel(userId, networkId, target, opts.reason);
      }
    } else {
      setBufferAutojoin(userId, networkId, target, false);
    }
  } else {
    // Closing a DM means we stop tracking this peer. Drop them from the
    // in-memory tracker and the DB row so a future reopen starts from a clean
    // probe instead of inheriting stale state.
    ircManager.getConnection(userId, networkId)?.untrackDmPeer(target);
  }
  // Drop any draft for the now-closed buffer. The client mirror also drops it
  // on `buffer-closed`, so the cleanup happens on both sides.
  draftsService.clear(userId, networkId, target, opts.originWs ?? null);
  fanOut(userId, { kind: 'buffer-closed', networkId, target, bufferId: closedBufferId });
}

/**
 * Close every open socket for a user, so a revoked session stops streaming.
 *
 * Session checks happen at the /ws upgrade and nowhere after it — the handler
 * reads its user off the socket's own closure — so deleting the session rows
 * alone leaves an ALREADY-OPEN socket reading backlog and sending messages as
 * that account for as long as its holder cares to keep it open. Account
 * recovery (#855) is exactly the case where that matters: the lockout it
 * answers is indistinguishable from a takeover, so "signed out everywhere" has
 * to mean the sockets too, not just the rows behind future requests.
 *
 * Deliberately NOT the 'user-disposed' path, which is for a deleted account: it
 * also tears down IRC connections and drops the system log. Here the account
 * lives on and is expected to reconnect immediately.
 *
 * Closes with WS_CLOSE_SESSION_REVOKED rather than a plain 1000 so the client
 * can tell this apart from an ordinary drop. It cannot infer the difference, and
 * reconnecting is futile — the session row is gone, so /ws will 401 forever —
 * so a 1000 leaves the evicted tab in an endless backoff loop showing stale
 * content with nothing telling the user they've been signed out.
 *
 * Returns the number of sockets closed.
 */
// Grace for a cooperative client to acknowledge the close frame before the
// socket is torn down under it. Long enough that a normal browser closes itself
// first, short enough that a peer refusing to answer isn't left holding a
// half-open connection to a recovered account.
const REVOKED_TERMINATE_MS = 2000;

export function closeSocketsForUser(userId: number, reason = 'session revoked'): number {
  return closeSocketsWhere(userId, reason, () => true);
}

/**
 * Close only the sockets a member opened with particular OAuth access tokens
 * (#891), leaving the rest — the web client, other apps — connected. Revoking an
 * app deletes its tokens, but a socket authenticated at the upgrade is never
 * checked again, so without this a revoked app would keep streaming. Same close
 * code and teardown as closeSocketsForUser. Returns the number of sockets closed.
 */
export function closeSocketsForOAuthTokens(
  userId: number,
  tokenIds: Iterable<number>,
  reason = 'app access revoked',
): number {
  const ids = new Set(tokenIds);
  if (ids.size === 0) return 0;
  return closeSocketsWhere(
    userId,
    reason,
    (ws) => ws.oauthTokenId !== undefined && ids.has(ws.oauthTokenId),
  );
}

function closeSocketsWhere(
  userId: number,
  reason: string,
  matches: (ws: LurkerWebSocket) => boolean,
): number {
  const set = socketsByUser.get(userId);
  if (!set) return 0;
  let closed = 0;
  for (const ws of set) {
    if (!matches(ws)) continue;
    try {
      // Flag BEFORE closing: from here on the message handler drops anything
      // this socket sends, so the close handshake window is not an authenticated
      // one. A cooperative client goes away on the frame; a hostile one is cut
      // off by the terminate below rather than waiting out ws's 30s timeout.
      ws.revoked = true;
      ws.close(WS_CLOSE_SESSION_REVOKED, reason);
      const kill = setTimeout(() => {
        try {
          ws.terminate();
        } catch (_) {
          /* already gone */
        }
      }, REVOKED_TERMINATE_MS);
      kill.unref?.();
      closed++;
    } catch (_) {
      /* already tearing down; the close handler prunes it either way */
    }
  }
  // Deliberately NOT socketsByUser.delete(userId) here. removeSocket() bails out
  // early when the entry is already gone, so deleting it first makes every close
  // handler a no-op and evaluatePresence() never runs: the account would sit
  // with nobody connected and auto-away never armed, so its IRC connections
  // would stay non-away indefinitely. Letting each close handler prune normally
  // keeps presence honest, and the heartbeat reaps any socket whose close never
  // fires. ('user-disposed' can afford the eager delete because it clears the
  // auto-away timer itself and the account is going away regardless.)
  return closed;
}

// Push the user's current ignore list for one scope to all their open tabs.
// networkId null targets the global bucket; a number targets that network's own
// rules. The client replaces the matching bucket and re-unions at match time.
export function fanOutIgnoreList(userId: number, networkId: number | null): void {
  fanOut(userId, {
    kind: 'ignore-list-updated',
    networkId,
    masks:
      networkId == null
        ? ircManager.listGlobalIgnoresFor(userId)
        : ircManager.listIgnoredFor(userId, networkId),
  });
}

// A network's E2E-enabled channels changed (`/e2e on|off|mode`, a keyring
// import): every tab gets the whole list again, as the snapshot's
// `e2eChannels` carries it, and replaces its own (#422). The whole list and not
// the one channel because an import can move any number of them at once.
// FiSH keys (#1607): one of /setkey, /delkey, /showkey, /keyx, from the `fish`
// verb or from a raw line (below). Keys are the server's to hold, so all but
// the exchange work with the network down.
function runFishCommand(
  ws: LurkerWebSocket,
  userId: number,
  networkId: number,
  action: string,
  name: string,
  rawKey: unknown,
  issuing: string,
): void {
  if (!name || /\s/.test(name)) return;
  const status = (text: string, level: 'info' | 'warn' = 'info', onlyHere = false) => {
    const evt = {
      type: 'e2e',
      level,
      networkId,
      target: issuing,
      text,
      time: new Date().toISOString(),
      self: false,
    } as unknown as MessageEvent;
    const frame = { ...decorateMessage(userId, evt), kind: 'irc' };
    if (onlyHere) send(ws, frame);
    else fanOut(userId, frame);
  };
  switch (action) {
    case 'setkey': {
      const key = typeof rawKey === 'string' ? rawKey : '';
      if (
        isChannelContext(name) &&
        e2eManager.isChannelEnabled(userId, networkId, contextKey(name, ''))
      ) {
        status(`${name} has /e2e on. Turn it off first: /e2e off ${name}`, 'warn');
        break;
      }
      const set = fishManager.setKey(userId, networkId, name, key);
      if (!set.ok) status(`FiSH key not set: ${set.reason}.`, 'warn');
      else {
        status(
          `FiSH key set for ${name} (${set.mode.toUpperCase()}). What you send there is encrypted.`,
        );
      }
      break;
    }
    case 'delkey':
      status(
        fishManager.delKey(userId, networkId, name)
          ? `FiSH key removed for ${name}. What you send there is no longer encrypted.`
          : `${name} has no FiSH key.`,
      );
      break;
    case 'showkey': {
      // To this socket alone: a key is not for every open screen.
      const key = fishManager.getKey(userId, networkId, name);
      status(
        key ? `FiSH key for ${name}: ${key.mode}:${key.key}` : `${name} has no FiSH key.`,
        'info',
        true,
      );
      break;
    }
    case 'keyx': {
      if (isChannelTarget(name)) {
        status('A key exchange is with one person: /keyx <nick>', 'warn');
        break;
      }
      const conn = ircManager.writableConnection(userId, networkId);
      if (!conn) {
        status('/keyx: this network isn’t connected', 'warn');
        break;
      }
      conn.raw(`NOTICE ${name} :${fishManager.beginKeyx(userId, networkId, name)}`, 'lurker');
      status(`FiSH key exchange sent to ${name}. Waiting for their client to answer.`);
      break;
    }
  }
}

/**
 * A raw line that is one of the FiSH commands: `SETKEY #chan secret`. That is
 * what a client that has not learned them (an app, a tab from before the
 * update) makes of `/setkey #chan secret`, and sent on it would hand the key
 * to the IRC server. Run here instead; true when the line was one.
 */
function fishCommandFromRaw(
  ws: LurkerWebSocket,
  userId: number,
  networkId: number,
  line: string,
  issuingTarget: string | undefined,
): boolean {
  const m = /^\s*(SETKEY|DELKEY|SHOWKEY|KEYX)(?:\s+(.*))?$/i.exec(line);
  if (!m) return false;
  const action = m[1]!.toLowerCase();
  const words = (m[2] ?? '').trim().split(/\s+/).filter(Boolean);
  // Typed in a channel or a DM, a name left out is that buffer's.
  const here = issuingTarget && !issuingTarget.startsWith(':') ? issuingTarget : '';
  const takesKey = action === 'setkey';
  const key = takesKey ? words.pop() : undefined;
  const name = words.length === 1 ? words[0]! : words.length === 0 ? here : '';
  if (!name || (takesKey && !key)) {
    const evt = {
      type: 'e2e',
      level: 'warn',
      networkId,
      target: issuingTarget ?? `:server:${networkId}`,
      text: `usage: /${action} ${takesKey ? '[#chan|nick] <key>' : '[#chan|nick]'}`,
      time: new Date().toISOString(),
      self: false,
    } as unknown as MessageEvent;
    send(ws, { ...decorateMessage(userId, evt), kind: 'irc' });
    return true;
  }
  runFishCommand(ws, userId, networkId, action, name, key, issuingTarget ?? name);
  return true;
}

// The same for the names with a FiSH key (#1607): `/setkey`, `/delkey`, a key
// exchange, or a key that followed a rename.
fishManager.onTargetsChanged((userId, networkId) => {
  fanOut(userId, {
    kind: 'fish-targets-changed',
    networkId,
    targets: fishManager.targets(userId, networkId),
  });
});

e2eManager.onChannelsChanged((userId, networkId) => {
  fanOut(userId, {
    kind: 'e2e-channels-changed',
    networkId,
    channels: e2eManager.enabledChannelNames(userId, networkId),
  });
});

// Whether an ignore rule is one dmMutesUnread can see: the whole-buffer shape
// channelMutesUnread accepts (NOUNREAD, anyone-mask, no pattern, not an
// exception). Gates the DM re-serve below, so the far more common rules — a
// hidden sender, the "Nothing" rung, a pattern — cost no walk at all.
export function isWholeBufferMuteRule(rule: {
  levels: string[];
  mask: string | null;
  pattern: string | null;
  isExcept: boolean;
}): boolean {
  return (
    rule.levels.includes('NOUNREAD') &&
    (!rule.mask || rule.mask === '*') &&
    !rule.pattern &&
    !rule.isExcept
  );
}

// Re-serve read-state for the user's DMs after a whole-buffer mute rule comes or
// goes. A DM's `highlights` depends on the live rule set (dmMutesUnread), unlike
// a channel's, which reads the insert-time stamps — so a mute or unmute moves a
// DM's badge without any new message to carry the new count (#1192). Only DMs
// are walked, and only this network's when the change was network-scoped; a
// global change (networkId null) feeds every network's compiled set, so every
// DM is re-served. With no socket open there is nobody to tell, and the next
// connect snapshot computes fresh anyway. The read pointers come from the one
// bulk map, as the snapshot loop reads them, not a query per DM.
export function refreshDmReadState(userId: number, networkId: number | null): void {
  if (!socketsByUser.has(userId)) return;
  const reads = listReadStateForUser(userId);
  for (const buf of eachUserBufferTarget(userId)) {
    if (buf.networkId == null) continue;
    if (networkId !== null && buf.networkId !== networkId) continue;
    if (!isDmTarget(buf.target)) continue;
    broadcastReadState(
      userId,
      buf.networkId,
      buf.target,
      reads[`${buf.networkId}::${buf.target}`] ?? 0,
      buf.bufferId,
    );
  }
}

// A pong arrived. The browser auto-answers ping frames; recording the answer
// is what spares the socket at the next heartbeat sweep. The answer to OUR
// ping is also the one sign of life a client gives while it only listens, so
// it keeps `users.last_seen_at` current (the hosted control plane judges
// idleness from that column, routes/node.ts): a tenant whose socket stays up is
// present, whatever else it sends. Only that answer counts. Any client can
// send pong frames at will, outside allowInboundMessage's rate limit, and each
// touch is a synchronous statement on the shared connection even when the SQL
// throttle changes nothing, so a pong nobody asked for does no DB work at all.
// Exported for the test; attachWsHub wires it.
export function noteHeartbeatPong(ws: LurkerWebSocket, userId: number): void {
  if (ws.isAlive === false) touchUserLastSeen(userId);
  ws.isAlive = true;
}

// One sweep of the liveness heartbeat over a batch of sockets. A socket that
// hasn't ponged since the previous sweep (isAlive still false) is terminated —
// firing its 'close' handler → removeSocket → evaluatePresence, which lets
// auto-away schedule normally. A socket that did pong is re-armed (isAlive set
// false) and pinged again. The browser WebSocket API answers ping frames
// automatically, so no client code participates. Exported (and pure over its
// argument) so the terminate/ping decision is unit-testable without a live WSS.
export function sweepWsHeartbeat(sockets: Iterable<LurkerWebSocket>): number {
  let terminated = 0;
  for (const ws of sockets) {
    if (ws.isAlive === false) {
      ws.terminate();
      terminated += 1;
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (_) {
      // A ping can throw if the socket is already tearing down; the isAlive
      // flag we just set means the next sweep terminates it regardless.
    }
  }
  return terminated;
}

// Read-only introspection of the live socket registry for the admin presence
// diagnostic. For each user with at least one open socket it reports how many
// sockets are open and how many currently claim presence.visible=true — the
// exact quantity push keys on, and auto-away along with attached IRC clients
// (presence.ts) — alongside the persisted away row. Lets an
// operator watch a dead socket (e.g. a slept laptop) get reaped by the
// heartbeat and the user flip to away, confirming the fix on a live cell.
// Mutates nothing.
export interface LiveClient {
  userAgent: string | null;
  connectedAt: string | null;
  visible: boolean;
}

export interface PresenceDiagnosticRow {
  userId: number;
  openSockets: number;
  visibleSockets: number;
  // One per open socket (#1272), so the admin pane can say WHICH client is
  // holding a user visible. Additive: the counts above are what older readers use.
  sockets: LiveClient[];
  // One entry per network that has an away row (#994).
  away: {
    networkId: number;
    active: boolean;
    autoSet: boolean;
    since: string | null;
    message: string | null;
  }[];
}

function liveClient(ws: LurkerWebSocket): LiveClient {
  return {
    userAgent: ws.userAgent ?? null,
    connectedAt: ws.connectedAt ?? null,
    visible: !!ws.presence?.visible,
  };
}

/** A user's own open sockets, for Settings → Notifications (#1272). */
export function liveClientsForUser(userId: number): LiveClient[] {
  const out: LiveClient[] = [];
  for (const ws of socketsByUser.get(userId) ?? []) {
    if (ws.readyState === ws.OPEN) out.push(liveClient(ws));
  }
  return out;
}

export function presenceDiagnostics(): PresenceDiagnosticRow[] {
  const rows: PresenceDiagnosticRow[] = [];
  for (const [userId, set] of socketsByUser) {
    let openSockets = 0;
    let visibleSockets = 0;
    const sockets: LiveClient[] = [];
    for (const ws of set) {
      if (ws.readyState !== ws.OPEN) continue;
      openSockets += 1;
      if (ws.presence?.visible) visibleSockets += 1;
      sockets.push(liveClient(ws));
    }
    // A user key lingers while their set is non-empty, but every socket in it
    // can be mid-teardown (CLOSING/CLOSED) before the 'close' handler prunes it.
    // Skip those transient all-zero rows so the diagnostic only lists users with
    // a genuinely live socket — matching what this function claims to report.
    if (openSockets === 0) continue;
    rows.push({
      userId,
      openSockets,
      visibleSockets,
      sockets,
      away: listNetworkAwayStates(userId).map((awayRow) => ({
        networkId: awayRow.network_id,
        active: isAwayRow(awayRow),
        autoSet: !!awayRow.auto_set,
        since: awayRow.away_datetime ?? null,
        message: awayRow.away_message ?? null,
      })),
    });
  }
  return rows;
}

function parseSinceParam(rawUrl: string): number {
  try {
    const url = new URL(rawUrl, 'http://localhost');
    const raw = url.searchParams.get('since');
    if (!raw) return 0;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch (_) {
    return 0;
  }
}

// Reset the channel-list cache the moment we send `/LIST`, rather than waiting
// for the server's RPL_LISTSTART (321). Many ircds omit 321 entirely, and
// irc-framework only emits 'channel list start' (the sole other caller of
// clearChannels) when it arrives. Without an unconditional reset here, a refresh
// upserts the fresh rows on top of the stale cache and never drops channels that
// have since disappeared — they reappear forever (issue #396). Mirrors The
// Lounge's inputs/list.ts, which empties chanCache when the user sends /list.
export function startChanlistRefresh(networkId: number): void {
  chanlistDb.clearChannels(networkId);
  chanlistDb.setMeta(networkId, { inProgress: true, totalCount: 0, fetchedAt: null });
}

// Authenticate a `/ws` upgrade. Accepted credentials, in order:
//
//   1. the signed `lurker_session` cookie — every browser client, unchanged;
//   2. `Authorization: Bearer <token>` — native and third-party clients, which
//      unlike browsers can set arbitrary headers on the upgrade request. The
//      token is a session token or an OAuth access token (#891); see
//      loadBearerCredential.
//
// Every credential signs in as the member with the same access, so everything
// downstream of the upgrade (and every WS verb) is identical regardless of how
// the client authenticated. `oauthTokenId` comes back only so the socket can be
// found and closed when that app is revoked. Lives at module scope rather than
// inside attachWsHub so it is reachable from tests without standing up a real
// WebSocket server.
export function authenticateUpgrade(
  req: IncomingMessage,
  sessionSecret: string,
): { user: User; oauthTokenId: number | null } | null {
  const header = req.headers.cookie;
  if (header) {
    const cookies = cookie.parse(header);
    const raw = cookies[SESSION_COOKIE];
    if (raw) {
      const token = raw.startsWith('s:') ? cookieParser.signedCookie(raw, sessionSecret) : false;
      if (token) {
        const session = findSession(token);
        // A present-but-dead cookie falls through to the bearer check rather
        // than short-circuiting to 401 — a native client sends no cookie at
        // all, so in practice only one credential is ever on the request.
        if (session) {
          const user = findUserById(session.user_id);
          if (user) return { user, oauthTokenId: null };
        }
      }
    }
  }
  const bearer = loadBearerCredential(req.headers.authorization);
  return bearer ? { user: bearer.user, oauthTokenId: bearer.oauthToken?.id ?? null } : null;
}

export function attachWsHub(httpServer: HttpServer, sessionSecret: string) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE_BYTES });
  // In-flight /LIST refreshes, keyed by network_id. We belt-and-suspender the
  // chanlist_meta.in_progress column with this in-memory set so a duplicate
  // `list-channels` from a second tab is rejected without first reading the
  // DB, and so a crash mid-/LIST self-clears on next process boot (the set
  // resets but the meta row can be cleaned by the next start handler).
  const chanlistInFlight = new Set();

  // Liveness heartbeat. Every interval, ping each open socket and reap any that
  // failed to pong since the previous sweep. This is the only thing that
  // detects a peer that vanished without a TCP close (slept laptop, dropped
  // mobile link) — and reaping such a socket is what finally lets auto-away
  // fire for a user who's actually gone. unref() so it never holds the process
  // open; matches the purgeExpiredSessions timer in server.ts.
  const HEARTBEAT_MS = 30_000;
  const heartbeat = setInterval(() => {
    for (const set of socketsByUser.values()) sweepWsHeartbeat(set);
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
  wss.on('close', () => clearInterval(heartbeat));

  function addSocket(userId: number, ws: LurkerWebSocket): void {
    let set = socketsByUser.get(userId);
    if (!set) {
      set = new Set();
      socketsByUser.set(userId, set);
    }
    set.add(ws);
    // Intentionally no auto-away clear here. New sockets start at
    // presence.visible=false; the client confirms visibility moments later
    // and that flips state through evaluatePresence(). Clearing on raw
    // connect would falsely "bring the user back" when a backgrounded
    // service worker reconnects.
  }

  function removeSocket(userId: number, ws: LurkerWebSocket): void {
    const set = socketsByUser.get(userId);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) socketsByUser.delete(userId);
    evaluatePresence(userId);
  }

  function userHasVisibleClient(userId: number): boolean {
    const set = socketsByUser.get(userId);
    if (!set) return false;
    for (const ws of set) {
      if (ws.readyState === ws.OPEN && ws.presence?.visible) return true;
    }
    return false;
  }

  // A visible socket is the user being here, for auto-away (presence.ts) and for
  // push below. "Visible" rather than "connected", so a backgrounded tab counts
  // as absent for both. Auto-away also counts attached IRC clients; push
  // doesn't, since an IRC client has no visibility to report.
  setPresenceSource('web', (userId) => (userHasVisibleClient(userId) ? 1 : 0));

  // Push-suppression gates shared by message and presence pushes: a manual
  // /away on the network the push comes from (when mute_when_away is on —
  // auto-away is the case push matters most, so it's not gated) and the user's
  // configured quiet-hours window.
  // Returns the gate that holds the push, or null: the push log names it (#1272).
  function pushQuietOrAway(userId: number, networkId: number): PushSuppressedReason | null {
    if (effectiveSetting(userId, 'notifications.push.mute_when_away')) {
      const away = getNetworkAwayState(networkId);
      if (isAwayRow(away) && !away!.auto_set) return 'manual_away';
    }
    if (effectiveSetting(userId, 'notifications.push.quiet_hours.enabled')) {
      const startMin = parseHHMM(effectiveSetting(userId, 'notifications.push.quiet_hours.start'));
      const endMin = parseHHMM(effectiveSetting(userId, 'notifications.push.quiet_hours.end'));
      if (startMin != null && endMin != null) {
        const tz = effectiveSetting(userId, 'system.timezone');
        const currentMin = currentMinutesInZone(new Date(), tz);
        if (isInQuietWindow(currentMin, startMin, endMin)) return 'quiet_hours';
      }
    }
    return null;
  }

  // A push that maybePush held back, in the log (#1272). Rows for what
  // deliver() does with the ones that get through are written there. Best
  // effort: the log never gets to break the gate chain.
  function logSuppressed(
    userId: number,
    subject: Omit<PushLogEntry, 'outcome' | 'reason'>,
    reason: PushSuppressedReason,
  ): void {
    try {
      recordPushLog(userId, { ...subject, outcome: 'suppressed', reason });
    } catch (err) {
      console.warn('[push] log write failed:', (err as Error)?.message || err);
    }
  }

  // The user's ignore verdict for a decorated event. Thin wrapper over the
  // module-level ignoreVerdictForEvent; senderHidden reads .hide for the
  // render/reopen path (the .nonotify veto is already folded into `notify` by
  // decorateMessage, so the push gate no longer needs this).
  function ignoreVerdictFor(userId: number, decorated: DecoratedEvent): IgnoreVerdict {
    return ignoreVerdictForEvent(userId, decorated.networkId, {
      nick: decorated.nick,
      userhost: decorated.userhost,
      target: decorated.target,
      text: decorated.text,
      type: decorated.type,
      isDm: !!decorated.dm,
    });
  }

  // True when the user's ignore rules would hide this event (a hide-level match,
  // not a modifier-only one). Shared by the push gate and the closed-DM reopen
  // guard.
  function senderHidden(userId: number, decorated: DecoratedEvent): boolean {
    return ignoreVerdictFor(userId, decorated).hide;
  }

  function maybePush(userId: number, decorated: DecoratedEvent): void {
    if (!decorated || !decorated.notify) return;
    if (decorated.self) return;
    // From here on this is a push that WOULD have gone out, and every way it
    // doesn't (past the device check) is a row in the push log (#1272).
    // `kindKey` is settled first so a suppressed row says what kind it was.
    const kindKey: PushPayloadKind = decorated.selfKicked
      ? 'kicked'
      : decorated.dm
        ? 'dm'
        : decorated.matched
          ? 'highlight'
          : 'always_notify';
    const network = ircManager.getConnection(userId, decorated.networkId)?.network;
    const subject = {
      kind: kindKey,
      networkId: decorated.networkId,
      networkName: network?.name || `net:${decorated.networkId}`,
      target: decorated.target,
      nick: decorated.nick,
      messageId: decorated.id,
    };
    // No push device subscribed → nothing to deliver, and no reason to compute
    // the badge total below (it's an O(buffers) scan). deliver() would no-op on
    // an empty subscription set anyway — bail before the work (#451 review).
    // Not logged: it would be a row per line for every account that never
    // registered a device, saying what the device list already says.
    if (!pushService.hasSubscriptions(userId)) return;
    if (userHasVisibleClient(userId)) {
      logSuppressed(userId, subject, 'visible_client');
      return;
    }
    // The ignore/mute veto — a hide-level or NONOTIFY rule (a muted
    // channel/network/sender — issue #359) — is already folded into
    // `decorated.notify` by decorateMessage, so the `notify` gate above has
    // suppressed those before we reach here; no separate verdict check needed.
    // This decision must live server-side (push fires while no client is open,
    // so a client-side filter can't intercept), and folding it into `notify` is
    // what lets every live client trust the one flag too. The unread badge and
    // render filter stay reactive client-side, so /unignore still reveals. A
    // NOHIGHLIGHT rule deliberately does NOT freeze push — the message is still
    // visible, it just doesn't highlight.
    // Signal kind in priority order (kindKey above): kicked beats DM beats
    // matched beats always_notify. The `kind` doubles as the settings-key
    // namespace, so picking a single priority winner means a DM that also
    // matched a rule still delivers as one notification, gated by the DM master
    // toggle. `kicked` leads because it's the only one that can't overlap — a
    // kick is never a DM and never matches a highlight — so its position is a
    // statement about reading order, not a tiebreak.
    if (!effectiveSetting(userId, `notifications.${kindKey}.enabled`)) {
      logSuppressed(userId, subject, 'kind_disabled');
      return;
    }
    const held = pushQuietOrAway(userId, decorated.networkId);
    if (held) {
      logSuppressed(userId, subject, held);
      return;
    }
    pushService
      .deliver(userId, {
        ...subject,
        bufferId: decorated.bufferId,
        text: decorated.text,
        time: decorated.time,
        // Current unread-highlight total so the SW can set the app-icon badge
        // (#451). The triggering message is already persisted at this point, so
        // the count includes it.
        badge: computeTotalHighlights(userId),
      })
      .catch((err) => console.warn('[push] deliver failed:', err?.message || err));
  }

  // Came-online push: fired from a peer-presence offline→online transition
  // for the peer of a FAVORITED DM (someone under FRIENDS), when no client is
  // visible (the in-app toast owns the visible case). The same
  // enabled/quiet/away gates as message pushes apply, keyed off the
  // friend_online settings namespace — the same key names the contacts-era
  // push used, so preferences set back then revive untouched.
  function maybePushFavoriteOnline(
    userId: number,
    networkId: number,
    nick: string | null | undefined,
  ): void {
    if (!nick) return;
    // Same early bail the message path uses: deliver() runs ensureVapid()
    // BEFORE its own empty-subscription check, so without this every
    // came-online event on a push-less account still does VAPID + DB work.
    if (!pushService.hasSubscriptions(userId)) return;
    // Nothing is logged before the favorite check either: every peer of every
    // DM comes online, and only a favorite's doing so is a push that didn't happen.
    if (!isFavoriteDmPeer(userId, networkId, nick)) return;
    const network = ircManager.getConnection(userId, networkId)?.network;
    const subject = {
      kind: 'friend_online' as const,
      networkId,
      networkName: network?.name || `net:${networkId}`,
      target: nick,
      nick,
    };
    if (userHasVisibleClient(userId)) {
      logSuppressed(userId, subject, 'visible_client');
      return;
    }
    if (!effectiveSetting(userId, 'notifications.friend_online.enabled')) {
      logSuppressed(userId, subject, 'kind_disabled');
      return;
    }
    const held = pushQuietOrAway(userId, networkId);
    if (held) {
      logSuppressed(userId, subject, held);
      return;
    }
    pushService
      .deliver(userId, {
        kind: 'friend_online',
        networkId,
        networkName: network?.name || `net:${networkId}`,
        // target is the friend's nick so a notification tap opens their DM.
        target: nick,
        // The DM row is guaranteed to exist — isFavoriteDmPeer above resolved
        // one to check the favorite — so this always lands, letting a cold tap
        // launch straight into /buffer/<id> (#744). resolveBuffer, not
        // getBuffer: identity is all that's wanted, and getBuffer materializes
        // the full record including +k key decryption, which throws outright on
        // a rotated key-id. No push path should be able to fail that way.
        bufferId: resolveBuffer(userId, networkId, nick)?.id,
        // The contacts model had a display name distinct from the nick; a
        // favorite IS its buffer, so they coincide now. Kept in the payload
        // so shipped iOS builds' tap-routing sees the shape it expects.
        displayName: nick,
        // No `badge` here on purpose (#451 review): a friend coming online isn't
        // a highlight, so the total can't have changed since the last message
        // push set it. The SW no-ops when data.badge is absent, so omitting it
        // avoids an O(buffers) scan that would only re-stamp the same number.
      })
      .catch((err) => console.warn('[push] friend-online deliver failed:', err?.message || err));
  }

  // What a connection has for every one of the user's clients that isn't an
  // IRC event (a DCC transfer row), already shaped as its frame.
  ircManager.on('user-frame', (userId: number, frame: WsPayload) => fanOut(userId, frame));

  // A network was added, edited or removed: by another of the user's clients,
  // or by `/save` here. The rows come from GET /api/networks, so this only
  // says to read them again.
  ircManager.on('network-changed', ({ userId }: { userId: number }) =>
    fanOut(userId, { kind: 'networks-changed' }),
  );

  ircManager.on('event', (rawEvent) => {
    // EnrichedEvent (from ircConnection) is a strict superset of MessageEvent.
    const event = rawEvent as MessageEvent & { userId: number; state?: string };
    const eventUserId = event.userId;
    // A reaction was added or removed (handleReaction). It patches a line the
    // client may or may not have loaded, so it's its own frame rather than an
    // `irc` row: no decoration, no push, no unread bump, and — unlike a message —
    // never a reason to reopen a closed buffer.
    if ((event as { type?: string }).type === 'reaction') {
      const ev = event as unknown as {
        networkId: number;
        bufferId: number;
        target: string;
        messageId: number;
        nick: string;
        value: string;
        self: boolean;
        remove: boolean;
        toSelf: boolean;
        time: string;
      };
      fanOut(eventUserId, {
        kind: 'reaction',
        networkId: ev.networkId,
        bufferId: ev.bufferId,
        target: ev.target,
        messageId: ev.messageId,
        nick: ev.nick,
        value: ev.value,
        self: ev.self,
        remove: ev.remove,
        toSelf: ev.toSelf,
        time: ev.time,
      });
      return;
    }
    // A line was deleted (onRedactLine, #1013): its text is gone and it shows
    // as a placeholder. Its own frame, as a reaction is: a patch to a line the
    // client may hold, never a new row, never a reason to reopen a buffer.
    if ((event as { type?: string }).type === 'message-redacted') {
      const ev = event as unknown as {
        networkId: number;
        bufferId: number;
        target: string;
        messageId: number;
        by: string;
        reason?: string;
        self: boolean;
        time: string;
        text?: string | null;
      };
      fanOut(eventUserId, {
        kind: 'message-redacted',
        networkId: ev.networkId,
        bufferId: ev.bufferId,
        target: ev.target,
        messageId: ev.messageId,
        by: ev.by,
        ...(ev.reason ? { reason: ev.reason } : {}),
        self: ev.self,
        time: ev.time,
        // What it said (#1593), for a client that didn't hold the line's words.
        ...(ev.text ? { text: ev.text } : {}),
      });
      return;
    }
    // Ignore rules whose channel scope followed a renamed or merged buffer
    // (#719): the lists changed with no client having asked, so every tab
    // gets the touched buckets again. Not a message; it stops here.
    if ((event as { type?: string }).type === 'ignore-lists-moved') {
      const scopes = (event as unknown as { scopes?: (number | null)[] }).scopes ?? [];
      for (const scope of scopes) fanOutIgnoreList(eventUserId, scope);
      return;
    }
    // A buffer changed names (a DM peer's NICK, a channel's RENAME). This
    // is a lifecycle frame, not a message — intercept before decoration so it
    // can't leak to clients as a kind:'irc' row. Fanned to EVERY socket
    // including any originator: it describes a fact, not an instruction
    // (docs §9.7). Follow-ups ride behind it on a merge, because the merged
    // counts/pins/draft changed server-side and an idle buffer would
    // otherwise never learn.
    if ((event as { type?: string }).type === 'buffer-renamed') {
      const ev = event as unknown as {
        networkId: number;
        from: string;
        to: string;
        bufferId: number;
        merged?: boolean;
        mergedFromBufferId?: number;
        draftChanged?: boolean;
      };
      fanOut(eventUserId, {
        kind: 'buffer-renamed',
        networkId: ev.networkId,
        from: ev.from,
        to: ev.to,
        bufferId: ev.bufferId,
        merged: !!ev.merged,
        ...(ev.mergedFromBufferId != null ? { mergedFromBufferId: ev.mergedFromBufferId } : {}),
      });
      // Re-served on EVERY rename, not only a merge: a DM's highlight count is
      // keyed on its name (a whole-buffer mute covers the old nick or the new
      // one, #1192), and a NICK is not a countable line, so nothing else would
      // carry the changed count to an idle buffer.
      broadcastReadState(
        eventUserId,
        ev.networkId,
        ev.to,
        getReadState(eventUserId, ev.networkId, ev.to),
        ev.bufferId,
      );
      if (ev.merged) {
        fanOut(eventUserId, pinsChangedFrame(eventUserId, ev.networkId));
        // The merge may have adopted the absorbed row's favorite onto the
        // survivor (renameBuffer.absorbBufferRow) — clients hold favorites by
        // bufferId, so without a re-publish they'd render a ghost entry for
        // the absorbed id until the next favorites mutation or reconnect.
        fanOut(eventUserId, favoritesChangedFrame(eventUserId));
        // And a category membership (#1531), held by bufferId the same way.
        fanOut(eventUserId, categoriesChangedFrame(eventUserId));
        // Same for the absorbed row's thread follows (#1225): they ride to the
        // survivor's id, and clients key them by bufferId.
        scheduleThreadsChanged(eventUserId);
        if (ev.draftChanged) {
          const draft = getDraftForBuffer(eventUserId, ev.bufferId);
          fanOut(eventUserId, {
            kind: 'draft-updated',
            networkId: ev.networkId,
            target: ev.to,
            bufferId: ev.bufferId,
            body: draft?.body ?? '',
            reply: draft?.reply ?? null,
            rev: draftsService.touch(eventUserId, ev.bufferId),
          });
        }
      }
      return;
    }
    const decorated = decorateMessage(eventUserId, event);
    const target = decorated.target;
    if (target && decorated.networkId != null && !target.startsWith(':server:')) {
      const state = getBufferState(eventUserId, decorated.networkId, target);
      if (state === 'closed') {
        // See reopensClosedBuffer for which events outrank a closed flag; anything
        // else is dropped on the floor rather than resurrecting the buffer.
        const selfJoin = decorated.type === 'channel-joined';
        const reopens = reopensClosedBuffer(decorated.type, decorated.id);
        // Ignored senders cannot resurrect a closed DM either. Otherwise an
        // ignored user can force the buffer back into the sidebar simply by
        // sending — a soft harassment vector the client-side render filter
        // doesn't close, since the reopen happens server-side. A self-join has no
        // sender to ignore — it's our own action — so it skips this gate. Their
        // first line to a DM with no row lands here too: the insert mints that
        // row closed (resolveOrMintForInsert), so first contact can't open one.
        const senderIgnored = reopens && !selfJoin && senderHidden(eventUserId, decorated);
        // Nor can a line from a channel we are leaving: between our PART and
        // its echo the channel goes on delivering, and the close that sent the
        // PART is the newer word (#971).
        const leaving =
          reopens &&
          !selfJoin &&
          isChannelTarget(target) &&
          !!ircManager.getConnection(eventUserId, decorated.networkId)?.isLeaving(target);
        if (!reopens || senderIgnored || leaving) return;
        reopenBufferRow(eventUserId, decorated.networkId, target);
        fanOut(eventUserId, {
          kind: 'buffer-reopened',
          networkId: decorated.networkId,
          target,
          bufferId: (decorated as { bufferId?: number }).bufferId ?? null,
        });
      } else if (state === undefined && decorated.id != null) {
        // A persisted event for a target with no registry row mints one — this
        // replaces the old derived-existence-from-messages. Covers first-contact
        // DMs (message OR notice: a NOTICE may create a buffer, #439, it just
        // can't reopen a closed one — that's the branch above) and any stray
        // persisted channel traffic. The event itself flows on unchanged; the
        // client materializes the buffer from it exactly as it always has.
        ensureBufferExists(eventUserId, decorated.networkId, target);
      }
    }
    // A reply changed the user's followed threads (ircConnection.persist) —
    // a server-side fact for the frame below, not part of the row.
    const threadsChanged = !!(decorated as { threadsChanged?: boolean }).threadsChanged;
    delete (decorated as { threadsChanged?: boolean }).threadsChanged;
    fanOut(eventUserId, { ...decorated, kind: 'irc' });
    if (threadsChanged) scheduleThreadsChanged(eventUserId);
    maybePush(eventUserId, decorated);
    // A friend coming online is a presence transition, not a message, so it
    // bypasses maybePush (no `notify`); push it on its own path.
    if (event.type === 'peer-presence' && (event as { cameOnline?: boolean }).cameOnline) {
      maybePushFavoriteOnline(eventUserId, event.networkId, event.nick);
    }
    // A server-side path deleted a favorited buffer outright (evictChannel's
    // 470-forget is the one such path today) — the FK cascade took the
    // favorite row with it, so re-publish the authoritative list or every
    // client keeps a ghost entry for the dead buffer id.
    if ((event as { favoritesChanged?: boolean }).favoritesChanged) {
      fanOut(eventUserId, favoritesChangedFrame(eventUserId));
    }
    // The same for one that was in a category (#1531).
    if ((event as { categoriesChanged?: boolean }).categoriesChanged) {
      fanOut(eventUserId, categoriesChangedFrame(eventUserId));
    }

    // Countable persisted events change the buffer's unread/highlight counts
    // for this user. Broadcast the recomputed read-state so every tab —
    // including inactive ones — reflects the new badge without the client
    // having to mirror the server's counting logic. The `:server:` buffer also
    // counts 'error' lines (a disconnect/quit echo, a kill/ban); without matching
    // that here the badge wouldn't refresh until the NEXT countable event landed
    // (e.g. a reconnect's "Connecting…" notice) — the delayed-badge bug (#470).
    if (
      decorated.id != null &&
      decorated.target &&
      typeCountsForUnread(decorated.target, decorated.type)
    ) {
      const lastReadId = getReadState(eventUserId, decorated.networkId, decorated.target);
      broadcastReadState(
        eventUserId,
        decorated.networkId,
        decorated.target,
        lastReadId,
        (decorated as { bufferId?: number }).bufferId ?? null,
      );
    }

    if (event.type === 'chanlist-end' && event.networkId) {
      chanlistInFlight.delete(event.networkId);
    }
    // A disconnect mid-/LIST means RPL_LISTEND will never arrive — release
    // the in-flight guard and reconcile the meta row so the next attempt
    // (after reconnect) isn't blocked by stale state.
    if (event.type === 'state' && event.state === 'disconnected' && event.networkId) {
      if (chanlistInFlight.delete(event.networkId)) {
        try {
          chanlistDb.setMeta(event.networkId, { inProgress: false });
        } catch (_) {
          /* ignore */
        }
      }
    }

    // After an IRC (re)connect, only auto-rejoined channels fire JOIN events,
    // so any buffer the user had parted (or any buffer that simply pre-dates
    // the live session) wouldn't otherwise reappear in the client's buffer
    // list until a page refresh. Re-emit a fresh snapshot to every active
    // socket so the buffer list always reflects the server's source of truth.
    //
    // Pass freshNetworkId so the just-connected network's buffers ship as lazy
    // SHELLS (they hydrate on open). ws.sinceId has been advanced by live events
    // on OTHER networks, so a cursor read against this network's persisted
    // history (all id <= sinceId) would return zero events and leave the user
    // staring at an empty buffer until a page refresh; a shell reappears in the
    // list and fetches its content on demand instead. (Note: a channel's shell
    // `joined` is read at this 'connected' instant, before auto-rejoin JOINs
    // land, so it may briefly render dimmed until its JOIN event arrives.)
    if (event.type === 'state' && event.state === 'connected') {
      const set = socketsByUser.get(event.userId);
      if (set) {
        for (const ws of set) {
          if (ws.readyState === ws.OPEN) sendSnapshot(ws, event.userId, event.networkId);
        }
      }
    }
  });

  settingsService.on('event', ({ userId, changes, resets }) => {
    // #627: the raw setting isn't the effective cap — it still has to clear the
    // transport ceiling and any operator-baked policy cap. The user's OWN change
    // already has a delivery path right here, so recompute rather than leaving
    // them compressing against a stale number until they next reconnect (lower it
    // and every upload 413s; raise it and they over-compress for nothing).
    // #872: the advertised image dimension rides the same way, for the same
    // reason. Either key re-sends both — they're resolved together, and each is
    // an absolute value a client can simply re-apply.
    const touchedLimits =
      changes &&
      ('uploads.image.max_upload_mb' in changes || 'uploads.image.max_dimension' in changes);
    fanOut(userId, {
      kind: 'settings',
      changes: changes || {},
      ...(Array.isArray(resets) && resets.length ? { resets } : {}),
      ...(touchedLimits
        ? advertisedUploadLimits(userId, findUserById(userId)?.role === 'admin')
        : {}),
    });
    // If the user toggled / shortened auto-away while nothing counts as them
    // being here, restart the pending wait with the new value.
    const touchedAway =
      changes && ('away.auto.enabled' in changes || 'away.auto.delay_seconds' in changes);
    if (touchedAway) rescheduleAutoAway(userId);
    // Reply threads on or off changes what every channel's unread counts
    // (#1225, computeUnreadFor): recount them all, as a reconnect would.
    const touchedThreads =
      (changes && 'chat.threads' in changes) ||
      (Array.isArray(resets) && resets.includes('chat.threads'));
    if (touchedThreads) {
      rebroadcastAllReadState(userId);
      // And the followed list: with the setting off nothing publishes a follow's
      // moving count, so turning it on serves the counts as they stand.
      scheduleThreadsChanged(userId);
    }
  });

  highlightRulesService.on('change', ({ userId }) => {
    fanOut(userId, { kind: 'highlight-rules-changed' });
  });

  // Command aliases (#276). Refetch-on-any-change, like highlight rules.
  aliasesService.on('change', ({ userId }: { userId: number }) => {
    fanOut(userId, { kind: 'aliases-changed' });
  });

  // Saved theme presets changed (create/update/delete, this or another device).
  // Refetch-on-any-change like highlight rules: the list is small and the event
  // needs no payload contract that way.
  themesService.on('change', ({ userId }: { userId: number }) => {
    fanOut(userId, { kind: 'themes-changed' });
  });
  // Uploaded avatar sets (#607): same refetch-on-any-change contract.
  avatarSetsService.on('change', ({ userId }: { userId: number }) => {
    fanOut(userId, { kind: 'avatar-sets-changed' });
  });

  // System-console fan-out. User-scoped lines reach just that user's tabs;
  // global lines (server startup, etc.) reach every connected user — they
  // describe shared infrastructure, not per-user state.
  systemLog.on('line', (rawLine) => {
    const line = rawLine as LogLine;
    // Global lines reach every connected user; per-user lines just that user.
    const recipients = line.userId == null ? [...socketsByUser.keys()] : [line.userId];
    const notable = systemLineNotifies(line);
    const event = systemLineToEvent(line);
    for (const userId of recipients) {
      fanOut(userId, { kind: 'irc', ...event });
      // Notable lines (admin/error) bump the system buffer's unread, so refresh
      // its badge live. Routine lifecycle lines skip this — they don't count
      // toward unread, so re-broadcasting would just be a no-op frame.
      if (notable) {
        broadcastReadState(userId, null, SYSTEM_TARGET, getReadState(userId, null, SYSTEM_TARGET));
      }
    }
  });

  // Drafts fan out to every tab of the same user. `originWs` is the socket
  // that triggered the change (if any) and gets excluded so the originator
  // doesn't clobber its own optimistic state with a stale echo. HTTP-driven
  // writes (sendBeacon on tab close) pass null and reach every tab.
  draftsService.on(
    'change',
    ({ userId, networkId, target, bufferId, body, reply, rev, originWs }) => {
      fanOut(
        userId,
        { kind: 'draft-updated', networkId, target, bufferId, body, reply, rev },
        originWs ? { exceptWs: originWs } : undefined,
      );
    },
  );

  // When a user is deleted, their WS connections are still authenticated
  // against a session that just got cascade-deleted. Stale handlers would
  // write to per-user tables (buffer_reads, user_settings, …) that no
  // longer have a parent row, hitting FK violations. Close the sockets
  // here so any in-flight message handlers stop firing.
  ircManager.on('user-disposed', ({ userId }) => {
    const set = socketsByUser.get(userId);
    if (set) {
      for (const ws of set) {
        try {
          ws.close(1000, 'user removed');
        } catch (_) {
          /* ignore */
        }
      }
      socketsByUser.delete(userId);
    }
    clearAutoAway(userId);
    systemLog.dropUser(userId);
  });

  // Pause: the user keeps their session and sockets — unlike a delete. Flip
  // every open tab to read-only in place and drop the pending auto-away timer.
  // The IrcConnections were already torn down by ircManager.suspendUser; here
  // we only react on the socket layer.
  ircManager.on('user-suspended', ({ userId }) => {
    const set = socketsByUser.get(userId);
    if (set) {
      for (const ws of set) ws.accountPaused = true;
    }
    clearAutoAway(userId);
    fanOut(userId, { kind: 'account-state', paused: true });
  });

  // Resume: clear the read-only flag on open tabs and drop the banner.
  // ircManager.resumeUser has already re-established autoconnect networks, whose
  // connection lifecycle events fan out through the normal snapshot/event path.
  ircManager.on('user-resumed', ({ userId }) => {
    const set = socketsByUser.get(userId);
    if (set) {
      for (const ws of set) ws.accountPaused = false;
    }
    fanOut(userId, { kind: 'account-state', paused: false });
  });

  // Restrictions changed: the same frame, carrying the new set so an open tab
  // narrows (or widens) its picker and attach button in place. `paused` rides
  // along unchanged so a client that reads the frame as "the account's state"
  // is not told something false by its absence.
  ircManager.on('user-restricted', ({ userId, restrictions }) => {
    fanOut(userId, {
      kind: 'account-state',
      paused: findUserById(userId)?.is_paused === 1,
      restrictions,
    });
  });

  httpServer.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    if (!req.url || !req.url.startsWith('/ws')) return;
    // #574: reject a cross-site browser upgrade before we touch auth or the DB.
    // Native clients send no Origin and pass; same-origin/allowlisted pass.
    if (!isAllowedUpgradeOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    // #569: a client too old for this server is told to update (426) rather than
    // handed a snapshot it would mis-render. A client that announces no version
    // (?v absent) is treated as current — the web client ships in lockstep and
    // any native build predating the handshake speaks today's protocol.
    const clientVersion = parseProtocolParam(req.url);
    if (clientVersion !== null && clientVersion < MIN_PROTOCOL_VERSION) {
      socket.write('HTTP/1.1 426 Upgrade Required\r\n\r\n');
      socket.destroy();
      return;
    }
    const auth = authenticateUpgrade(req, sessionSecret);
    if (!auth) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const { user, oauthTokenId } = auth;
    // `?since=N` cursors the initial backlog: a reconnecting client passes the
    // highest event id it has, and the server ships only events newer than that
    // for each buffer. The first connect omits it (or sends 0), getting the
    // current "last 50 per buffer" behavior. Hostname is irrelevant — URL
    // wants a base for relative parsing.
    const initialSinceId = parseSinceParam(req.url);
    touchUserLastSeen(user.id);
    wss.handleUpgrade(req, socket, head, (ws) => {
      const lurkerWs = ws as LurkerWebSocket;
      lurkerWs.userId = user.id;
      lurkerWs.sinceId = initialSinceId;
      lurkerWs.protocolVersion = clientVersion ?? PROTOCOL_VERSION;
      lurkerWs.presence = { visible: false };
      lurkerWs.isAlive = true;
      lurkerWs.userAgent = req.headers['user-agent']?.slice(0, 300) ?? null;
      lurkerWs.connectedAt = new Date().toISOString();
      lurkerWs.accountPaused = user.is_paused === 1;
      if (oauthTokenId !== null) lurkerWs.oauthTokenId = oauthTokenId;
      addSocket(user.id, lurkerWs);
      onConnection(lurkerWs, user);
    });
  });

  function onConnection(ws: LurkerWebSocket, user: User): void {
    sendSnapshot(ws, user.id);

    ws.on('message', (raw) => {
      // This socket's session was revoked mid-connection (account recovery).
      // `ws.close()` does not stop inbound dispatch — it only sends a frame —
      // so without this, a peer that declines to answer keeps acting as the
      // account for the whole close-handshake window.
      if (ws.revoked) return;
      // #574: per-socket flood control, checked before JSON.parse so a flood
      // pays no parse cost. Exhausting the bucket closes the socket (1008 policy
      // violation) rather than dropping silently — a client at this rate is
      // misbehaving, and closing makes it stop.
      if (!allowInboundMessage(ws)) {
        console.warn(`[wsHub] user ${user.id} exceeded WS message rate; closing socket`);
        try {
          send(ws, { kind: 'error', text: 'message rate exceeded' });
        } catch (_err) {
          /* socket may already be unwritable */
        }
        ws.close(1008, 'message rate exceeded');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString());
      } catch (_err) {
        send(ws, { kind: 'error', text: 'invalid json' });
        return;
      }
      // Valid JSON is not yet a frame: `null`, a number, a string and an array
      // all parse, and the dispatcher reads `msg.type` off whatever arrived.
      // A throw out of this listener is an uncaughtException, which the fatal
      // handler (#442) turns into process.exit — one frame from one signed-in
      // user dropping every user's IRC. So the shape is checked once here, and
      // whatever the dispatcher still throws on a frame is contained the way
      // sendSnapshot contains the opening burst, and for the same reason: the
      // fatal handler records and exits, it does not make a throw survivable.
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        send(ws, { kind: 'error', text: 'invalid frame' });
        return;
      }
      const msg = parsed as WsPayload;
      try {
        // Timed: a frame whose handler holds the loop is named on the stall
        // line (syncWork.ts).
        timeSyncWork(
          () => `ws ${frameType(msg)}`,
          () => handleClientMessage(ws, user, msg),
        );
      } catch (err) {
        console.error(`[wsHub] user ${user.id} '${frameType(msg)}' frame threw:`, err);
        try {
          send(ws, { kind: 'error', text: 'invalid frame' });
          // The originating tab may be waiting on this frame's ACK.
          if (msg.clientId) {
            send(ws, {
              kind: 'send-result',
              clientId: msg.clientId,
              ok: false,
              error: 'invalid-frame',
            });
          }
        } catch (_err) {
          /* socket may already be unwritable */
        }
      }
    });

    ws.on('pong', () => noteHeartbeatPong(ws, user.id));

    ws.on('close', () => {
      removeSocket(user.id, ws);
    });
    ws.on('error', () => {
      removeSocket(user.id, ws);
    });
  }

  // Wrapper around the (synchronous) snapshot builder. Two jobs: (1) time it,
  // so a stall serving one connect is visible; (2) contain any throw so a bad
  // snapshot for ONE client can't take down the process and drop every user's
  // IRC. Still load-bearing after #442's global fatal handler: that handler
  // records the failure and EXITS (a process in unknown state must not limp
  // on) — it does not make uncontained throws survivable, so removing this
  // catch would turn one bad snapshot into every user's IRC dropping.
  function sendSnapshot(
    ws: LurkerWebSocket,
    userId: number,
    freshNetworkId: number | null = null,
  ): void {
    const startedAt = Date.now();
    let b: SnapshotBreakdown = {
      bufferCount: 0,
      snapshotBytes: 0,
      fresh: false,
      networksMs: 0,
      seedsMs: 0,
      onlineMs: 0,
      offlineMs: 0,
      unreadMs: 0,
      sliceMs: 0,
      offlineServerMs: 0,
      offlineShellMs: 0,
    };
    let ok = false;
    try {
      b = sendSnapshotInner(ws, userId, freshNetworkId);
      ok = true;
    } catch (err) {
      console.error(
        `[wsHub] snapshot for user ${userId} failed after ${Date.now() - startedAt}ms ` +
          `(IRC left intact):`,
        err,
      );
    }
    const ms = Date.now() - startedAt;
    // Only attribute phases on success — a throw leaves the breakdown at its
    // zero defaults, which would mislead exactly when the log is meant to help.
    if (ok && ms >= SNAPSHOT_SLOW_MS) {
      console.warn(
        `[wsHub] snapshot for user ${userId} took ${ms}ms across ${b.bufferCount} buffers ` +
          `(${b.fresh ? 'fresh/shells' : 'resume'}, snapshot frame ${b.snapshotBytes} bytes) — ` +
          `networks=${b.networksMs}ms seeds=${b.seedsMs}ms ` +
          `online=${b.onlineMs}ms offline=${b.offlineMs}ms [online split: unread=${b.unreadMs}ms ` +
          `slice=${b.sliceMs}ms rest=${Math.max(0, b.onlineMs - b.unreadMs - b.sliceMs)}ms] ` +
          `[offline split: server=${b.offlineServerMs}ms shells=${b.offlineShellMs}ms]. ` +
          `Runs synchronously on the event loop; on slow storage or a large account this can starve ` +
          `IRC socket I/O and trip ping timeouts (see [event-loop] logs). networks=per-network state blob; ` +
          `unread≈computeUnreadFor(+frame assembly), slice=buildResumeSlice reads, ` +
          `rest=sends/input-history/overhead.`,
      );
    }
  }

  function sendSnapshotInner(
    ws: LurkerWebSocket,
    userId: number,
    freshNetworkId: number | null = null,
  ): SnapshotBreakdown {
    forgetCachedSettings(userId);
    const tNetworks = Date.now();
    const networks = ircManager.snapshotForUser(userId);
    const networksMs = Date.now() - tNetworks;
    const tSeeds = Date.now();
    // A fresh connect (no resume cursor yet) means an empty client with no
    // active buffer — Lurker auto-focuses nothing on load. So we ship channel/DM
    // buffers as lazy shells (no backlog) below. `cursor` hands the client the
    // current global max id as its "caught up to now" mark, so its very next
    // reconnect's ?since only pulls genuinely-new events instead of re-gap-
    // filling everything it was never sent. Resume connects (sinceId>0) keep the
    // full gap-fill path untouched.
    const isFreshConnect = (ws.sinceId || 0) === 0;
    const cursor = isFreshConnect ? maxMessageId() : 0;
    // #627: the effective upload cap rides the snapshot so a client can size media
    // to fit BEFORE it starts an upload — lurker-ios compresses video against this
    // number, and hardcoded a Cloudflare-safe guess until it existed. Advisory: it
    // is resolved for the user's DEFAULT uploader at connect time, so a per-upload
    // override or an operator change mid-session is still settled by the 413.
    // #872: `maxStaticImageDimension` rides beside it — the longest edge the
    // pipeline keeps of a static image, so a phone can shrink a 48MP photo before
    // sending it instead of uploading ~100 MB to produce a ~300 KB WebP.
    const {
      maxUploadBytes,
      maxStaticImageDimension,
      maxChunkedUploadBytes,
      uploadChunkBytes,
      uploadCeilingBytes,
    } = advertisedUploadLimits(userId, findUserById(userId)?.role === 'admin');
    // Global ignore rules (network_id NULL) aren't tied to any one network blob,
    // so they ride alongside the per-network snapshot as their own field (#350).
    const snapshotJson = JSON.stringify({
      kind: 'snapshot',
      // #569: the server's protocol version rides the snapshot so a client that
      // connected without pre-checking GET /api/config still learns what the
      // server speaks and can degrade knowingly.
      protocolVersion: PROTOCOL_VERSION,
      maxUploadBytes,
      maxStaticImageDimension,
      // #650: what a chunked upload session takes, file and chunk.
      maxChunkedUploadBytes,
      uploadChunkBytes,
      // #1131: the instance ceiling, the bound on the user's own cap setting.
      uploadCeilingBytes,
      // #527: the Jitsi Meet server the admin named for /jitsi, or null.
      jitsiUrl: instanceJitsiUrl(),
      networks,
      globalIgnores: ircManager.listGlobalIgnoresFor(userId),
      // #1464: the user's stored setting overrides, the `values` of
      // GET /api/settings/bootstrap. The only other carrier is the `settings`
      // frame, which a client that was disconnected never received, so every
      // connect restates them and a setting changed elsewhere meanwhile lands.
      settings: getUserSettings(userId),
      // The saved themes ride beside them, as on the bootstrap and for its
      // reason: a pointer in `settings` at a theme the client has not fetched
      // would render as the built-in one until a separate GET answered.
      themes: themesService.list(userId),
      ...(isFreshConnect ? { cursor } : {}),
    });
    // Measured, because this is ONE WebSocket message and a client may cap
    // what it reads (lurker-ios#257 was invisible in the server log: the
    // client just dropped). The member lists left this frame in lurker#1292;
    // `userMetadata` is the other per-nick map still in it.
    const snapshotBytes = Buffer.byteLength(snapshotJson);
    if (snapshotBytes >= SNAPSHOT_LARGE_BYTES) {
      console.warn(
        `[wsHub] snapshot frame for user ${userId} is ${snapshotBytes} bytes ` +
          `(${networks.length} networks). A native client may refuse a single message this large.`,
      );
    }
    sendJson(ws, snapshotJson);
    // The account's current state, with every snapshot. The same frame is
    // otherwise sent only on a change, so a tab that was away when the change
    // landed (or a fresh login, whose response carries neither field) would
    // run on what it last knew until something changed again. Behind the
    // snapshot, which every client reads as the first frame, and ahead of the
    // terminator below, which has to stay the burst's last word.
    const account = findUserById(userId);
    if (account) {
      send(ws, {
        kind: 'account-state',
        paused: account.is_paused === 1,
        restrictions: restrictionsOf(account),
      });
    }
    // Drafts ship once per snapshot, separate from per-buffer backlog frames —
    // the keying is global to the user, not per-buffer, so a single message is
    // cheaper than fanning a body field into every backlog row.
    send(ws, { kind: 'draft-snapshot', drafts: draftsService.snapshotForUser(userId) });
    // No bookmark seed here on purpose. There used to be an id-only snapshot so
    // the message context menu could flip its label ("Save" ↔ "Remove bookmark")
    // without a round-trip — but it shipped EVERY id the account had ever saved,
    // on every connect, and unlike drafts that set only ever grows.
    // Bookmark state now rides on the message rows themselves (`bookmarked`, see
    // db/messages.ts BOOKMARKED_COL), so a client learns what it saved from the
    // lines it actually renders and holds state bounded by what it has loaded.
    // System buffer seed: the app-scoped system log rides the same 'backlog'
    // frame network buffers use (events + read-state + hasMoreOlder), so the
    // client treats it like any other buffer — no bespoke system-log path (#355).
    // Always the latest slice (the system id space is independent of the
    // `?since` cursor); the client dedupes/gap-fills by id, so a re-snapshot on
    // resync is safe. See buildSystemBacklog.
    send(ws, buildSystemBacklog(userId));
    // Favorites seed: the same frame later corrections use, so one client
    // handler covers connect and every favorite/unfavorite/reorder after it.
    // User-level (favorites span networks), one frame per snapshot.
    send(ws, favoritesChangedFrame(userId));
    // Custom categories (#1531), likewise.
    send(ws, categoriesChangedFrame(userId));
    // Followed reply threads, the same way: one frame covers connect and after.
    send(ws, threadsChangedFrame(userId));
    const readState = listReadStateForUser(userId);
    const clearedState = listClearedStateForUser(userId);
    // Walk the shared enumerator ONCE per snapshot and reuse it for both the live
    // loop and the offline backlog. Each walk runs one listBufferStatesForUser query
    // plus listNetworksForUser (SELECT * + decryptRow), so materializing here —
    // rather than iterating the generator separately in the live loop and again
    // in buildOfflineBacklogFrames — keeps those reads at 1× on this
    // ping-timeout-sensitive path (#454/#460). The array holds buffer references
    // (incl. live conns), which stay valid for the rest of this synchronous
    // snapshot. The system buffer / :server: / closed-joined precedence rules
    // all live in the enumerator. Counted in seedsMs (it's a bulk pre-loop read
    // like readState/clearedState), so onlineMs/offlineMs stay pure per-buffer
    // frame-build time.
    const allTargets = [...eachUserBufferTarget(userId)];
    const seedsMs = Date.now() - tSeeds;
    const tOnline = Date.now();
    let maxSentId = ws.sinceId || 0;
    let bufferCount = 0;
    let unreadMs = 0;
    let sliceMs = 0;
    // Live loop: the enumerator yields the system buffer and offline networks too —
    // skip both here. The system buffer ships via its own frame above, and offline
    // networks are handled by buildOfflineBacklogFrames below (same materialized set).
    for (const { networkId: nid, target, bufferId, conn } of allTargets) {
      if (nid == null || !conn) continue;
      // Fresh-network branch: this connection just came online, so the client
      // has never received a backlog frame for any of its buffers this
      // session. ws.sinceId has been advanced by live events on other
      // networks, so a cursor read would return nothing — ship the full
      // recent slice instead.
      const isFreshNetwork = freshNetworkId != null && conn.network.id === freshNetworkId;
      // Fresh connect (empty client, nothing focused) or a just-connected
      // network: ship a lazy SHELL for channel/DM buffers instead of reading
      // their backlog. Lurker auto-focuses nothing on load, so no messages are
      // needed up front — the client hydrates whatever the user actually opens
      // (activate() → reattachToLive). The :server: pseudo-buffer stays real
      // (one cheap read per network; it holds connection notices worth seeing
      // without a click). isFreshNetwork routes here too: its buffers' history
      // all predates the advanced cursor, so a gap read would be empty — a
      // shell is both correct and cheaper than the old forced-latest slice.
      // Read/cleared state comes from the bulk maps this loop already built
      // (listReadStateForUser/listClearedStateForUser) — thread them through so
      // neither the shell nor the resume frame re-issues a per-buffer point
      // query (the O(buffers) synchronous work the shell optimization exists to
      // cut).
      const key = `${conn.network.id}::${target}`;
      const precomputed = {
        lastReadId: readState[key] || 0,
        cleared: clearedState[key] ?? { clearedBeforeId: 0, clearedAt: null },
        // The walk already carries the id — bufferStateFields skips its resolve.
        bufferId,
      };
      if ((isFreshConnect || isFreshNetwork) && !target.startsWith(':server:')) {
        // Shell path: the only per-buffer work is buildBufferShell's unread
        // count (bufferStateFields → computeUnreadFor), so it goes to unreadMs.
        const tShell = Date.now();
        const shell = buildBufferShell(
          userId,
          conn.network.id,
          target,
          channelJoined(target, conn),
          precomputed,
        );
        unreadMs += Date.now() - tShell;
        // A shell on a RESUME socket is a network that came back while the
        // client held its buffers (isFreshNetwork): the client will not
        // hydrate what it already shows, so the list rides the shell
        // (lurker#1292). A fresh connect holds nothing, and its hydration asks.
        if (!isFreshConnect) sendNames(ws, userId, conn.network.id, target);
        send(ws, shell);
        bufferCount += 1;
        continue;
      }
      // Resume cursor: ship the gap the client missed (id > sinceId), or a
      // fresh latest slice + reset flag when that gap exceeds the cap (see
      // buildResumeSlice for the gap/reset rationale).
      const tSlice = Date.now();
      const slice = buildResumeSlice(userId, conn.network.id, target, ws.sinceId || 0);
      sliceMs += Date.now() - tSlice;
      const events = slice.events;
      for (const e of events) {
        if (e.id != null && e.id > maxSentId) maxSentId = e.id;
      }
      // Per-buffer input history for up-arrow recall — a recent slice
      // (INPUT_HISTORY_SLICE); older entries stay in the DB (no pagination
      // request exists, so this slice is the recall depth). The 'history' latest
      // reply re-seeds it when a shell is opened.
      const inputHistory = inputHistoryFields(userId, conn.network.id, target, INPUT_HISTORY_SLICE);
      // Speakers are deliberately NOT shipped on connect. The sidebar doesn't
      // use them, and computing them per buffer here (listSpeakers scanning
      // history × every buffer) was the snapshot's dominant cost once the other
      // scans were fixed. Nick autocomplete seeds them when you actually OPEN a
      // buffer (the 'history' latest reply carries them — see applyLatestReplace)
      // and live via recordSpeaker; omitting the key here leaves the client's
      // existing map untouched.
      const tUnread = Date.now();
      const stateFields = bufferStateFields(userId, conn.network.id, target, precomputed);
      unreadMs += Date.now() - tUnread;
      // A real slice for a live channel carries its list ahead of it
      // (lurker#1292): the client holds this buffer across the resume and
      // will not hydrate it again, and the gap's join/part rows are history,
      // not membership.
      sendNames(ws, userId, conn.network.id, target);
      send(ws, {
        kind: 'backlog',
        networkId: conn.network.id,
        target,
        events,
        // reset=true means the resume gap overflowed the cap and `events` is
        // a fresh latest slice — the client must replace its buffer, not
        // append, or it splices a permanent hole (issue #205).
        reset: slice.reset,
        // The same decision, stated so a client doesn't have to re-derive it
        // from `reset` + `networkId` + whether it sent ?since.
        mode: slice.mode,
        hasMoreOlder: slice.hasMoreOlder,
        joined: channelJoined(target, conn),
        ...stateFields,
        ...inputHistory,
      });
      bufferCount += 1;
    }
    const onlineMs = Date.now() - tOnline;
    const tOffline = Date.now();
    const offlineSplit = { serverMs: 0, shellMs: 0 };
    // Offline networks (no live connection) ship their buffers as lightweight
    // SHELLS (buffer row + unread/read state, no message rows) rather than the
    // full recent slice. The client hydrates a shell's history on first open via
    // reattachToLive (buffers.ts activate() → 'history' mode:'latest'), the same
    // lazy path brand-new buffers already use. This keeps the connect snapshot
    // from reading recent backlog for every historical/offline buffer — the bulk
    // of the synchronous read burst on a long-lived account. Reuses the enumeration
    // materialized above so this doesn't re-run the per-network DB reads.
    for (const frame of buildOfflineBacklogFrames(userId, allTargets, offlineSplit)) {
      for (const e of frame.events as Array<{ id?: number | null }>) {
        if (e.id != null && e.id > maxSentId) maxSentId = e.id;
      }
      send(ws, frame);
      bufferCount += 1;
    }
    const offlineMs = Date.now() - tOffline;
    // Advance the resume cursor past everything we just shipped, so the next
    // sendSnapshot (in-band 'snapshot' request, or another IRC-state trigger)
    // resumes from where this snapshot left off. On a fresh (shell) connect we
    // shipped almost no message rows, so pin the cursor to the global max we
    // handed the client — otherwise a later re-snapshot on this socket would
    // re-gap-fill everything the shells deliberately skipped.
    ws.sinceId = Math.max(maxSentId, cursor);
    // Terminal frame (#635). Everything above ships synchronously with nothing
    // marking the end, so until now "no row for this buffer yet" and "no such
    // buffer" were the same observation no matter how long a client waited.
    // That wedges any client that navigates by KEY rather than by tapping an
    // existing row — a native app restoring its last buffer, or opening one
    // from a notification — on a permanent "Loading messages…".
    //
    // The absence has to be provable here rather than inferred: `snapshot`'s
    // per-network `channels` is empty for every network with no live
    // connection and is read before auto-rejoin JOINs land even for one that
    // has it, so it is NOT authoritative for buffer existence; and probing with
    // `open-buffer` is worse still, since handleOpenBuffer treats an unknown
    // `#channel` as a request to JOIN it.
    //
    // Deliberately inside sendSnapshotInner, so a throw mid-burst suppresses
    // it: a truncated snapshot has NOT proved anything about the buffers it
    // never reached, and a client is better left on today's spinner than told
    // a buffer it owns doesn't exist. Sent on every snapshot (connect, in-band
    // resync, and the fresh-network re-emit) — it terminates whichever burst
    // just went out, and carries no state of its own.
    send(ws, { kind: 'backlog-complete' });
    return {
      bufferCount,
      snapshotBytes,
      fresh: isFreshConnect,
      networksMs,
      seedsMs,
      onlineMs,
      offlineMs,
      unreadMs,
      sliceMs,
      offlineServerMs: offlineSplit.serverMs,
      offlineShellMs: offlineSplit.shellMs,
    };
  }

  // A frame whose field is not the type the handler needs, on a path the verb
  // registry does not type. Answered like every other rejection here — an
  // error frame, and a send-result for a tab waiting on this clientId — so a
  // client bug is visible rather than a silent no-op.
  function rejectField(ws: LurkerWebSocket, msg: WsPayload, field: string): void {
    send(ws, { kind: 'error', text: `invalid frame: ${frameType(msg)}.${field}` });
    if (msg.clientId) {
      send(ws, { kind: 'send-result', clientId: msg.clientId, ok: false, error: 'invalid-frame' });
    }
  }

  // A draft write is answered when it carries a clientId, so the client knows
  // the server has it: one sent into a socket that was already dead is never
  // answered, and the client sends it again after it reconnects.
  // A refusal is `unknown-buffer` (it named no buffer of theirs, nothing was
  // stored) or `stale` (the draft here was typed later). A stale writer is
  // then sent the draft that stands, which the fan-out skipped it for.
  function ackDraft(
    ws: LurkerWebSocket,
    msg: WsPayload,
    networkId?: number,
    target?: string,
    result: DraftWrite = { ok: false, error: 'unknown-buffer' },
  ): void {
    if (msg.clientId) {
      send(ws, {
        kind: 'send-result',
        clientId: msg.clientId,
        ok: result.ok,
        ...(result.ok ? { data: { rev: result.rev } } : { error: result.error }),
      });
    }
    if (result.ok || result.error !== 'stale') return;
    send(ws, {
      kind: 'draft-updated',
      networkId,
      target,
      bufferId: result.bufferId,
      body: result.current?.body ?? '',
      reply: result.current?.reply ?? null,
      rev: result.rev,
    });
  }

  function handleClientMessage(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
    const userId = user.id;
    // Any message that carries a networkId must reference a network the caller
    // owns. Handlers below trust msg.networkId, so the check belongs here at
    // the boundary rather than at each call site. Messages without a
    // networkId (presence, snapshot, away, back) fall through.
    if (msg && msg.networkId !== undefined && msg.networkId !== null) {
      const networkId = Number(msg.networkId);
      if (!Number.isInteger(networkId) || !ownsNetwork(userId, networkId)) {
        send(ws, { kind: 'error', text: 'unknown network' });
        // Surface the failure on the originating message's ACK, so the client
        // can stop pretending it succeeded (or waiting on it).
        if (msg.clientId) {
          send(ws, {
            kind: 'send-result',
            clientId: msg.clientId,
            ok: false,
            error: 'unknown-network',
          });
        }
        return;
      }
      msg.networkId = networkId;
    }
    // Read-only guard for paused accounts. Reject anything that would touch IRC;
    // reads and local view state fall through to the switch. Resolve the
    // optimistic bubble on send/action so the originating tab stops showing it
    // as pending instead of hanging forever.
    if (ws.accountPaused && PAUSED_BLOCKED_TYPES.has(msg.type as string)) {
      send(ws, { kind: 'error', text: 'account paused' });
      if (msg.clientId) {
        send(ws, {
          kind: 'send-result',
          clientId: msg.clientId,
          ok: false,
          error: 'account-paused',
        });
      }
      return;
    }
    switch (msg.type) {
      case 'presence': {
        const next = !!msg.visible;
        const prev = ws.presence?.visible === true;
        ws.presence = { visible: next };
        if (next !== prev) evaluatePresence(userId);
        break;
      }
      case 'send':
      case 'action': {
        // Both share the same shape and the same WS-only echo on clientId.
        // The verb returns { ok, error? }; we translate to send-result on
        // behalf of the originating tab so its optimistic bubble can resolve.
        const verbName = msg.type === 'send' ? 'send_message' : 'send_action';
        let result: { ok: boolean; error?: string };
        try {
          result = callVerb(
            verbName,
            { userId, scope: 'read-write', transport: 'ws' },
            {
              networkId: msg.networkId,
              target: msg.target,
              text: msg.text,
              // IRCv3 reply (#993): the id of the line this answers.
              ...(Number.isInteger(msg.replyTo) ? { replyTo: msg.replyTo } : {}),
              ...markupOf(msg.markup),
            },
          ) as { ok: boolean; error?: string };
        } catch (err) {
          result = { ok: false, error: (err as NodeJS.ErrnoException).code || 'error' };
        }
        if (msg.clientId) {
          send(ws, {
            kind: 'send-result',
            clientId: msg.clientId,
            ok: !!result.ok,
            error: result.ok ? undefined : result.error,
          });
        }
        break;
      }
      case 'notice': {
        // The verb sends the NOTICE and publishes a self-copy that fans out to
        // every tab, so there's no optimistic bubble — but we still resolve the
        // originating tab's ACK on clientId (like send/action) so a not-connected
        // or validation failure surfaces as a toast instead of the input just
        // clearing with nothing happening.
        let result: { ok: boolean; error?: string };
        try {
          result = callVerb(
            'send_notice',
            { userId, scope: 'read-write', transport: 'ws' },
            {
              networkId: msg.networkId,
              target: msg.target,
              text: msg.text,
              ...markupOf(msg.markup),
            },
          ) as { ok: boolean; error?: string };
        } catch (err) {
          result = { ok: false, error: (err as NodeJS.ErrnoException).code || 'error' };
        }
        if (msg.clientId) {
          send(ws, {
            kind: 'send-result',
            clientId: msg.clientId,
            ok: !!result.ok,
            error: result.ok ? undefined : result.error,
          });
        }
        break;
      }
      case 'e2e': {
        // RPE2E `/e2e …` command (#382). The connection runs the subcommand and
        // publishes its own ephemeral status to the issuing buffer; we only need
        // to tell the user when the network isn't connected (no connection = no
        // place for that status to come from).
        const target = typeof msg.target === 'string' ? msg.target : '';
        const args = typeof msg.args === 'string' ? msg.args : '';
        // The system buffer carries networkId null; Number(null) → 0 would miss
        // every connection and fan a frame out with networkId 0 that the client
        // can't route (the client already gates /e2e on an active network, so
        // this is defensive). Require a real network id (#382, review #7).
        const networkId = msg.networkId == null ? NaN : Number(msg.networkId);
        if (!Number.isFinite(networkId) || networkId <= 0) break;
        const ok = ircManager.e2eCommand(userId, networkId, target, args);
        if (!ok) {
          const evt = {
            type: 'e2e',
            level: 'warn',
            networkId,
            target,
            text: '/e2e: this network isn’t connected',
            time: new Date().toISOString(),
            self: false,
          } as unknown as MessageEvent;
          fanOut(userId, { ...decorateMessage(userId, evt), kind: 'irc' });
        }
        break;
      }
      case 'fish': {
        // FiSH keys (#1607): /setkey, /delkey, /showkey, /keyx. `target` is the
        // name the key is for; the answer is a status line in `issuingTarget`,
        // the buffer it was typed in.
        const networkId = msg.networkId == null ? NaN : Number(msg.networkId);
        const name = typeof msg.target === 'string' ? msg.target.trim() : '';
        const issuing = typeof msg.issuingTarget === 'string' ? msg.issuingTarget : name;
        if (!Number.isFinite(networkId) || networkId <= 0) break;
        runFishCommand(ws, userId, networkId, String(msg.action), name, msg.key, issuing);
        break;
      }
      case 'ctcp': {
        // Outbound CTCP request (/ctcp <nick> <type> [args], /ping <nick>, #263).
        // The cell frames + sends it, echoes locally, and routes the reply back
        // to `issuingTarget`. Like /e2e it needs a live connection, so on a
        // disconnected network we surface that to the issuing buffer.
        const networkId = msg.networkId == null ? NaN : Number(msg.networkId);
        const ctcpTarget = typeof msg.target === 'string' ? msg.target.trim() : '';
        const ctcpType = typeof msg.ctcpType === 'string' ? msg.ctcpType.trim() : '';
        const ctcpArgs = typeof msg.args === 'string' ? msg.args : '';
        const issuingTarget = typeof msg.issuingTarget === 'string' ? msg.issuingTarget : '';
        if (!Number.isFinite(networkId) || networkId <= 0 || !ctcpTarget || !ctcpType) break;
        // A `=nick` DCC chat is a buffer, not a nick, and CTCP rides IRC — so
        // ircManager refuses it. Say why here, where it can be said: its false
        // alone would read as "this network isn't connected".
        //
        // ⚠ No command name on the line. `/ping bob` and `/ctcp bob PING` send
        // the same frame, so this can't tell which was typed; the suggestion
        // follows the frame instead, and is right for either.
        //
        // ⚠ It carries the arguments over, and offers `/ping` only for a PING
        // that had none: `/ping` sends a fresh timestamp, so for
        // `/ctcp =bob PING 12345` it would be a different request.
        if (isDccChatTarget(ctcpTarget)) {
          const peer = dccChatPeer(ctcpTarget);
          const args = ctcpArgs.trim();
          const suggestion =
            ctcpType.toUpperCase() === 'PING' && !args
              ? `/ping ${peer}`
              : `/ctcp ${peer} ${ctcpType}${args ? ` ${args}` : ''}`;
          // Only a peer that is a nick gets a suggestion. `==bob` peels to `=bob`,
          // which this same check would refuse; a bare `=` peels to nothing.
          const instead =
            peer && !isDccChatTarget(peer) ? ` CTCP goes over IRC, so use ${suggestion}.` : '';
          const evt = {
            type: 'ctcp',
            level: 'warn',
            networkId,
            target: issuingTarget,
            text: `${ctcpTarget} is a DCC chat, not a nick.${instead}`,
            time: new Date().toISOString(),
            self: false,
          } as unknown as MessageEvent;
          fanOut(userId, { ...decorateMessage(userId, evt), kind: 'irc' });
          break;
        }
        const ok = ircManager.ctcpRequest(
          userId,
          networkId,
          issuingTarget,
          ctcpTarget,
          ctcpType,
          ctcpArgs,
        );
        if (!ok) {
          // Name the command the user actually typed (/ping rides this same path).
          const cmdName = ctcpType.toUpperCase() === 'PING' ? '/ping' : '/ctcp';
          const evt = {
            type: 'ctcp',
            level: 'warn',
            networkId,
            target: issuingTarget,
            text: `${cmdName}: this network isn’t connected`,
            time: new Date().toISOString(),
            self: false,
          } as unknown as MessageEvent;
          fanOut(userId, { ...decorateMessage(userId, evt), kind: 'irc' });
        }
        break;
      }
      case 'e2e-export': {
        // Keyring portability (#382 follow-up). DB-backed via e2eManager — no live
        // connection needed (unlike `case 'e2e'`). Reply to THIS socket only: the
        // requesting tab turns the JSON into a file download, so a broadcast would
        // make every open tab download. networkId ownership is enforced at the
        // boundary above; reject the system-buffer (null/0) case here.
        const networkId = msg.networkId == null ? NaN : Number(msg.networkId);
        if (!Number.isFinite(networkId) || networkId <= 0) {
          send(ws, {
            kind: 'e2eExport',
            ok: false,
            reason: 'run /e2e export from a network buffer',
          });
          break;
        }
        send(ws, { kind: 'e2eExport', networkId, ...e2eManager.exportKeyring(userId, networkId) });
        break;
      }
      case 'e2e-import': {
        // Replace this network's keyring from an uploaded export. Validated +
        // applied atomically by importKeyring; reply to the requesting socket.
        const networkId = msg.networkId == null ? NaN : Number(msg.networkId);
        const json = typeof msg.json === 'string' ? msg.json : '';
        if (!Number.isFinite(networkId) || networkId <= 0) {
          send(ws, {
            kind: 'e2eImport',
            ok: false,
            reason: 'run /e2e import from a network buffer',
          });
          break;
        }
        // Reject an oversized payload at the boundary, before the parse/replace
        // work (defence-in-depth; parseAndValidate guards the same limit too).
        if (json.length > MAX_IMPORT_BYTES) {
          send(ws, { kind: 'e2eImport', ok: false, reason: 'import file too large' });
          break;
        }
        send(ws, {
          kind: 'e2eImport',
          networkId,
          ...e2eManager.importKeyring(userId, networkId, json),
        });
        // An import can turn /e2e on for a channel that has a FiSH key. One
        // scheme a channel (#1607): the key that is here stands.
        for (const name of fishManager.targets(userId, networkId)) {
          if (!isChannelContext(name)) continue;
          if (!e2eManager.isChannelEnabled(userId, networkId, contextKey(name, ''))) continue;
          e2eManager.setChannelConfig(
            userId,
            networkId,
            name,
            false,
            getE2eChannelConfig(userId, networkId, name)?.mode ?? 'normal',
          );
        }
        break;
      }
      case 'join':
        // The channel reaches the case-folder and the key reaches encryptSecret;
        // neither takes a non-string, and this path has no verb to type it.
        if (typeof msg.channel !== 'string') {
          rejectField(ws, msg, 'channel');
          break;
        }
        ircManager.joinChannel(
          userId,
          msg.networkId as number,
          msg.channel,
          typeof msg.key === 'string' ? msg.key : undefined,
        );
        break;
      case 'open-buffer': {
        // A clicked channel name — handleOpenBuffer resolves reopen-vs-join.
        // A WRITE: it reopens a closed row, mints a DM row, or JOINs, and now
        // announces that to the user's other devices. Filling in a shell is
        // `{type:'history', mode:'latest'}`, which reads and changes nothing.
        // The id form addresses an EXISTING row only — a buffer being minted
        // has no id yet, so the name form stays the mint/JOIN path.
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        handleOpenBuffer(
          ws,
          userId,
          addr ? Number(addr.networkId) : Number(msg.networkId),
          addr ? addr.target : typeof msg.target === 'string' ? msg.target : '',
          asPageUnit(msg.countBy),
        );
        break;
      }
      case 'part':
        if (typeof msg.channel !== 'string') {
          rejectField(ws, msg, 'channel');
          break;
        }
        ircManager.partChannel(
          userId,
          msg.networkId as number,
          msg.channel,
          typeof msg.reason === 'string' ? msg.reason : undefined,
        );
        break;
      case 'close-buffer': {
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        // Server pseudo-buffer can't be closed (it's the per-network log).
        if (!networkId || !target || target.startsWith(':server:')) break;
        closeBuffer(userId, networkId, target, {
          reason: typeof msg.reason === 'string' ? msg.reason : undefined,
          bufferId: addr?.bufferId,
          originWs: ws,
        });
        break;
      }
      case 'names': {
        // The channel's list from the server's own state — no IRC traffic — for a
        // client that needs it without hydrating the buffer: Channel Settings on a
        // channel never opened, a nicklist left behind by some path the memo did
        // not cover (lurker#1292). Always answered (`force`), with the same
        // `names` frame; nothing for a channel the connection is not in, which
        // the client already renders as parted.
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const namesNetworkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const namesTarget = addr ? addr.target : msg.target;
        if (!Number.isInteger(namesNetworkId) || !ownsNetwork(userId, namesNetworkId)) {
          rejectField(ws, msg, 'networkId');
          break;
        }
        if (typeof namesTarget !== 'string' || !namesTarget) {
          rejectField(ws, msg, 'target');
          break;
        }
        sendNames(ws, userId, namesNetworkId, namesTarget, { force: true });
        break;
      }
      case 'ping':
        // The cheapest request with a guaranteed reply, to this socket alone.
        // A page back on screen asks it to learn whether its socket is still
        // there: a mobile OS kills a backgrounded page's connection without
        // always telling it (#1519). Not the WS-level heartbeat, which a
        // browser answers on its own and a page cannot see.
        send(ws, { kind: 'pong' });
        break;
      case 'snapshot':
        // ws.sinceId is kept current by fanOut and prior sendSnapshot calls,
        // so an in-band 'snapshot' resync (visibility return after a long
        // hide) naturally becomes a gap-fill from the highest id this socket
        // has already received.
        sendSnapshot(ws, userId);
        break;
      case 'raw':
        // raw() scrubs the line with a string replace; a number here threw.
        if (typeof msg.line !== 'string') {
          rejectField(ws, msg, 'line');
          break;
        }
        if (
          fishCommandFromRaw(
            ws,
            userId,
            msg.networkId as number,
            msg.line,
            typeof msg.issuingTarget === 'string' ? msg.issuingTarget : undefined,
          )
        ) {
          break;
        }
        {
          const conn = ircManager.getConnection(userId, msg.networkId as number);
          if (!conn) break;
          // `/quote PRIVMSG #secret :…` is the same silent cleartext leak the MCP
          // send_raw verb refuses (#1116): nothing encrypts here and nothing echoes.
          const leak = cleartextE2eLeak(userId, msg.networkId as number, msg.line);
          if (leak) {
            conn.publishEphemeral({
              type: 'e2e',
              level: 'warn',
              target: leak.channel,
              text: `a raw ${leak.command} isn't encrypted — not sent on this E2E channel`,
            });
            break;
          }
          // Where it was typed, so an error that names no channel or nick can
          // be said there (#816).
          conn.raw(msg.line, 'user', {
            issuingTarget: typeof msg.issuingTarget === 'string' ? msg.issuingTarget : undefined,
            // The client shows this WHOIS's reply itself (docs §7.5).
            profile: msg.profile === true,
          });
        }
        break;
      case 'save-login': {
        // `/save` (#1412): keep the NickServ login this connection just offered
        // as the network's own. A network that isn't connected has none.
        const networkId = Number(msg.networkId);
        const conn = ircManager.getConnection(userId, networkId);
        const where = typeof msg.issuingTarget === 'string' ? msg.issuingTarget : undefined;
        if (conn?.saveLoginOffer(where)) ircManager.networkChanged(userId, networkId);
        break;
      }
      case 'probe-presence': {
        // Client just activated a DM — refresh its presence cache so the
        // banner/sidebar dim reflect current state rather than whatever stale
        // value was last broadcast. The whois reply is silent (no server-
        // buffer dump); just the side effect of updating presence.
        if (!msg.networkId) break;
        const nick = typeof msg.nick === 'string' ? msg.nick : '';
        if (!nick) break;
        ircManager.probePresence(userId, msg.networkId as number, nick);
        break;
      }
      case 'list-channels': {
        // Kicks off a /LIST refresh on the given network. Results are written
        // to the chanlist DB cache by ircConnection; progress comes through
        // as `chanlist-start` / `chanlist-progress` / `chanlist-end` events,
        // and the actual rows are fetched via `chanlist-search` against the
        // cache. We always echo a `chanlist-state` so the caller learns the
        // current state even when the refresh was dropped as a duplicate.
        const networkId = Number(msg.networkId);
        if (!networkId || !ownsNetwork(userId, networkId)) {
          send(ws, { kind: 'error', text: 'network not accessible' });
          break;
        }
        const meta = chanlistDb.getMeta(networkId);
        if (chanlistInFlight.has(networkId) || meta.inProgress) {
          send(ws, { kind: 'chanlist-state', networkId, ...meta });
          break;
        }
        const conn = ircManager.getConnection(userId, networkId);
        if (!conn) {
          send(ws, { kind: 'error', text: 'network not connected' });
          break;
        }
        chanlistInFlight.add(networkId);
        try {
          startChanlistRefresh(networkId);
          conn.raw('LIST');
        } catch (_) {
          chanlistInFlight.delete(networkId);
        }
        send(ws, { kind: 'chanlist-state', networkId, ...chanlistDb.getMeta(networkId) });
        break;
      }
      case 'chanlist-search': {
        const networkId = Number(msg.networkId);
        if (!networkId || !ownsNetwork(userId, networkId)) {
          send(ws, { kind: 'error', text: 'network not accessible' });
          break;
        }
        const query = typeof msg.query === 'string' ? msg.query : '';
        const sortBy = msg.sortBy === 'name' ? 'name' : 'users';
        const sortDir = msg.sortDir === 'asc' ? 'asc' : 'desc';
        const offset = Math.max(Number(msg.offset) || 0, 0);
        const limit = Math.min(Math.max(Number(msg.limit) || 200, 1), 500);
        const { rows, total } = chanlistDb.searchChannels(networkId, {
          query,
          sortBy,
          sortDir,
          offset,
          limit,
        });
        const meta = chanlistDb.getMeta(networkId);
        send(ws, {
          kind: 'chanlist-result',
          networkId,
          query,
          sortBy,
          sortDir,
          offset,
          limit,
          rows,
          total,
          fetchedAt: meta.fetchedAt,
          inProgress: meta.inProgress,
          totalCount: meta.totalCount,
        });
        break;
      }
      case 'away':
      case 'back': {
        // `networkId` is the network the command was typed on; `all` is its
        // -all (true) or -one (false) flag. See resolveAwayScope.
        const scope = resolveAwayScope(
          userId,
          msg.networkId as number | null | undefined,
          typeof msg.all === 'boolean' ? msg.all : undefined,
        );
        // Empty/whitespace-only message → treat as /back (idiomatic IRC).
        if (msg.type === 'away' && msg.message != null && typeof msg.message !== 'string') {
          rejectField(ws, msg, 'message');
          break;
        }
        const message =
          msg.type === 'away' && typeof msg.message === 'string' ? msg.message.trim() : '';
        if (!message) ircManager.clearAway(userId, scope, { autoSet: false });
        else ircManager.setAway(userId, scope, message, { autoSet: false });
        break;
      }
      case 'typing':
        if (typeof msg.target !== 'string' || typeof msg.state !== 'string') {
          rejectField(ws, msg, typeof msg.target !== 'string' ? 'target' : 'state');
          break;
        }
        ircManager.typing(userId, msg.networkId as number, msg.target, msg.state);
        break;
      case 'mark-read': {
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const target = addr ? addr.target : (msg.target as string);
        const requested = Number(msg.messageId);
        if (!target || !Number.isFinite(requested) || requested <= 0) break;
        // The app-scoped system buffer (#355) has no network — its read pointer
        // keys on a NULL network_id. Everything else needs a real network id.
        const networkId = addr
          ? addr.networkId
          : target === SYSTEM_TARGET
            ? null
            : Number(msg.networkId);
        if (networkId !== null && !networkId) break;
        const lastReadId = ircManager.markRead(userId, networkId, target, requested);
        broadcastReadState(userId, networkId, target, lastReadId, addr?.bufferId);
        break;
      }
      case 'clear-buffer': {
        // /clear: anchor the marker at the current tail. Server-computed so
        // a message persisted between client send and server receive gets
        // hidden too — the user's intent is "everything visible right now."
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        if (!networkId || !target) break;
        const boundary = maxIdForBuffer(networkId, target);
        // Empty buffer: nothing to clear; don't write a no-op row.
        if (boundary <= 0) break;
        const next = setClearedState(userId, networkId, target, boundary, new Date().toISOString());
        fanOut(userId, {
          kind: 'buffer-cleared',
          networkId,
          target,
          bufferId: addr?.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null,
          clearedBeforeId: next.clearedBeforeId,
          clearedAt: next.clearedAt,
        });
        break;
      }
      case 'unclear-buffer': {
        // Drop the clear marker so previously-hidden messages reappear.
        // Fired by the "Show earlier messages" affordance on the divider
        // and by `/clear off`.
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        if (!networkId || !target) break;
        setClearedState(userId, networkId, target, 0, null);
        fanOut(userId, {
          kind: 'buffer-cleared',
          networkId,
          target,
          bufferId: addr?.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null,
          clearedBeforeId: 0,
          clearedAt: null,
        });
        break;
      }
      case 'mark-all-read': {
        // Clamp every buffer's read pointer to its tail across all of this
        // user's networks. Skip buffers already at-or-past the tail so we
        // don't broadcast a no-op read-state to every tab.
        //
        // maxIdByBuffer returns every target with history, including closed
        // buffers. "Mark all read" means *all*, so we still clamp the read
        // pointer for a closed buffer (otherwise reopening it later resurfaces
        // the stale unread the user just cleared) — but we must NOT broadcast a
        // read-state for one that's closed-and-not-joined: the client would
        // re-materialize it and pop it back into the sidebar (#319). So clamp
        // first, then skip only the broadcast.
        const closed = closedBufferKeySet(userId);
        for (const conn of ircManager.listConnections(userId)) {
          const networkId = conn.network.id;
          for (const row of maxIdByBuffer(networkId)) {
            const target = row.target;
            const maxId = Number(row.maxId);
            if (!target || !Number.isFinite(maxId) || maxId <= 0) continue;
            const before = getReadState(userId, networkId, target);
            if (before >= maxId) continue;
            const after = ircManager.markRead(userId, networkId, target, maxId);
            if (isHiddenClosedBuffer(closed, conn, networkId, target)) continue;
            broadcastReadState(userId, networkId, target, after);
          }
        }
        // The reply threads the user is in have pointers of their own (#1225):
        // "all" takes those to their newest reply too.
        if (markAllThreadsRead(userId)) scheduleThreadsChanged(userId);
        break;
      }
      case 'input-history-add': {
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        const text = typeof msg.text === 'string' ? msg.text : '';
        if (!networkId || !target || !text) break;
        // The line this one was sent as a reply to: recalled, it's a reply again.
        const reply = addInputHistory(
          userId,
          networkId,
          target,
          text,
          parseDraftReplyRef(msg.reply) ?? null,
        );
        // Other tabs/devices need this for cross-client up-arrow consistency.
        // The originating socket already added it optimistically, so skip it
        // to avoid a duplicate append.
        fanOut(
          userId,
          {
            kind: 'input-history-added',
            networkId,
            target,
            bufferId: addr?.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null,
            text,
            reply,
          },
          { exceptWs: ws },
        );
        break;
      }
      case 'draft-set': {
        const addr = verbBuffer(userId, msg);
        if (addr === null) {
          ackDraft(ws, msg);
          break;
        }
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        const body = typeof msg.body === 'string' ? msg.body : '';
        if (!networkId || !target || target.startsWith(':server:')) {
          ackDraft(ws, msg);
          break;
        }
        ackDraft(
          ws,
          msg,
          networkId,
          target,
          draftsService.set(
            userId,
            networkId,
            target,
            body,
            parseDraftReplyRef(msg.reply),
            ws,
            parseDraftGuard(msg),
          ),
        );
        break;
      }
      case 'draft-clear': {
        const addr = verbBuffer(userId, msg);
        if (addr === null) {
          ackDraft(ws, msg);
          break;
        }
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        if (!networkId || !target) {
          ackDraft(ws, msg);
          break;
        }
        ackDraft(
          ws,
          msg,
          networkId,
          target,
          draftsService.clear(userId, networkId, target, ws, parseDraftGuard(msg)),
        );
        break;
      }
      case 'pin-buffer': {
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        // Server pseudo-buffer is the network header row, not a pinnable item.
        if (!networkId || !target || target.startsWith(':server:')) break;
        pinBuffer(userId, networkId, target);
        fanOut(userId, pinsChangedFrame(userId, networkId));
        // Pin implies unfavorite — the mirror of favorite⇒unpin (one placement
        // per buffer). Without it, pinning a favorited buffer would recreate
        // the invisible-pin state the favorite side just closed off.
        dropFavorite(userId, networkId, target);
        // Nor does a pin show in a category: it leaves that too (#1531).
        dropCategory(userId, networkId, target);
        break;
      }
      case 'unpin-buffer': {
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        if (!networkId || !target) break;
        unpinBuffer(userId, networkId, target);
        fanOut(userId, pinsChangedFrame(userId, networkId));
        break;
      }
      case 'favorite-buffer': {
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        // Server/system pseudo-buffers aren't favoritable rows, and neither is a
        // `=nick` DCC chat: a favorite files a DM under FRIENDS with a presence
        // dot, and a DCC peer has no presence — the socket is the whole story.
        if (!networkId || !target || target.startsWith(':') || isDccChatTarget(target)) break;
        if (favoriteBuffer(userId, networkId, target)) {
          fanOut(userId, favoritesChangedFrame(userId));
          // Favorite implies unpin (the mirror of close⇒unpin): a favorited
          // buffer renders in its FRIENDS/FAVORITES section instead of its
          // network group, so a surviving pin row would be invisible — and a
          // hidden pin gets silently demoted by every subset reorder of the
          // pins the user CAN see (#405's accepted semantics turned into
          // data loss). One placement per buffer: unfavorite returns it to
          // the network group unpinned.
          if (unpinBufferCaseInsensitive(userId, networkId, target)) {
            fanOut(userId, pinsChangedFrame(userId, networkId));
          }
          // Friends get through caller ID (#1181).
          ircManager.getConnection(userId, networkId)?.acceptFriendIfOnline(target);
          // Favorites/Friends is its home now, not a category (#1531).
          dropCategory(userId, networkId, target);
        }
        break;
      }
      // Custom categories (#1531). Every one of these answers with the whole
      // authoritative state, written or not: a refused change (a stale id, a
      // name already taken) snaps the asking tab back, as reorder-favorites does.
      case 'create-category': {
        const id = createCategory(userId, msg.name);
        // With a buffer named, the new category takes it: one step, so the
        // asker need not wait on an id to file it.
        if (id != null && (msg.bufferId != null || msg.target != null)) {
          fileBuffer(userId, msg, id);
        }
        fanOut(userId, categoriesChangedFrame(userId));
        break;
      }
      case 'rename-category': {
        if (typeof msg.id === 'number') renameCategory(userId, msg.id, msg.name);
        fanOut(userId, categoriesChangedFrame(userId));
        break;
      }
      case 'delete-category': {
        // Its buffers go back to their networks; nothing is closed.
        if (typeof msg.id === 'number') deleteCategory(userId, msg.id);
        fanOut(userId, categoriesChangedFrame(userId));
        break;
      }
      case 'reorder-categories': {
        if (Array.isArray(msg.ids)) reorderCategories(userId, msg.ids as unknown[]);
        fanOut(userId, categoriesChangedFrame(userId));
        break;
      }
      case 'set-category-collapsed': {
        // A frame without the value says nothing; it must not unfold.
        if (typeof msg.id !== 'number' || typeof msg.collapsed !== 'boolean') break;
        setCategoryCollapsed(userId, msg.id, msg.collapsed);
        fanOut(userId, categoriesChangedFrame(userId));
        break;
      }
      case 'set-section-collapsed': {
        // FRIENDS or FAVORITES, folded as a category is.
        if (!isSidebarSection(msg.section) || typeof msg.collapsed !== 'boolean') break;
        setSectionCollapsed(userId, msg.section, msg.collapsed);
        fanOut(userId, categoriesChangedFrame(userId));
        break;
      }
      case 'set-buffer-category': {
        if (msg.categoryId === null || typeof msg.categoryId === 'number') {
          fileBuffer(userId, msg, msg.categoryId);
        }
        fanOut(userId, categoriesChangedFrame(userId));
        break;
      }
      case 'reorder-category-buffers': {
        if (typeof msg.categoryId === 'number' && Array.isArray(msg.bufferIds)) {
          reorderCategoryBuffers(userId, msg.categoryId, msg.bufferIds as unknown[]);
        }
        fanOut(userId, categoriesChangedFrame(userId));
        break;
      }
      case 'unfavorite-buffer': {
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        if (!networkId || !target) break;
        dropFavorite(userId, networkId, target);
        break;
      }
      case 'reorder-favorites': {
        // Id-form only: favorites span networks, so bare target strings can't
        // address them, and every client has the ids from favorites-changed.
        // No per-id ownership probe: reorderFavorites accepts only ids in the
        // USER'S favorite set (membership implies ownership — every insert
        // path is user-keyed), and a foreign/stale/duplicate id makes it
        // return null without writing. Both outcomes echo the authoritative
        // order — success carries the new order, mismatch snaps the
        // originating tab back (reorder-pins' stale-set policy).
        if (!Array.isArray(msg.bufferIds)) break;
        const raw = msg.bufferIds as unknown[];
        if (raw.every((bid): bid is number => typeof bid === 'number')) {
          reorderFavorites(userId, raw);
        }
        fanOut(userId, favoritesChangedFrame(userId));
        break;
      }
      case 'reorder-pins': {
        const networkId = Number(msg.networkId);
        if (!networkId || (!Array.isArray(msg.targets) && !Array.isArray(msg.bufferIds))) break;
        // `bufferIds` is the id-form alternative to `targets`. An id that
        // doesn't resolve to this user's buffer means the client's set is
        // stale — same as the name-form mismatch, so fall through to the
        // authoritative echo rather than dropping silently.
        let targets: string[] | null = null;
        if (Array.isArray(msg.bufferIds)) {
          targets = [];
          for (const bid of msg.bufferIds as unknown[]) {
            const b = typeof bid === 'number' ? requireBufferForUser(userId, bid) : undefined;
            if (!b || b.networkId !== networkId) {
              targets = null;
              break;
            }
            targets.push(b.target);
          }
        } else {
          targets = (msg.targets as unknown[]).filter(
            (t): t is string => typeof t === 'string' && !!t,
          );
        }
        const next = targets === null ? null : reorderPins(userId, networkId, targets);
        if (next === null) {
          // Set mismatch (concurrent pin/unpin from another tab landed before
          // this reorder). Echo the authoritative current order so the
          // originating client snaps back to truth instead of staying out of
          // sync.
          fanOut(userId, pinsChangedFrame(userId, networkId));
          break;
        }
        fanOut(userId, pinsChangedFrame(userId, networkId));
        break;
      }
      case 'set-nicklist-collapsed': {
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        // Only channels have a nicklist; server/DM buffers are never tracked.
        // (The guard runs on the RESOLVED target, so the id form is policed
        // identically to the name form.)
        if (!networkId || !isChannelTarget(target)) break;
        const collapsed = !!msg.collapsed;
        setNicklistCollapsed(userId, networkId, target, collapsed);
        fanOut(userId, {
          kind: 'nicklist-collapsed-changed',
          networkId,
          target,
          bufferId: addr?.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null,
          collapsed,
        });
        break;
      }
      case 'set-network-collapsed': {
        // Sidebar view state (#1432), synced so a folded network is folded on
        // every device. The UPDATE is its own ownership check.
        const networkId = Number(msg.networkId);
        if (!Number.isInteger(networkId)) break;
        // A frame without the value says nothing; it must not unfold.
        if (typeof msg.collapsed !== 'boolean') break;
        const collapsed = msg.collapsed;
        if (!setNetworkCollapsed(networkId, userId, collapsed)) break;
        fanOut(userId, { kind: 'network-collapsed-changed', networkId, collapsed });
        break;
      }
      case 'set-network-hide-muted': {
        // Sidebar view state (#1034), synced like the fold above.
        const networkId = Number(msg.networkId);
        if (!Number.isInteger(networkId)) break;
        if (typeof msg.hideMuted !== 'boolean') break;
        const hideMuted = msg.hideMuted;
        if (!setNetworkHideMuted(networkId, userId, hideMuted)) break;
        fanOut(userId, { kind: 'network-hide-muted-changed', networkId, hideMuted });
        break;
      }
      case 'set-channel-notify-always': {
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        // Always-notify is a channel-level concept. DMs are blanket-controlled
        // by notifications.dm.enabled; server pseudo-buffers can't carry it.
        // kindForTarget, not a '#' probe: '&'/'+'/'!' channels carry it too.
        if (!networkId || kindForTarget(target) !== 'channel') break;
        setChannelNotifyAlways(userId, networkId, target, !!msg.notifyAlways);
        fanOut(userId, {
          kind: 'channel-notify-changed',
          networkId,
          target,
          bufferId: addr?.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null,
          ...getChannelFlags(userId, networkId, target),
        });
        break;
      }
      case 'set-buffer-retention': {
        // Per-buffer override of data.retention.lines: a number sets it
        // (0 = explicitly unlimited here, still ceiling-clamped at
        // enforcement), null/absent clears it back to "inherit". Channels
        // and DMs both hold prunable history; server pseudo-buffers store
        // their lines elsewhere (system_messages) and can't carry it.
        const addr = verbBuffer(userId, msg);
        if (addr === null) break;
        const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
        const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
        if (!networkId || !target) break;
        const buf = resolveBuffer(userId, networkId, target);
        if (!buf || (buf.kind !== 'channel' && buf.kind !== 'dm')) break;
        let maxLines: number | null = null;
        if (msg.maxLines !== null && msg.maxLines !== undefined) {
          // The registry knob's own validator — min/max/minNonzero in ONE
          // place, so this verb can never drift from what PATCH /api/settings
          // accepts. An invalid value is refused silently, like every other
          // malformed verb.
          const v = validate('data.retention.lines', msg.maxLines);
          if (!v.ok || typeof v.value !== 'number') break;
          maxLines = v.value;
        }
        setBufferRetentionById(userId, buf.id, maxLines);
        // A lowered cap should act on the next tick, not the next insert.
        markBufferDirty(buf.id);
        fanOut(userId, {
          kind: 'buffer-retention-changed',
          networkId,
          target,
          bufferId: buf.id,
          maxLines,
        });
        break;
      }
      // The channel modal (#727). Each result rides the send-result ACK with the
      // verb's whole answer as `data`: the list's entries, or how many MODE
      // lines went out. get-mode-list waits for the server, so it answers late.
      // set-topic is the modal's topic Save: unlike a `raw` TOPIC it says when
      // the network is down, rather than dropping the line.
      case 'get-mode-list':
      case 'set-channel-modes':
      case 'set-topic':
      case 'flush-send-queue': {
        const [verbName, input] = CHANNEL_MODAL_VERBS[msg.type](msg);
        const clientId = msg.clientId;
        void (async () => {
          let result: { ok: boolean; error?: string };
          try {
            result = (await callVerb(
              verbName,
              { userId, scope: 'read-write', transport: 'ws' },
              input,
            )) as { ok: boolean; error?: string };
          } catch (err) {
            result = { ok: false, error: (err as NodeJS.ErrnoException).code || 'error' };
          }
          if (!clientId) return;
          send(ws, {
            kind: 'send-result',
            clientId,
            ok: !!result.ok,
            error: result.ok ? undefined : result.error,
            data: result,
          });
        })();
        break;
      }
      case 'set-nick-note': {
        // Verb owns the 4 KB cap, the empty-string-deletes rule, and the
        // fanOut to other open tabs. WS handler is now a thin delegator —
        // identical behavior whether the change came from this tab or MCP.
        try {
          callVerb(
            'set_nick_note',
            { userId, scope: 'read-write', transport: 'ws' },
            {
              networkId: msg.networkId,
              nick: msg.nick,
              note: msg.note,
            },
          );
        } catch (_) {
          /* boundary already filtered bad networkId; ignore */
        }
        break;
      }
      case 'set-nick-metadata': {
        // Metadata set on somebody else (#1449). The verb vets the value and
        // fans the nick's record out; a refused one changes nothing.
        try {
          callVerb(
            'set_nick_metadata',
            { userId, scope: 'read-write', transport: 'ws' },
            {
              networkId: msg.networkId,
              nick: msg.nick,
              key: msg.key,
              ...(msg.reset === true ? { reset: true } : { value: msg.value }),
            },
          );
        } catch (_) {
          /* a bad key or value: nothing saved, nothing to echo */
        }
        break;
      }
      case 'set-relay-bot': {
        // Relay-bot mark (#277). Same thin-delegator shape as set-nick-note:
        // the verb owns validation, the mark/unmark + custom-pattern logic, and
        // the relay-bot-updated fanOut to every open tab.
        try {
          callVerb(
            'set_relay_bot',
            { userId, scope: 'read-write', transport: 'ws' },
            {
              networkId: msg.networkId,
              nick: msg.nick,
              marked: msg.marked,
              pattern: msg.pattern,
              ...(typeof msg.source === 'string' ? { source: msg.source } : {}),
            },
          );
        } catch (_) {
          /* boundary already filtered bad networkId; ignore */
        }
        break;
      }
      case 'react': {
        // React to (or, with `remove`, unreact from) one stored line. Nothing is
        // written or echoed here: the network's echo comes back as a `reaction`
        // frame, and a refusal (no msgid, network can't carry it, value out of
        // bounds) is silence — the client never renders a reaction optimistically.
        const messageId = Number(msg.messageId);
        if (!Number.isFinite(messageId) || messageId <= 0) break;
        if (typeof msg.value !== 'string') break;
        ircManager.react(userId, messageId, msg.value, msg.remove === true);
        break;
      }
      case 'redact': {
        // Delete one stored line (#1013): a REDACT to the network, which
        // answers with its own REDACT (applied, fanned out as
        // `message-redacted`) or a FAIL REDACT (an error in the buffer).
        // Nothing is written or echoed here, as with `react`.
        const messageId = Number(msg.messageId);
        if (!Number.isFinite(messageId) || messageId <= 0) break;
        const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 400) : undefined;
        // The user confirmed a delete, so a request that can't even go out is
        // said, in the line's buffer, the way a refusal from the network is.
        // Unlike a reaction, where silence is the rule: nobody confirms those.
        const dest = redactSendTarget(userId, messageId);
        if (!dest) {
          send(ws, { kind: 'error', text: "Couldn't delete the message: it has no message id" });
          break;
        }
        if (!ircManager.redact(userId, messageId, reason)) {
          send(ws, {
            kind: 'error',
            networkId: dest.networkId,
            target: dest.target,
            text: "Couldn't delete the message: not connected, or this network can't delete messages",
          });
        }
        break;
      }
      case 'sync-reactions': {
        // A resumed client re-reading the reactions on lines it already holds
        // (reactions.ts reactionsForMessages says why). Answered to this socket
        // only, with every id asked about — an id with none standing is how a
        // removal made while it was away reaches it.
        if (!Array.isArray(msg.messageIds)) break;
        const ids = (msg.messageIds as unknown[])
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0)
          .slice(0, MAX_REACTION_SYNC_IDS);
        if (ids.length === 0) break;
        const found = reactionsForMessages(userId, ids);
        // And the lines among them deleted meanwhile (#1013): a deletion's
        // frame was lost the same way a reaction's was. Additive on the frame.
        const deleted = redactionsForMessages(userId, ids);
        send(ws, {
          kind: 'reactions-sync',
          messageIds: ids,
          reactions: Object.fromEntries(found),
          redactions: Object.fromEntries(deleted),
        });
        break;
      }
      case 'thread': {
        // A reply thread whole, for the thread panel (#1225): its first line
        // and every reply, decorated like a history page. Answered to this
        // socket only; `token` is echoed so a client can drop a superseded
        // answer. A request that can't be resolved is answered empty, so the
        // panel never waits on nothing.
        const addr = verbBuffer(userId, msg);
        const rootMsgid = typeof msg.rootMsgid === 'string' ? msg.rootMsgid : '';
        if (!addr || addr.networkId == null || !rootMsgid) {
          send(ws, {
            kind: 'thread',
            bufferId: typeof msg.bufferId === 'number' ? msg.bufferId : null,
            rootMsgid: rootMsgid || null,
            token: msg.token ?? null,
            root: null,
            replies: [],
            truncated: false,
          });
          break;
        }
        const notifyAlways = bufferNotifyAlways(userId, addr.networkId, addr.target);
        const thread = listThread(addr.bufferId, rootMsgid);
        send(ws, {
          kind: 'thread',
          networkId: addr.networkId,
          target: addr.target,
          bufferId: addr.bufferId,
          rootMsgid,
          token: msg.token ?? null,
          root: thread.root ? decorateMessage(userId, thread.root, notifyAlways) : null,
          replies: thread.replies.map((e) => decorateMessage(userId, e, notifyAlways)),
          truncated: thread.truncated,
        });
        break;
      }
      case 'threads': {
        // The buffer's threads by last activity, for the panel's list (#1225).
        const addr = verbBuffer(userId, msg);
        if (!addr || addr.networkId == null) break;
        send(ws, {
          kind: 'threads',
          networkId: addr.networkId,
          target: addr.target,
          bufferId: addr.bufferId,
          token: msg.token ?? null,
          threads: listBufferThreads(addr.bufferId),
        });
        break;
      }
      case 'thread-read': {
        // The panel showed replies up to `messageId`. Only a followed thread
        // has a pointer; the new list reaches every tab.
        const addr = verbBuffer(userId, msg);
        const messageId = Number(msg.messageId);
        if (!addr || typeof msg.rootMsgid !== 'string' || !Number.isInteger(messageId)) break;
        if (markThreadRead(userId, addr.bufferId, msg.rootMsgid, messageId)) {
          scheduleThreadsChanged(userId);
        }
        break;
      }
      case 'set-bookmark': {
        const messageId = Number(msg.messageId);
        if (!Number.isFinite(messageId) || messageId <= 0) break;
        // addBookmark enforces ownership at the SQL layer; an attempt to
        // bookmark a message from someone else's network is a silent no-op.
        const saved = addBookmark(userId, messageId);
        if (saved) {
          fanOut(userId, { kind: 'bookmark-updated', messageId, saved: true });
        }
        break;
      }
      case 'unset-bookmark': {
        const messageId = Number(msg.messageId);
        if (!Number.isFinite(messageId) || messageId <= 0) break;
        removeBookmark(userId, messageId);
        fanOut(userId, { kind: 'bookmark-updated', messageId, saved: false });
        break;
      }
      case 'add-ignore': {
        // null networkId = a global rule (every network); a positive number
        // scopes it to one. `null` is a valid scope, so distinguish it from a
        // malformed/missing id rather than the old truthiness check.
        const networkId = msg.networkId == null ? null : Number(msg.networkId);
        if (networkId !== null && !(networkId > 0)) break;
        // New clients send a full `rule` object; the quick-ignore modal and
        // older clients send a bare `mask` string (an ALL-level rule).
        const input =
          msg.rule !== undefined
            ? parseIgnoreInput(msg.rule)
            : typeof msg.mask === 'string'
              ? maskToRuleInput(msg.mask)
              : null;
        if (!input) break;
        // The client parser pre-validates; a server-side rejection (bad regex /
        // levels) just doesn't add and skips the fan-out. add() invalidates the
        // compiled cache so the insert path sees the new rule immediately.
        const result = ircManager.addIgnore(userId, networkId, input);
        if (!result.ok) break;
        fanOutIgnoreList(userId, networkId);
        // A new whole-buffer mute moves its DMs' highlight counts (#1192).
        if (isWholeBufferMuteRule(input)) refreshDmReadState(userId, networkId);
        break;
      }
      case 'remove-ignore': {
        const networkId = msg.networkId == null ? null : Number(msg.networkId);
        if (networkId !== null && !(networkId > 0)) break;
        const id = typeof msg.id === 'number' ? msg.id : undefined;
        const mask = typeof msg.mask === 'string' && msg.mask.trim() ? msg.mask.trim() : undefined;
        if (id === undefined && mask === undefined) break;
        // Read the rule's shape before it goes: only a whole-buffer mute moves a
        // DM's highlight count (#1192). A by-mask delete names a sender, which is
        // never that shape, so it skips the re-serve without a lookup.
        const removingMute =
          id !== undefined &&
          (networkId == null
            ? ignoreRulesService.listGlobal(userId)
            : ignoreRulesService.list(userId, networkId)
          ).some((r) => r.id === id && isWholeBufferMuteRule(r));
        ircManager.removeIgnore(userId, networkId, { id, mask });
        // A by-mask delete on a network scope clears matching globals AND that
        // network's rules (removeByMask spans both), so refresh both buckets.
        // by-id, or a global-scoped delete, touches just one.
        if (mask !== undefined && networkId !== null) {
          fanOutIgnoreList(userId, null);
          fanOutIgnoreList(userId, networkId);
        } else {
          fanOutIgnoreList(userId, networkId);
        }
        if (removingMute) refreshDmReadState(userId, networkId);
        break;
      }
      case 'history': {
        const histAddr = verbBuffer(userId, msg);
        if (histAddr === null) break;
        const histNetworkId = histAddr ? (histAddr.networkId as number) : (msg.networkId as number);
        let histTarget = histAddr ? histAddr.target : (msg.target as string);

        // System buffer: app-scoped, no IRC connection — dispatch to the
        // system_messages keyset access. Reply shapes match the network path
        // below exactly, so the client's history handlers are identical (#355).
        if (
          (histAddr ? histAddr.networkId : msg.networkId) == null &&
          histTarget === SYSTEM_TARGET
        ) {
          send(ws, buildSystemHistoryReply(userId, msg));
          break;
        }

        // History is DB-backed and connection-independent (every mode below reads
        // by (networkId, target) only). Ownership was already enforced at the
        // handleClientMessage boundary, so we no longer require a LIVE connection
        // here — a disconnected/offline network can still serve its history. This
        // is what lets offline buffers ship as shells and hydrate on open
        // (reattachToLive), and it fixes offline scroll-back, which previously
        // errored "network not connected".
        if (!ownsNetwork(userId, histNetworkId)) {
          send(ws, { kind: 'error', text: 'unknown network' });
          break;
        }
        // Resolve the caller's casing to the row's, the way `open-buffer` always
        // has. IRC target names are case-insensitive, but `messages.target` is
        // BINARY-collated TEXT and rows keep whatever casing the network handed
        // us (`#idleRPG` stays `#idleRPG` — foldBufferCase.ts:26), so an exact
        // match against a divergently-cased request finds NOTHING. That reads as
        // an empty buffer with `hasMoreOlder:false`: hydrated, permanently blank,
        // and unpageable.
        //
        // Newly load-bearing because hydration moved onto this verb: a client can
        // legitimately hold a key it built before the row existed (iOS synthesizes
        // one from the typed name when joining, and the row arrives later with the
        // server's casing), and its store folds case so the two never look
        // different to it. The registry lookup folds; no row (a `:server:`
        // pseudo-buffer, or a target with history but no row) falls through to
        // what was asked. See feedback_irc_target_case_insensitive.
        const histRow = getBuffer(userId, histNetworkId, histTarget);
        histTarget = histRow?.target ?? histTarget;
        // The channel's members, once per socket, ahead of whichever page this
        // is (lurker#1292).
        sendNames(ws, userId, histNetworkId, histTarget);
        const limit = Math.min(Math.max(Number(msg.limit) || 100, 1), 500);
        const mode = typeof msg.mode === 'string' ? msg.mode : 'before';
        // What `limit` counts (#10). 'renderable' sizes the page in the unit the
        // reader perceives — consolidatable presence churn rides along for free
        // instead of eating the budget — so one fetch fills a screen even on a
        // channel that just came back from a netsplit. Default is today's
        // behavior; an unknown value degrades to it rather than erroring, since
        // this is an additive field an older client simply never sends.
        //
        // Only the CLIENT knows whether it actually folds those runs (web gates
        // on chat.consolidate_joins), which is why this is a request field and
        // not a server-side default: for a client rendering every event as its
        // own line, 'event' is already the right unit. 'chat' is the same
        // argument one rung further for a client on the `none` event tier (#666),
        // which draws no event rows at all.
        const countBy = asPageUnit(msg.countBy);
        const token = msg.token ?? null;
        const speakers = listSpeakers(histNetworkId, histTarget);
        const baseReply = {
          kind: 'history',
          networkId: histNetworkId,
          target: histTarget,
          bufferId: histAddr?.bufferId ?? histRow?.id ?? null,
          mode,
          token,
          speakers,
        };
        // Every mode below pages ONE buffer, so the notify-always answer is
        // constant across whichever slice we ship (#679).
        const histNotifyAlways = bufferNotifyAlways(userId, histNetworkId, histTarget);

        if (mode === 'around') {
          // Detached jump path. The DB lookup enforces (networkId, target);
          // we reject :server: pseudo-buffers up front since they don't carry
          // jumpable per-message anchors.
          if (histTarget.startsWith(':server:')) {
            send(ws, { kind: 'error', text: 'cannot jump in server buffer' });
            break;
          }
          const anchorId = Number(msg.anchorId);
          if (!Number.isInteger(anchorId) || anchorId <= 0) {
            send(ws, { kind: 'error', text: 'invalid anchorId' });
            break;
          }
          // halfLimit caps each side at the request's limit (default 100,
          // clamped 1..500). Total slice length tops out at 2*limit + 1.
          const halfLimit = limit;
          const slice = listMessagesAround(histNetworkId, histTarget, anchorId, halfLimit, countBy);
          const events = slice.events.map((e) => decorateMessage(userId, e, histNotifyAlways));
          send(ws, {
            ...baseReply,
            anchorId,
            events,
            hasMoreOlder: slice.hasMoreOlder,
            hasMoreNewer: slice.hasMoreNewer,
            anchorMissing: 'anchorMissing' in slice ? !!slice.anchorMissing : false,
            // Back-compat with any existing 'before'-mode reader.
            hasMore: slice.hasMoreOlder,
            before: null,
          });
          break;
        }

        if (mode === 'after') {
          const afterId = Number(msg.afterId);
          if (!Number.isInteger(afterId) || afterId < 0) {
            send(ws, { kind: 'error', text: 'invalid afterId' });
            break;
          }
          const rows = listMessagesCounted(histNetworkId, histTarget, countBy, { afterId, limit });
          const events = rows.map((e) => decorateMessage(userId, e, histNotifyAlways));
          const newestId = events.length ? events[events.length - 1].id : afterId;
          send(ws, {
            ...baseReply,
            afterId,
            events,
            hasMoreNewer: hasNewerRow(histNetworkId, histTarget, newestId),
            hasMoreOlder: true, // caller already had older context; unchanged.
            hasMore: true,
            before: null,
          });
          break;
        }

        if (mode === 'latest') {
          // Return-to-present reattach — also the path that HYDRATES a shell on
          // first open. Equivalent to the implicit initial backlog (`limit` rows,
          // newest, no `before`); ships hasMoreOlder so the client can resume
          // upward paging cleanly, plus inputHistory so up-arrow recall is
          // restored for a shell (fresh-connect shells omit it, so this is the
          // only place a reloaded client gets its per-buffer recall back).
          const rows = listMessagesCounted(histNetworkId, histTarget, countBy, { limit });
          const events = rows.map((e) => decorateMessage(userId, e, histNotifyAlways));
          const oldestId = events.length ? events[0].id : 0;
          send(ws, {
            ...baseReply,
            events,
            hasMoreOlder: oldestId > 0 && hasOlderRow(histNetworkId, histTarget, oldestId),
            hasMoreNewer: false,
            hasMore: oldestId > 0 && hasOlderRow(histNetworkId, histTarget, oldestId),
            before: null,
            ...inputHistoryFields(userId, histNetworkId, histTarget, INPUT_HISTORY_SLICE),
          });
          break;
        }

        // 'before' (default, legacy). Delegates to the recent_messages verb —
        // shared with MCP — and wraps the value in the WS history reply shape
        // (mode/token/speakers + historical hasMore alias).
        const before = msg.before ? Number(msg.before) : undefined;
        let result: { messages: WsPayload[]; hasOlder: boolean };
        try {
          result = callVerb(
            'recent_messages',
            { userId, scope: 'read-write', transport: 'ws' },
            {
              networkId: histNetworkId,
              target: histTarget,
              before,
              limit,
              countBy,
            },
          ) as { messages: WsPayload[]; hasOlder: boolean };
        } catch (err) {
          // Named in the log: the client gets a generic refusal and cannot say why.
          console.warn(`[wsHub] history fetch failed for ${histNetworkId}/${histTarget}:`, err);
          send(ws, { kind: 'error', text: 'history fetch failed' });
          break;
        }
        send(ws, {
          ...baseReply,
          before: msg.before || null,
          events: result.messages,
          hasMoreOlder: result.hasOlder,
          hasMoreNewer: false,
          hasMore: result.hasOlder,
        });
        break;
      }
      case 'search':
        // Removed in protocol version 2 (#799); search is GET /api/search. What
        // stays is the answer: with the request's `token`, so a client that
        // still sends this and waits on a token-matched reply stops waiting.
        send(ws, {
          kind: 'error',
          text: 'search moved to GET /api/search',
          code: 'search_removed',
          token: msg.token ?? null,
        });
        break;
      default:
        send(ws, { kind: 'error', text: `unknown message type: ${frameType(msg)}` });
    }
  }

  return wss;
}
