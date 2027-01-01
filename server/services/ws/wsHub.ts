// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Server as HttpServer, IncomingMessage } from 'http';
import type { Socket } from 'net';
import type { WebSocket } from 'ws';
import type { User } from '../../db/users.js';
import type { LogLine } from '../systemLog.js';
import type { MessageEvent } from '../../db/messages.js';
import type { PageUnit } from '../../../shared/eventFilter.js';
import { dccChatPeer, isChannelTarget, isDccChatTarget } from '../../../shared/channels.js';
import { markupLevelOf, type MarkupLevel } from '../../../shared/formatMarkup.js';
import { WS_CLOSE_SESSION_REVOKED } from '../../../shared/wsCloseCodes.js';
import { WebSocketServer } from 'ws';
import cookie from 'cookie';
import cookieParser from 'cookie-parser';
import ircManager from '../irc/ircManager.js';
import type { IrcConnection } from '../irc/ircConnection.js';
import fishManager from '../fish/manager.js';
import { fishCommand, fishCommandArgs } from '../fish/commands.js';
import settingsService, { forgetCachedSettings } from '../settingsService.js';
import { getScopedSettings } from '../../db/scopedSettings.js';
import themesService from '../themesService.js';
import avatarSetsService from '../avatarSetsService.js';
import highlightRulesService from '../rules/highlightRulesService.js';
import aliasesService from '../aliasesService.js';
import draftsService from '../draftsService.js';
import * as systemLog from '../systemLog.js';
import * as pushService from '../push/pushService.js';
import { channelMutesUnread, evaluateIgnores, type IgnoreVerdict } from '../rules/ignoreMatch.js';
import ignoreRulesService from '../rules/ignoreRulesService.js';
import { findSession } from '../../db/sessions.js';
import { findUserById, restrictionsOf, touchUserLastSeen } from '../../db/users.js';
import { advertisedUploadLimits } from '../uploads/uploadLimits.js';
import {
  listMessages,
  listMessagesCounted,
  hasOlderRow,
  hasMoreThan,
  hasMessageForTarget,
  listSpeakers,
  countUnread,
  COUNTABLE_TYPES,
  countHighlightsNewer,
  maxMessageId,
  typeCountsForUnread,
} from '../../db/messages.js';
import {
  listReadStateForUser,
  getReadState,
  listClearedStateForUser,
  getClearedState,
} from '../../db/bufferReads.js';
import {
  countNotableNewer,
  listSystemMessages,
  listSystemMessagesAround,
  hasOlderSystem,
  hasNewerSystem,
} from '../../db/systemMessages.js';
import { inputHistoryFields } from '../../db/inputHistory.js';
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
} from '../../db/buffers.js';
import {
  getBufferById,
  joinedChannelBufferId,
  resolveBuffer,
  requireBufferForUser,
} from '../../db/bufferResolve.js';
import { mergeBuffers, type MergeRefusal } from '../../db/renameBuffer.js';
import { effectiveRetentionLines } from '../retentionLimits.js';
import { onUnreadFilled } from '../unreadFiller.js';
import { onMergeDrained } from '../../db/bufferMergeDrain.js';
import { getDraftForBuffer } from '../../db/drafts.js';
import type { BufferStateRow } from '../../db/buffers.js';
import { unpinBufferCaseInsensitive, listPinnedWithIds } from '../../db/pinnedBuffers.js';
import { clearBufferNumber, listBufferNumbers } from '../../db/bufferNumbers.js';
import { listTopReactions, countReactionUse } from '../../db/reactionUse.js';
import {
  unfavoriteBuffer,
  listFavoritesForUser,
  isFavoriteDmPeer,
} from '../../db/favoriteBuffers.js';
import {
  listCategoriesForUser,
  listSectionFolds,
  setBufferCategory,
  uncategorizeBuffer,
} from '../../db/categories.js';
import { getChannelNotifyAlways } from '../../db/channelNotify.js';
import {
  getNetworkAwayState,
  isAwayRow,
  listNetworkAwayStates,
} from '../../db/networkAwayState.js';
import { recordPushLog, type PushLogEntry, type PushSuppressedReason } from '../../db/pushLog.js';
import type { PushPayloadKind } from '../push/notificationContent.js';
import {
  evaluatePresence,
  clearAutoAway,
  rescheduleAutoAway,
  setPresenceSource,
} from '../presence.js';
import { isValidTimeZone, wallClockParts } from '../../utils/timeZone.js';
import { ownsNetwork, listNetworksForUser } from '../../db/networks.js';
import * as chanlistDb from '../../db/chanlist.js';
import { getUserSettings } from '../../db/settings.js';
import { defaultsAsObject } from '../settingsRegistry.js';
import { SESSION_COOKIE, loadBearerCredential } from '../../middleware/auth.js';
import { PROTOCOL_VERSION, MIN_PROTOCOL_VERSION } from '../../protocol.js';
import { instanceJitsiUrl } from '../../db/instanceSettings.js';
import { isAllowedBrowserOrigin } from '../../utils/corsOrigins.js';
import {
  createUpgradeRefusalLog,
  originRefusal,
  versionRefusal,
  SESSION_REFUSAL,
} from '../../utils/upgradeRefusalLog.js';
import { timeSyncWork } from '../syncWork.js';
import {
  onSend,
  onNotice,
  onE2e,
  onFish,
  onCtcp,
  onE2eExport,
  onRaw,
  onTyping,
  onReact,
  onRedact,
  onSyncReactions,
  onThread,
  onThreads,
  onSearch,
} from './messageHandlers.js';
import {
  onJoin,
  onOpenBuffer,
  onPart,
  onCloseBuffer,
  onMarkRead,
  onClearBuffer,
  onUnclearBuffer,
  onMarkAllRead,
  onPinBuffer,
  onUnpinBuffer,
  onReorderPins,
  onSetNicklistCollapsed,
  onSetChannelNotifyAlways,
  onSetBufferRetention,
  onSetBookmark,
  onUnsetBookmark,
} from './bufferHandlers.js';
import {
  onFavoriteBuffer,
  onCreateCategory,
  onRenameCategory,
  onDeleteCategory,
  onReorderCategories,
  onSetCategoryCollapsed,
  onSetSectionCollapsed,
  onSetBufferCategory,
  onReorderCategoryBuffers,
  onUnfavoriteBuffer,
  onReorderFavorites,
  onSetBufferNumber,
} from './favoriteHandlers.js';
import { onInputHistoryAdd, onDraftSet, onDraftClear, onHistory } from './historyHandlers.js';
import {
  onPresence,
  onNames,
  onPing,
  onSaveLogin,
  onProbePresence,
  onChanlistSearch,
  onAway,
  onSetNetworkCollapsed,
  onSetNetworkHideMuted,
  onGetModeList,
  onSetNickNote,
  onSetNickMetadata,
  onSetRelayBot,
  onAddIgnore,
  onRemoveIgnore,
} from './networkHandlers.js';

export interface LurkerWebSocket extends WebSocket {
  userId?: number;
  sinceId?: number;
  // `networkId:folded target` keys already sent a `names` on hydration (#1292).
  namesSent?: Set<string>;
  presence?: { visible: boolean };
  // Shown in the "current clients" lists (#1272).
  userAgent?: string | null;
  connectedAt?: string;
  // Heartbeat liveness: true on connect and each pong, false before each ping.
  // Reaps sockets that died without a TCP close, whose stale visible presence
  // would otherwise suppress auto-away.
  isAlive?: boolean;
  // Set by closeSocketsForUser. close() only sends a close frame; `ws` keeps
  // dispatching inbound frames until the peer echoes it or 30s pass, so the
  // message handler drops everything once this is set. A revoked socket is
  // assumed attacker-held and would otherwise keep acting as the account.
  revoked?: boolean;
  // No-progress streak on the outbound queue; undefined when not over
  // MAX_BUFFERED_BYTES. `since` is when it began, `at` the last check, `floor`
  // the lowest bufferedAmount seen during it.
  backpressure?: { since: number; at: number; floor: number };
  // is_paused at connect, then flipped by the user-suspended / user-resumed
  // handlers. Not isPaused: that collides with WebSocket.isPaused.
  accountPaused?: boolean;
  // From `?v=` on the upgrade (#569); PROTOCOL_VERSION when absent.
  protocolVersion?: number;
  // Inbound flood-control token bucket (#574), initialized on the first message.
  floodTokens?: number;
  floodRefilledAt?: number;
  // OAuth access token the socket authenticated with (#891); undefined for a
  // session. Used only to close an app's sockets when it is revoked.
  oauthTokenId?: number;
}

// The ws default is 100 MB (#574). Uploads and imports go over REST.
const MAX_WS_MESSAGE_BYTES = 256 * 1024;

// Per-socket inbound token bucket (#574), checked before JSON.parse.
const WS_MSG_BUCKET_CAPACITY = 120;
const WS_MSG_BUCKET_REFILL_PER_SEC = 40;

// False when the bucket is dry; the caller closes the socket.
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

// The first value of a comma list is the client-facing host.
function firstForwardedHost(raw: string | string[] | undefined): string | undefined {
  if (!raw) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const first = value?.split(',')[0]?.trim();
  return first || undefined;
}

// Compared through the URL parser so host case and a spelled-out default port
// (a proxy appending `:443` to Host) do not break the match.
function isSameOriginHost(originUrl: URL, effectiveHost: string): boolean {
  try {
    return new URL(`${originUrl.protocol}//${effectiveHost}`).origin === originUrl.origin;
  } catch {
    return false;
  }
}

// Rejects only a browser upgrade whose Origin is neither same-origin nor in
// CORS_ORIGIN (#574); native clients send no Origin.
// Same-origin may match X-Forwarded-Host or Host, since proxies often rewrite
// Host to the upstream address. A browser can forge neither on a WS handshake.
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

// `?v=<n>` on the /ws upgrade (#569). Null when absent or unparseable; the caller
// treats null as current.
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

export type WsPayload = Record<string, unknown>;

// Never coerces the raw value: `{"type":{"toString":null}}` would throw inside
// the catch block that logs it.
export function frameType(msg: WsPayload): string {
  return typeof msg.type === 'string' ? msg.type : `<${typeof msg.type}>`;
}

// A send frame's `markup` (#1610). An unknown level is dropped.
export function markupOf(value: unknown): { markup?: MarkupLevel } {
  const level = markupLevelOf(value);
  return level ? { markup: level } : {};
}

// How a client folds a `backlog` frame's `events` into the buffer (#668,
// CLIENT_PROTOCOL.md §8).
// 'replace': a standalone slice, not contiguous with the client's tail. Older
//   rows may be kept only when the slice overlaps them.
// 'append': a contiguous gap-fill.
// 'shell': the buffer exists but `events` is empty; a hydrated buffer keeps its
//   contents.
// `reset` is still sent on resume/system frames for clients that predate `mode`.
export type BacklogMode = 'replace' | 'append' | 'shell';

// The channel modal's WS messages (#727): each one's verb and input.
export const CHANNEL_MODAL_VERBS: Record<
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
  // `/flushq` (#1322): `data` is how many messages were dropped.
  'flush-send-queue': (m) => ['flush_send_queue', { networkId: m.networkId }],
};

// Types that mutate IRC state or send IRC traffic, rejected for a paused
// (read-only) account. open-buffer can resolve to a JOIN; close-buffer's
// disconnected fallback flips channels.joined=0.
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

interface FanOutOpts {
  exceptWs?: LurkerWebSocket;
}

interface DecoratedEvent extends MessageEvent {
  dm: boolean;
  notifyAlways: boolean;
  /** The kick was of this user (#968). Absent rather than false: a false on
   *  every snapshot row is wire weight. */
  selfKicked?: true;
  notify: boolean;
  kind: string;
}

function effectiveSetting(userId: number, key: string): unknown {
  const overrides = getUserSettings(userId) as Record<string, unknown>;
  if (key in overrides) return overrides[key];
  return (defaultsAsObject() as Record<string, unknown>)[key];
}

// HH:MM (24h) to minutes past midnight; null when malformed.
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

// [start, end). start > end wraps midnight.
function isInQuietWindow(currentMin: number, startMin: number, endMin: number): boolean {
  if (startMin === endMin) return false;
  if (startMin < endMin) return currentMin >= startMin && currentMin < endMin;
  return currentMin >= startMin || currentMin < endMin;
}

// Types that reopen a closed DM buffer and count as a DM for notifications.
// NOTICE is excluded (#439): it must not reopen a closed buffer, and a service
// notice must not fire a DM notification.
export const DM_ELIGIBLE_TYPES = new Set(['message', 'action']);

// A persisted message or action reopens a closed buffer. So does a self-join,
// as in the snapshot walk (eachUserBufferTarget); channel-joined is not a stored
// line and has no message id, so it is tested before the id check. Ephemeral traffic (typing, away, names)
// does not.
export function reopensClosedBuffer(type: string, id: unknown): boolean {
  if (type === 'channel-joined') return true;
  return id != null && DM_ELIGIBLE_TYPES.has(type);
}

// A DM buffer is keyed by the other nick: anything that is neither a channel nor
// a `:server:` pseudo-buffer.
function isDmTarget(target: string): boolean {
  return !!target && !isChannelTarget(target) && !target.startsWith(':server:');
}

function isDirect(event: MessageEvent): boolean {
  if (!DM_ELIGIBLE_TYPES.has(event.type)) return false;
  return isDmTarget(event.target || '');
}

// Evaluated even for a nick-less event, so a scope mute (mask null) still vetoes
// it.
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

// decorateMessage adds the `dm` and `notifyAlways` signals and `notify`, their
// union with the ignore/mute veto folded in: the delivery gate for push and
// every live client.
/** Shared by decorateMessage's guard and bufferNotifyAlways so the two cannot disagree. */
function notifyAlwaysApplies(target: string): boolean {
  // All four channel prefixes, not just `#` (#724).
  return isChannelTarget(target);
}

/**
 * The notify-always answer for a single-buffer slice. `undefined` for DMs and `:server:` buffers,
 * where `decorateMessage` never queries, so the hoist must not add a query.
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

// `channelNotifyAlways` is the hoisted answer for a slice of one buffer, saving a DB point query
// per row (#679). Omit it for a single live event or a slice spanning buffers.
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
  // Only conversation notifies: every published event reaches here, `names`, `typing` and
  // lifecycle rows included (#965). COUNTABLE_TYPES is the set a channel's unread count uses.
  const isConversation = COUNTABLE_TYPES.has(event.type);
  const notifyAlways =
    isConversation &&
    isChannel &&
    !event.self &&
    // `??`, not `||`: a hoisted `false` is a real answer.
    (channelNotifyAlways ?? getChannelNotifyAlways(userId, event.networkId, target));
  // A kick of the user notifies whether or not notify-always is on (#968). ircConnection sets
  // `selfKicked`, since only it knows the nick in use at the time.
  const selfKicked = event.type === 'kick' && !!event.selfKicked;
  const contentNotify = (isConversation && (matched || dm || notifyAlways)) || selfKicked;
  // `notify` is the one alert gate push, the web toast and native clients read, so the ignore/mute
  // veto folds in here (#359). Hide-level and NONOTIFY rules suppress; NOHIGHLIGHT is display-only.
  // A history-backfilled line (#1283) counts as unread but never notifies.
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
    // `|| undefined` clears a raw `selfKicked` carried by `...event` and drops out of the JSON.
    selfKicked: selfKicked || undefined,
    notify,
    kind: event.kind ?? '',
  } as DecoratedEvent;
}

// Mirrors the client's SYSTEM_KEY. Its buffer_reads row has a NULL network_id.
export const SYSTEM_TARGET = ':system:';

/** Every frame that names a buffer carries its id (CLIENT_PROTOCOL §5.2): a
 *  client finds the buffer by it, whatever the name's spelling. A stored line
 *  has it from its insert; this is for an event that is not stored (`names`,
 *  `typing`, a status line). Absent where no row exists: such an event is about
 *  no buffer a client holds. */
// Unstored events a client draws as a line in the buffer they name.
const UNSTORED_LINES = new Set(['e2e', 'ctcp']);

export function withBufferId<
  T extends { networkId?: number | null; target?: string | null; bufferId?: number | null },
>(userId: number, event: T): T {
  if (event.bufferId != null || !event.target) return event;
  const id = resolveBuffer(userId, event.networkId ?? null, event.target)?.id;
  return id === undefined ? event : { ...event, bufferId: id };
}

// Which system-log lines mark the system buffer unread (#355). Mirrors countNotableNewer's WHERE
// clause. 'warn' is excluded: a routine auto-reconnecting disconnect logs at 'warn'.
function systemLineNotifies(line: LogLine): boolean {
  return line.source === 'admin' || line.source === 'control-plane' || line.level === 'error';
}

// Whether a whole-buffer NOUNREAD rule covers this DM or its network (#1192). A per-sender
// (masked) NOUNREAD rule does not count.
function dmMutesUnread(userId: number, networkId: number, target: string): boolean {
  return channelMutesUnread(ignoreRulesService.getCompiled(userId, networkId), target);
}

function computeUnreadFor(
  userId: number,
  networkId: number | null,
  target: string,
  lastReadId: number,
) {
  // System buffer content lives in system_messages. Notable lines double as highlights.
  if (networkId == null && target === SYSTEM_TARGET) {
    const unread = countNotableNewer(userId, lastReadId);
    return { lastReadId: lastReadId || 0, unread, highlights: unread, highlightsCapped: false };
  }
  const nid = networkId as number;
  // countUnread applies a notability filter to the :server: pseudo-buffer (#470).
  const unread = countUnread(nid, target, lastReadId);
  // Every unread line of a DM counts as a highlight (display only). A muted DM is excluded
  // (#1192): clients render a muted buffer as highlights-only, so promoting would hide the mute.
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

export interface UserBufferTarget {
  networkId: number | null; // null is the app-scoped system buffer
  target: string;
  // A target with no registry row gets one as it is listed. Null only if that write failed.
  bufferId: number | null;
  conn: IrcConnection | null; // null when offline, and for the system buffer
}

// The single source of which buffers belong in a user's client store (#454): the system buffer,
// then per network its :server: pseudo-buffer and open buffer rows. A closed row is yielded while
// its channel is joined, which covers the window between a close and its PART echo; a joined
// channel with no row is yielded too, and gets its row here: a client holds a buffer by its id.
export function* eachUserBufferTarget(userId: number): Generator<UserBufferTarget> {
  const liveById = new Map<number, IrcConnection>(
    ircManager.listConnections(userId).map((c) => [c.network.id, c]),
  );
  // Sentinel rows are yielded in fixed slots, so only their ids are collected here.
  let systemBufferId: number | null = null;
  const serverBufferIdByNetwork = new Map<number, number>();
  const rowsByNetwork = new Map<number, BufferStateRow[]>();
  for (const row of listBufferStatesForUser(userId)) {
    if (row.networkId == null) {
      if (row.target === SYSTEM_TARGET) systemBufferId = row.id;
      continue;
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
  // The sentinels' rows are made with the account and the network; one missing is made again.
  const sentinelId = (networkId: number | null, target: string, known: number | null | undefined) =>
    known ?? ensureBufferExists(userId, networkId, target).record.id;
  yield {
    networkId: null,
    target: SYSTEM_TARGET,
    bufferId: sentinelId(null, SYSTEM_TARGET, systemBufferId),
    conn: null,
  };
  for (const net of listNetworksForUser(userId)) {
    const conn = liveById.get(net.id) ?? null;
    yield {
      networkId: net.id,
      target: `:server:${net.id}`,
      bufferId: sentinelId(net.id, `:server:${net.id}`, serverBufferIdByNetwork.get(net.id)),
      conn,
    };
    // Compare against registry folds (#707): conn.channels keys are legacy-lowercased wire names,
    // which diverge on a declared CASEMAPPING ('#a[b]' joined vs '#a{b}' stored).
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
          yield {
            networkId: net.id,
            target: ch.name,
            bufferId: joinedChannelBufferId(userId, net.id, ch.name) ?? null,
            conn,
          };
        }
      }
    }
  }
}

// App-wide unread-highlight total for the PWA app-icon badge (#451). Must equal the client's
// `totalHighlights`, so it walks the same buffer set the snapshot ships.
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

// DMs and the server pseudo-buffer have no join concept and always count as joined. A channel
// with no conn is parted.
function channelJoined(target: string, conn?: JoinedProbe | null): boolean {
  return isChannelTarget(target) ? !!conn?.isChannelJoined(target) : true;
}

// IrcConnection.isChannelJoined folds per the network's declared CASEMAPPING. conn.channels is
// keyed by legacy-lowercased wire names, so `.has(x.toLowerCase())` is wrong here (#707).
interface JoinedProbe {
  isChannelJoined(name: string): boolean;
}

// `precomputed` carries values the snapshot already holds from its bulk maps, saving a point
// query per buffer.
function bufferStateFields(
  userId: number,
  networkId: number | null,
  target: string,
  precomputed?: {
    lastReadId?: number;
    cleared?: { clearedBeforeId: number; clearedAt: string | null };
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
  // The connect burst doubles as the client's id-to-name directory (docs/CLIENT_PROTOCOL.md §5.2).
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

// A one-off `backlog` frame for a reopened buffer: always the recent slice, ignoring the resume
// cursor. The client dedupes by id. `countBy` sizes the slice as `history` does (#10), since iOS
// hydrates from this frame.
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
    mode: 'replace' satisfies BacklogMode,
    // Required: a client reads `events: []` without this field as a shell and never hydrates an
    // empty buffer.
    hasMoreOlder: oldestId > 0 && hasOlderRow(networkId, target, oldestId),
    speakers: listSpeakers(networkId, target),
    joined: channelJoined(target, conn),
    ...bufferStateFields(userId, networkId, target),
    ...inputHistoryFields(userId, networkId, target, INPUT_HISTORY_SLICE),
  };
}

// A `backlog` frame with the buffer's state but no message rows. `hasMoreOlder: true` marks it an
// unhydrated shell, which the client fills with a 'history' mode:'latest' fetch on first open.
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
    // `speakers` and `inputHistory` are omitted, not []: the client reads an empty array as a
    // replacement and would wipe state it holds on a re-snapshot.
    joined,
    hasMoreOlder: true,
    // 'shell' marks the empty `events` as nothing shipped, not an empty buffer, so a client does
    // not replace a buffer it already hydrated with nothing.
    mode: 'shell' satisfies BacklogMode,
    ...bufferStateFields(userId, networkId, target, precomputed),
  };
}

// Max missed rows a resume frame ships per buffer.
export const RESUME_GAP_CAP = 500;
// Size of the latest slice shipped when the gap exceeds the cap.
export const RESUME_LATEST_LIMIT = 200;

// Up-arrow recall depth per buffer. No client verb fetches older input history.
export const INPUT_HISTORY_SLICE = 50;

// A snapshot slower than SNAPSHOT_SLOW_MS logs a per-phase breakdown; LURKER_SNAPSHOT_SLOW_MS
// overrides it. A `snapshot` frame of SNAPSHOT_LARGE_BYTES or more is warned about (#1292): half
// of what iOS reads by default.
const SNAPSHOT_LARGE_BYTES = 512 * 1024;
const SNAPSHOT_SLOW_MS = (() => {
  const raw = Number(process.env.LURKER_SNAPSHOT_SLOW_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 250;
})();

interface SnapshotBreakdown {
  bufferCount: number;
  snapshotBytes: number; // the serialized `snapshot` frame
  fresh: boolean; // fresh connect: the online loop shipped shells, not resume frames
  networksMs: number; // ircManager.snapshotForUser
  seedsMs: number; // drafts/system + the bulk read/cleared/closed maps
  onlineMs: number; // the live per-buffer loop
  offlineMs: number; // buildOfflineBacklogFrames
  // Online-loop split. Each rounds independently, so the values are approximate.
  unreadMs: number; // shell: buildBufferShell; resume: bufferStateFields
  sliceMs: number; // buildResumeSlice, resume path only
  // Offline split: :server: buffers ship a real backlog read; the rest ship shells, whose cost is
  // computeUnreadFor.
  offlineServerMs: number;
  offlineShellMs: number;
}

// Ships the gap after sinceId for the client to append. A gap over RESUME_GAP_CAP would leave a
// permanent hole between the client's tail and the live tail (#205), so the latest slice ships
// with `reset` instead and the client replaces the buffer.
export function buildResumeSlice(
  userId: number,
  networkId: number,
  target: string,
  sinceId: number,
): { events: DecoratedEvent[]; reset: boolean; mode: BacklogMode; hasMoreOlder: boolean } {
  const notifyAlways = bufferNotifyAlways(userId, networkId, target);
  if (sinceId > 0) {
    if (!hasMoreThan(networkId, target, sinceId, RESUME_GAP_CAP)) {
      const gap = listMessages(networkId, target, { afterId: sinceId, limit: RESUME_GAP_CAP });
      // hasMoreOlder must be accurate: a client holding this buffer as an empty shell seeds from
      // this frame, and its lazy fetch is gated on the flag. The anchor is the gap's oldest row, or
      // just past the cursor when the gap is empty.
      const anchor = gap.length ? (gap[0].id ?? sinceId + 1) : sinceId + 1;
      return {
        events: gap.map((e) => decorateMessage(userId, e, notifyAlways)),
        reset: false,
        mode: 'append',
        hasMoreOlder: hasOlderRow(networkId, target, anchor),
      };
    }
    // Truncated: ship the latest slice instead.
  }
  const latest = listMessages(networkId, target, { limit: RESUME_LATEST_LIMIT });
  const oldestId = latest.length ? (latest[0].id ?? 0) : 0;
  return {
    events: latest.map((e) => decorateMessage(userId, e, notifyAlways)),
    // First connect (sinceId <= 0) already replaces on the client.
    reset: sinceId > 0,
    // Both cases stand alone as a replace, whatever `reset` says.
    mode: 'replace',
    hasMoreOlder: oldestId > 0 && hasOlderRow(networkId, target, oldestId),
  };
}

// Maps a system line to the MessageEvent wire shape so the system buffer rides the unified
// frames (#355). Type 'system' and originNetworkId drive the prefix-column rendering.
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

// Ignores the socket's `?since` cursor: system_messages has its own id sequence.
// Always ships the latest slice; the client's per-buffer gap-fill reconciles on
// reconnect (#355).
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
    // `reset:false` means "replace" here, kept for old clients; `mode` states the
    // real contract.
    reset: false,
    mode: 'replace' satisfies BacklogMode,
    hasMoreOlder: oldestId > 0 && hasOlderSystem(userId, oldestId),
  };
}

// Same reply shapes as the network history modes (#355).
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

// The server pseudo-buffer ships its recent slice (the disconnect reason lives
// there); channel/DM buffers ship as lazy-load shells. With no live conn,
// channelJoined folds #channels to parted and DMs to joined.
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

// `targets` lets the snapshot reuse the enumeration it already walked for the
// live loop.
export function buildOfflineBacklogFrames(
  userId: number,
  targets: Iterable<UserBufferTarget> = eachUserBufferTarget(userId),
  timings?: { serverMs: number; shellMs: number },
): WsPayload[] {
  const frames: WsPayload[] = [];
  for (const { networkId, target, bufferId, conn } of targets) {
    // The system buffer ships via its own frame; live networks belong to the
    // snapshot's live loop.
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

// `pinned` (names) and `pinnedIds` are parallel-indexed.
export function pinsChangedFrame(userId: number, networkId: number): WsPayload {
  const rows = listPinnedWithIds(userId, networkId);
  return {
    kind: 'pins-changed',
    networkId,
    pinned: rows.map((r) => r.target),
    pinnedIds: rows.map((r) => r.bufferId),
  };
}

// A friend leaving Friends also comes off the caller-ID accept list, if Lurker
// put them there (#1181).
export function dropFavorite(userId: number, networkId: number, target: string): void {
  if (!unfavoriteBuffer(userId, networkId, target)) return;
  fanOut(userId, favoritesChangedFrame(userId));
  ircManager.getConnection(userId, networkId)?.unacceptFriend(target);
}

// The full favorites list in global order; clients replace wholesale.
export function favoritesChangedFrame(userId: number): WsPayload {
  return { kind: 'favorites-changed', favorites: listFavoritesForUser(userId) };
}

// Custom categories (#1531), whole and in sidebar order; clients replace
// wholesale.
export function categoriesChangedFrame(userId: number): WsPayload {
  return {
    kind: 'categories-changed',
    categories: listCategoriesForUser(userId),
    sections: listSectionFolds(userId),
  };
}

// Numbered buffers (#1734), whole; clients replace wholesale.
export function topReactionsChangedFrame(userId: number): WsPayload {
  return { kind: 'top-reactions-changed', values: listTopReactions(userId) };
}

export function bufferNumbersChangedFrame(userId: number): WsPayload {
  return { kind: 'buffer-numbers-changed', numbers: listBufferNumbers(userId) };
}

// One home per buffer: a favorite, a pin and a close each call this.
export function dropCategory(userId: number, networkId: number, target: string): void {
  if (!uncategorizeBuffer(userId, networkId, target)) return;
  fanOut(userId, categoriesChangedFrame(userId));
}

// A null `categoryId` takes the buffer out of its category. Sends no
// categories frame: the caller does.
export function fileBuffer(userId: number, msg: WsPayload, categoryId: number | null): void {
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  // The server and system pseudo-buffers cannot be filed.
  if (!networkId || !target || target.startsWith(':')) return;
  if (categoryId === null) {
    uncategorizeBuffer(userId, networkId, target);
    return;
  }
  if (!setBufferCategory(userId, networkId, target, categoryId)) return;
  // One home per buffer: a favorite or pin left under a category would be
  // invisible.
  dropFavorite(userId, networkId, target);
  if (unpinBufferCaseInsensitive(userId, networkId, target)) {
    fanOut(userId, pinsChangedFrame(userId, networkId));
  }
}

// A large merge's history has all arrived (#1307). The read-state sent with the
// merge was counted over a partial history, so it is sent again. Not another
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
});

// A deep buffer's full unread count is built (#1436); its badge showed the
// capped walk until now.
onUnreadFilled((bufferId) => {
  const buf = getBufferById(bufferId);
  if (!buf || !socketsByUser.has(buf.userId)) return;
  // Skip a closed buffer the sidebar doesn't hold: a client would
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

// A numeric `msg.bufferId` wins over `(networkId, target)` (docs/CLIENT_PROTOCOL
// §6). Returns null for an id that isn't this user's buffer (callers drop the
// verb), undefined when no id was supplied (fall back to names).
export function verbBuffer(
  userId: number,
  msg: WsPayload,
): { networkId: number | null; target: string; bufferId: number } | null | undefined {
  if (typeof msg.bufferId !== 'number') return undefined;
  const b = requireBufferForUser(userId, msg.bufferId);
  if (!b) return null;
  return { networkId: b.networkId, target: b.target, bufferId: b.id };
}

// A read-state frame for a closed, unjoined buffer would resurrect it (#319).
// The target is folded per-network (#707). A joined channel beats a stale closed
// flag; the probe is raw membership, not `channelJoined`, which is true for
// every non-'#' target and would exempt closed DMs.
export function isHiddenClosedBuffer(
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

export function closedBufferKeySet(userId: number): Set<string> {
  const set = new Set<string>();
  for (const row of listBufferStatesForUser(userId)) {
    if (row.state === 'closed' && row.networkId != null) {
      set.add(`${row.networkId}::${row.targetFolded}`);
    }
  }
  return set;
}

// A row with persisted history, even a closed one, is reopened without a
// re-JOIN. The socket is told the canonical target to focus.
export function handleOpenBuffer(
  ws: LurkerWebSocket,
  userId: number,
  networkId: number,
  requested: string,
  countBy: PageUnit = 'event',
): void {
  if (!networkId || !requested || requested.startsWith(':server:')) return;
  const row = getBuffer(userId, networkId, requested);
  // A joined channel answers with its backlog even when empty: the join branch
  // sends no `backlog`, leaving an on-demand client on a spinner.
  // Membership is probed directly, not via `channelJoined`, which is true for
  // unjoined '&', '+' and '!' channels. The probe is fold-aware (#707).
  const conn = ircManager.getConnection(userId, networkId);
  const inChannel = kindForTarget(requested) === 'channel' && !!conn?.isChannelJoined(requested);
  if (row && (hasMessageForTarget(networkId, row.target) || inChannel)) {
    reopenBufferRow(userId, networkId, row.target);
    sendNames(ws, userId, networkId, row.target);
    send(ws, buildBufferBacklog(userId, networkId, row.target, countBy));
    send(ws, { kind: 'buffer-opened', networkId, target: row.target, bufferId: row.id });
    announceOpen(ws, userId, networkId, row.target, conn, row.id);
    // '#'-only, and not an oversight of the #724 sweep: the join wiring below
    // exists only for '#'. A never-visited `&local` would get an open channel
    // row that never receives a JOIN.
  } else if (requested.startsWith('#')) {
    // No row yet (the JOIN echo mints it), so this ack carries no bufferId.
    ircManager.joinChannel(userId, networkId, requested);
    send(ws, { kind: 'buffer-opened', networkId, target: requested });
  } else if (kindForTarget(requested) === 'dm') {
    // Gated on the DM kind, not "not '#'": a history-less '&'/'+'/'!' channel
    // must not be minted as a buffer that never JOINs.
    const { record } = ensureBufferOpen(userId, networkId, requested);
    send(ws, buildBufferBacklog(userId, networkId, record.target, countBy));
    send(ws, { kind: 'buffer-opened', networkId, target: record.target, bufferId: record.id });
    announceOpen(ws, userId, networkId, record.target, conn, record.id);
  }
}

// Tells the user's other devices that a buffer is open. The shell goes first so
// `buffer-opened` lands there as a state signal, not the focus instruction it is
// for the requester. A shell, not the backlog: they may never look at the buffer.
function announceOpen(
  requester: LurkerWebSocket,
  userId: number,
  networkId: number,
  target: string,
  conn: JoinedProbe | null | undefined,
  bufferId: number | null = null,
): void {
  // Without the live connection `channelJoined` folds a #channel to parted and
  // the other devices' rows land dimmed.
  const shell = buildBufferShell(userId, networkId, target, channelJoined(target, conn), {
    bufferId,
  });
  fanOut(userId, shell, { exceptWs: requester });
  fanOut(userId, { kind: 'buffer-opened', networkId, target, bufferId }, { exceptWs: requester });
}

// Only addSocket/removeSocket mutate this. closeSocketsForUser closes the
// sockets and sets `ws.revoked`, which the message handler checks to cover the
// close-handshake window.
const socketsByUser = new Map<number, Set<LurkerWebSocket>>();

// `ws` queues outbound frames unbounded, and the heartbeat reaps dead sockets,
// not slow ones. The cap only starts the watch: `bufferedAmount` includes the
// snapshot burst (megabytes on a large account), so a socket is dropped for
// making no downward progress for the grace period, not for its size.
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const BACKPRESSURE_GRACE_MS = 30_000;

export function send(ws: LurkerWebSocket, payload: WsPayload): void {
  // Checked before serializing, for a socket that closed mid-burst.
  if (ws.readyState !== ws.OPEN) return;
  sendJson(ws, JSON.stringify(payload));
}

function sendJson(ws: LurkerWebSocket, json: string): void {
  if (ws.readyState === ws.OPEN) ws.send(json);
}

// The connect snapshot carries no member lists (#1292): one frame of them was
// past what iOS reads by default (lurker-ios#257). The list is sent once per
// socket per channel, before the frame it accompanies, so a client that marks
// the buffer hydrated on the reply already holds it. The 366 fan-out covers
// rejoins, so the memo is never cleared. A miss is not memoized, so a channel
// joined later still gets its list on open. `force` is the `names` verb.
export function sendNames(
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
  send(ws, {
    ...withBufferId(userId, { ...event, networkId }),
    kind: 'irc',
    time: new Date().toISOString(),
  });
}

// `terminate()`, not `close(1013)`: a close frame would queue behind the stuck
// bytes, and `ws` only destroys the socket after its 30s closeTimeout. The
// client reconnects and resumes from `?since`.
// Not applied to `send`: a snapshot burst has had no event-loop turn to drain.
export function dropIfBackpressured(ws: LurkerWebSocket, now: number = Date.now()): boolean {
  const queued = ws.bufferedAmount;
  if (queued <= MAX_BUFFERED_BYTES) {
    ws.backpressure = undefined;
    return false;
  }
  const streak = ws.backpressure;
  // The streak restarts when the last observation is older than the grace
  // period: fan-out is the only observer, so a stale streak proves nothing.
  if (streak === undefined || now - streak.at > BACKPRESSURE_GRACE_MS) {
    ws.backpressure = { since: now, at: now, floor: queued };
    return false;
  }
  // This path only adds, so a new low means the socket flushed: slow, not
  // stopped.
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
    // Already tearing down; the close handler prunes it.
  }
  return true;
}

export function fanOut(userId: number, payload: WsPayload, opts: FanOutOpts = {}): void {
  const set = socketsByUser.get(userId);
  if (!set) return;
  const json = JSON.stringify(payload);
  const eventId = typeof payload.id === 'number' ? payload.id : null;
  for (const ws of set) {
    if (opts.exceptWs && ws === opts.exceptWs) continue;
    if (ws.readyState === ws.OPEN) {
      // Checked before the send. The cursor is not advanced for a dropped
      // socket: it never received the event, and the resume must not skip it.
      if (dropIfBackpressured(ws)) continue;
      ws.send(json);
      // A later sendSnapshot ships only the gap newer than this cursor.
      if (eventId != null && eventId > (ws.sinceId || 0)) {
        ws.sinceId = eventId;
      }
    }
  }
}

// The instance ceiling moves every account's effective cap; a client sizing
// media against a stale higher cap would 413 until it reconnected (#1131).
export function fanOutUploadLimitsToAll(): void {
  for (const userId of socketsByUser.keys()) {
    fanOut(userId, {
      kind: 'settings',
      changes: {},
      ...advertisedUploadLimits(userId, findUserById(userId)?.role === 'admin'),
    });
  }
}

export function fanOutJitsiUrlToAll(): void {
  const jitsiUrl = instanceJitsiUrl();
  for (const userId of socketsByUser.keys()) {
    fanOut(userId, { kind: 'settings', changes: {}, jitsiUrl });
  }
}

export function fanOutToUser(userId: number, payload: WsPayload, opts: FanOutOpts = {}): void {
  fanOut(userId, payload, opts);
}

// The only source of badge state: clients do not count unread locally.
// Runs per countable event, so `bufferId` is resolved only when the caller
// does not already hold it.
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
 * Merges `fromId` into `intoId`, which keeps its id and name (#1007).
 * Refused for a channel the user is in: its next line would mint the buffer
 * again under the merged-away name.
 */
export function mergeBuffersForUser(
  userId: number,
  fromId: number,
  intoId: number,
): MergeBuffersAnswer {
  const from = requireBufferForUser(userId, fromId);
  if (from?.networkId != null && from.kind === 'channel') {
    const conn = ircManager.getConnection(userId, from.networkId);
    // An unanswered JOIN or PART counts: its echo is a line under that name
    // and would mint the buffer again.
    if (conn?.mayBeJoined(from.target) || conn?.isLeaving(from.target)) {
      return { ok: false, code: 'joined' };
    }
  }
  // The looser of the two enforced history caps (0 keeps everything), stored
  // on the survivor only when its own cap is the tighter one.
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
  // Emitted as a connection's event, so the handler that owns these frames
  // sends them.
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

  // The survivor takes the gone name's FiSH key unless it has its own (#1607).
  fishManager.rename(userId, networkId, result.from, result.to);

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
 * Closes a buffer for `/close`, the Close menu item and a bouncer client's
 * second PART.
 *
 * The PART is gated on membership: parting a channel the user is not on
 * answers 442, which reaches every attached bouncer client and badges the
 * server buffer (#967). gamja and ZNC gate the same way.
 *
 * Autojoin is lowered either way, update-only: a buffer with no row gets none.
 */
export function closeBuffer(
  userId: number,
  networkId: number,
  target: string,
  opts: { reason?: string; bufferId?: number | null; originWs?: unknown } = {},
): void {
  // Resolved before the close so the buffer-closed frame can carry the id.
  const closedBufferId = opts.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null;
  closeBufferRow(userId, networkId, target);
  // Closing a `=nick` DCC chat buffer ends the session, as irssi and WeeChat do.
  // After the row closes: ending writes a line into the buffer, which the live
  // filter drops only for a closed row; a client that removed the row on Close
  // (iOS does) would mint it again from that line.
  const dccPeer = dccChatPeer(target);
  if (isDccChatTarget(target) && dccPeer) ircManager.dccChatClose(userId, networkId, dccPeer);
  // Close implies unpin: clients show pins ∩ open buffers, so a pin on a closed
  // buffer is an invisible orphan (#112). Case-insensitive because closed
  // buffers are hidden by folded name (#405).
  if (unpinBufferCaseInsensitive(userId, networkId, target)) {
    fanOut(userId, pinsChangedFrame(userId, networkId));
  }
  // Favorites and categories (#1531) would be the same orphan.
  dropFavorite(userId, networkId, target);
  dropCategory(userId, networkId, target);
  // A closed buffer gives its number up (#1734): `/go` could not open it.
  if (closedBufferId != null && clearBufferNumber(userId, closedBufferId) !== null) {
    fanOut(userId, bufferNumbersChangedFrame(userId));
  }
  if (isChannelTarget(target)) {
    const conn = ircManager.getConnection(userId, networkId);
    // mayBeJoined, not isChannelJoined: between a JOIN and its echo the
    // channels map reads "no", and the echo would reopen the buffer.
    // For a pending JOIN the PART waits for the echo (cancelPendingJoin,
    // #971); sent now, the PART's own echo would reopen the buffer.
    // Nothing is sent mid-restore: after a link blip the map still reads
    // joined, and the replay PARTs the closed row itself, so a second PART
    // here would draw a 442.
    // Fold-aware: `#foo{1}` and `#foo[1]` are the same channel (#707).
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
    // A later reopen then starts from a clean presence probe.
    ircManager.getConnection(userId, networkId)?.untrackDmPeer(target);
  }
  draftsService.clear(userId, networkId, target, opts.originWs ?? null);
  fanOut(userId, { kind: 'buffer-closed', networkId, target, bufferId: closedBufferId });
}

// Grace for a client to acknowledge the close frame before the terminate.
const REVOKED_TERMINATE_MS = 2000;

/**
 * Sessions are checked only at the /ws upgrade, so deleting session rows
 * leaves an open socket authenticated (#855).
 * Not the 'user-disposed' path, which also tears down IRC connections.
 * WS_CLOSE_SESSION_REVOKED, not 1000, so the client stops reconnecting: /ws
 * would 401 forever.
 */
export function closeSocketsForUser(userId: number, reason = 'session revoked'): number {
  return closeSocketsWhere(userId, reason, () => true);
}

/**
 * Closes only the sockets opened with these OAuth access tokens (#891): a
 * socket is not re-checked after the upgrade, so a revoked app would otherwise
 * keep streaming.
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
      // Flagged before closing: the message handler drops anything a revoked
      // socket sends during the close handshake. The terminate below cuts off
      // a client that ignores the frame, ahead of ws's 30s timeout.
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
      /* already tearing down; the close handler prunes it */
    }
  }
  // No socketsByUser.delete(userId) here: removeSocket() bails when the entry
  // is gone, so evaluatePresence() would never run and auto-away never arm.
  return closed;
}

// networkId null is the global bucket.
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

// Runs /setkey, /delkey, /showkey or /keyx (#1607). The answer is a status
// line in `issuing`, on every screen or on the asking one alone.
export function runFishCommand(
  ws: LurkerWebSocket,
  userId: number,
  networkId: number,
  action: string,
  name: string,
  rawKey: unknown,
  issuing: string,
): void {
  fishCommand(userId, networkId, action, name, rawKey, (text, level, onlyAsker) => {
    const evt = {
      type: 'e2e',
      level,
      networkId,
      target: issuing,
      text,
      time: new Date().toISOString(),
      self: false,
    } as unknown as MessageEvent;
    const frame = { ...withBufferId(userId, decorateMessage(userId, evt)), kind: 'irc' };
    if (onlyAsker) send(ws, frame);
    else fanOut(userId, frame);
  });
}

export function sayE2eRemoved(
  ws: LurkerWebSocket,
  userId: number,
  networkId: number,
  target: string,
): void {
  const evt = {
    type: 'e2e',
    level: 'warn',
    networkId,
    target,
    text: '/e2e was removed in Lurker 2.9.0. For shared-key encryption, see /setkey (FiSH).',
    time: new Date().toISOString(),
    self: false,
  } as unknown as MessageEvent;
  send(ws, { ...withBufferId(userId, decorateMessage(userId, evt)), kind: 'irc' });
}

/**
 * A client that does not know the FiSH commands sends `/setkey #chan secret`
 * as a raw line, which sent on would hand the key to the IRC server. True
 * when the line was one.
 */
export function fishCommandFromRaw(
  ws: LurkerWebSocket,
  userId: number,
  networkId: number,
  line: string,
  issuingTarget: string | undefined,
): boolean {
  const m = /^\s*(SETKEY|DELKEY|SHOWKEY|KEYX)(?:\s+(.*))?$/i.exec(line);
  if (!m) return false;
  // A name left out is the issuing channel's or DM's.
  const here = issuingTarget && !issuingTarget.startsWith(':') ? issuingTarget : '';
  const words = (m[2] ?? '').trim().split(/\s+/).filter(Boolean);
  const parsed = fishCommandArgs(m[1]!, words, here);
  if ('usage' in parsed) {
    const evt = {
      type: 'e2e',
      level: 'warn',
      networkId,
      target: issuingTarget ?? `:server:${networkId}`,
      text: parsed.usage,
      time: new Date().toISOString(),
      self: false,
    } as unknown as MessageEvent;
    send(ws, { ...withBufferId(userId, decorateMessage(userId, evt)), kind: 'irc' });
    return true;
  }
  runFishCommand(
    ws,
    userId,
    networkId,
    parsed.action,
    parsed.name,
    parsed.key,
    issuingTarget ?? parsed.name,
  );
  return true;
}

fishManager.onTargetsChanged((userId, networkId) => {
  fanOut(userId, {
    kind: 'fish-targets-changed',
    networkId,
    targets: fishManager.targets(userId, networkId),
  });
});

// The whole-buffer mute shape dmMutesUnread and channelMutesUnread accept.
// Gates the DM re-serve, so the commoner rules cost no walk.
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

// A DM's `highlights` reads the live rule set (dmMutesUnread), not insert-time
// stamps as a channel's does, so a mute change moves its badge with no message
// to carry the count (#1192). networkId null re-serves every network's DMs.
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

// Only the answer to the server's own ping touches `users.last_seen_at` (the
// hosted control plane judges idleness from it): unsolicited pongs bypass the
// inbound rate limit, and each touch is a synchronous statement.
export function noteHeartbeatPong(ws: LurkerWebSocket, userId: number): void {
  if (ws.isAlive === false) touchUserLastSeen(userId);
  ws.isAlive = true;
}

// A socket that has not ponged since the previous sweep is terminated; its
// close handler runs evaluatePresence, so auto-away can arm.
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
      // A socket tearing down can throw; the next sweep terminates it.
    }
  }
  return terminated;
}

export interface LiveClient {
  userAgent: string | null;
  connectedAt: string | null;
  visible: boolean;
}

export interface PresenceDiagnosticRow {
  userId: number;
  openSockets: number;
  visibleSockets: number;
  // One per open socket (#1272).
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
    // Every socket in a set can be CLOSING/CLOSED before the 'close' handler prunes it.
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

// Reset on send, not on RPL_LISTSTART (321): many ircds omit 321, and stale rows
// would then never drop (#396). The Lounge does the same.
export function startChanlistRefresh(networkId: number): void {
  chanlistDb.clearChannels(networkId);
  chanlistDb.setMeta(networkId, { inProgress: true, totalCount: 0, fetchedAt: null });
}

// Accepts the signed session cookie, then `Authorization: Bearer` (a session token
// or an OAuth access token, #891). `oauthTokenId` is returned so the socket can be
// closed when that app is revoked.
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
        // A dead cookie falls through to the bearer check.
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
  // In-flight /LIST refreshes by network_id: rejects a duplicate `list-channels`
  // without reading the DB, and clears itself on a crash mid-/LIST.
  const chanlistInFlight = new Set();

  // Detects a peer that vanished without a TCP close (slept laptop, dropped mobile
  // link); reaping it is what lets auto-away fire.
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
    // No auto-away clear here: sockets start not visible, and a backgrounded service
    // worker reconnecting must not bring the user back.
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

  // Visible, not connected: a backgrounded tab counts as absent for auto-away and
  // push. Push ignores attached IRC clients, which report no visibility.
  setPresenceSource('web', (userId) => (userHasVisibleClient(userId) ? 1 : 0));

  // With mute_when_away on, a manual /away on the push's network holds it; auto-away
  // does not, since that is when push matters most. Quiet hours hold it too.
  // Returns the gate that holds the push, or null (#1272).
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

  // Best effort: a log failure must not break the gate chain (#1272).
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

  // True on a hide-level match, not a modifier-only one.
  function senderHidden(userId: number, decorated: DecoratedEvent): boolean {
    return ignoreVerdictFor(userId, decorated).hide;
  }

  function maybePush(userId: number, decorated: DecoratedEvent): void {
    if (!decorated || !decorated.notify) return;
    if (decorated.self) return;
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
    // Bail before the O(buffers) badge scan (#451). Not logged: it would be a row
    // per line for every account with no device.
    if (!pushService.hasSubscriptions(userId)) return;
    if (userHasVisibleClient(userId)) {
      logSuppressed(userId, subject, 'visible_client');
      return;
    }
    // Ignore and mute vetoes are already folded into `decorated.notify` by
    // decorateMessage (#359); a NOHIGHLIGHT rule does not suppress push.
    // kindKey is also the settings-key namespace, so a DM that matched a rule
    // delivers once, gated by the DM toggle.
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
        // Unread-highlight total for the app-icon badge (#451); includes this
        // message, which is already persisted.
        badge: computeTotalHighlights(userId),
      })
      .catch((err) => console.warn('[push] deliver failed:', err?.message || err));
  }

  // Pushed when the peer of a favorited DM comes online and no client is visible,
  // gated by friend_online.enabled and the same quiet/away gates as message pushes.
  function maybePushFavoriteOnline(
    userId: number,
    networkId: number,
    nick: string | null | undefined,
  ): void {
    if (!nick) return;
    // deliver() runs ensureVapid() before its own empty-subscription check.
    if (!pushService.hasSubscriptions(userId)) return;
    // Not logged before the favorite check: every DM peer comes online.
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
        // For a cold tap into /buffer/<id> (#744). resolveBuffer, not getBuffer,
        // which decrypts the +k key and throws on a rotated key-id.
        bufferId: resolveBuffer(userId, networkId, nick)?.id,
        // Shipped iOS builds' tap-routing expects displayName.
        displayName: nick,
        // No `badge`: coming online is not a highlight, and the SW no-ops when
        // data.badge is absent (#451).
      })
      .catch((err) => console.warn('[push] friend-online deliver failed:', err?.message || err));
  }

  // Non-IRC frames for all of the user's clients (a DCC transfer row).
  ircManager.on('user-frame', (userId: number, frame: WsPayload) => fanOut(userId, frame));

  // Carries no rows: clients re-read GET /api/networks.
  ircManager.on('network-changed', ({ userId }: { userId: number }) =>
    fanOut(userId, { kind: 'networks-changed' }),
  );

  ircManager.on('event', (rawEvent) => {
    // EnrichedEvent (from ircConnection) is a strict superset of MessageEvent.
    const event = rawEvent as MessageEvent & { userId: number; state?: string };
    const eventUserId = event.userId;
    // A reaction patches a line the client may not have loaded: no decoration, push
    // or unread bump, and it never reopens a closed buffer.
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
      // Counted from the echo, which arrives only when the network applied
      // the reaction and a row changed (#1659): whichever client sent it, and
      // a take-back uncounts only a reaction that stood.
      if (ev.self && countReactionUse(eventUserId, ev.value, ev.remove, ev.time)) {
        fanOut(eventUserId, topReactionsChangedFrame(eventUserId));
      }
      return;
    }
    // A deleted line (#1013) is a patch too: never a new row, never reopens a buffer.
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
        // The line's text (#1593), for a client that did not hold it.
        ...(ev.text ? { text: ev.text } : {}),
      });
      return;
    }
    // Ignore rules whose channel scope followed a renamed or merged buffer (#719):
    // every tab gets the touched buckets again.
    if ((event as { type?: string }).type === 'ignore-lists-moved') {
      const scopes = (event as unknown as { scopes?: (number | null)[] }).scopes ?? [];
      for (const scope of scopes) fanOutIgnoreList(eventUserId, scope);
      return;
    }
    // Intercepted before decoration so it cannot reach clients as a kind:'irc' row.
    // Fanned to every socket, the originator included.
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
      // On every rename, not only a merge: a DM's highlight count is keyed on its
      // name (#1192), and a NICK is not a countable line.
      broadcastReadState(
        eventUserId,
        ev.networkId,
        ev.to,
        getReadState(eventUserId, ev.networkId, ev.to),
        ev.bufferId,
      );
      if (ev.merged) {
        fanOut(eventUserId, pinsChangedFrame(eventUserId, ev.networkId));
        // The merge may have moved the absorbed row's favorite onto the survivor;
        // clients hold favorites by bufferId.
        fanOut(eventUserId, favoritesChangedFrame(eventUserId));
        // Category membership is held by bufferId too (#1531).
        fanOut(eventUserId, categoriesChangedFrame(eventUserId));
        // So is a buffer's number (#1734).
        fanOut(eventUserId, bufferNumbersChangedFrame(eventUserId));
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
    let outgoing = decorated;
    if (target && decorated.networkId != null && !target.startsWith(':server:')) {
      const state = getBufferState(eventUserId, decorated.networkId, target);
      if (state === 'closed') {
        const selfJoin = decorated.type === 'channel-joined';
        const reopens = reopensClosedBuffer(decorated.type, decorated.id);
        // An ignored sender cannot reopen a closed DM; the reopen is server-side, so
        // the client render filter cannot stop it. Their first line to a DM with no
        // row lands here too: the insert mints the row closed (resolveOrMintForInsert).
        const senderIgnored = reopens && !selfJoin && senderHidden(eventUserId, decorated);
        // Nor can a line from a channel being left, which keeps delivering between
        // the PART and its echo (#971).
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
        // A persisted event for a target with no registry row mints one: first-contact
        // DMs (a NOTICE may create a buffer, #439) and stray channel traffic.
        ensureBufferExists(eventUserId, decorated.networkId, target);
      } else if (state === undefined && UNSTORED_LINES.has(decorated.type)) {
        // A client holds a buffer only by its id (§5.2), and this target has no row to
        // give one. The network's console stands in, as it does for a closed buffer
        // (ctcpIssuingBuffer).
        outgoing = { ...decorated, target: `:server:${decorated.networkId}` };
      }
    }
    // After the mint above, so a first-contact line's row is there to find.
    fanOut(eventUserId, { ...withBufferId(eventUserId, outgoing), kind: 'irc' });
    maybePush(eventUserId, decorated);
    // peer-presence carries no `notify`, so maybePush skips it.
    if (event.type === 'peer-presence' && (event as { cameOnline?: boolean }).cameOnline) {
      maybePushFavoriteOnline(eventUserId, event.networkId, event.nick);
    }
    // A server-side delete of a favorited buffer (evictChannel's 470-forget)
    // cascades to the favorite row; clients need the new list.
    if ((event as { favoritesChanged?: boolean }).favoritesChanged) {
      fanOut(eventUserId, favoritesChangedFrame(eventUserId));
    }
    // The same for one that was in a category (#1531).
    if ((event as { categoriesChanged?: boolean }).categoriesChanged) {
      fanOut(eventUserId, categoriesChangedFrame(eventUserId));
    }
    // And for one that had a number (#1734).
    if ((event as { numbersChanged?: boolean }).numbersChanged) {
      fanOut(eventUserId, bufferNumbersChangedFrame(eventUserId));
    }

    // Every tab gets the recomputed read-state, so clients need not mirror the
    // counting. The `:server:` buffer also counts 'error' lines (#470).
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
    // RPL_LISTEND never arrives after a disconnect mid-/LIST: release the guard
    // and clear the meta row.
    if (event.type === 'state' && event.state === 'disconnected' && event.networkId) {
      if (chanlistInFlight.delete(event.networkId)) {
        try {
          chanlistDb.setMeta(event.networkId, { inProgress: false });
        } catch (_) {
          /* ignore */
        }
      }
    }

    // Only auto-rejoined channels fire JOIN after a (re)connect, so the snapshot is
    // resent. freshNetworkId ships this network's buffers as lazy shells: ws.sinceId
    // was advanced by other networks, so a cursor read here would return nothing.
    // A shell's `joined` is read before the auto-rejoin JOINs land, so it may dim briefly.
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
    // The effective cap also depends on the transport ceiling and operator policy,
    // so it is recomputed here (#627). Either key re-sends both limits (#872).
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
    const touchedAway =
      changes && ('away.auto.enabled' in changes || 'away.auto.delay_seconds' in changes);
    if (touchedAway) rescheduleAutoAway(userId);
  });

  // Its own kind (#1768): a client that predates it would apply a scoped
  // `settings` frame to every buffer.
  settingsService.on('scoped-event', ({ userId, networkId, bufferId, changes, resets }) => {
    fanOut(userId, {
      kind: 'scoped-settings',
      ...(bufferId != null ? { bufferId } : { networkId }),
      changes: changes || {},
      ...(Array.isArray(resets) && resets.length ? { resets } : {}),
    });
  });

  highlightRulesService.on('change', ({ userId }) => {
    fanOut(userId, { kind: 'highlight-rules-changed' });
  });

  aliasesService.on('change', ({ userId }: { userId: number }) => {
    fanOut(userId, { kind: 'aliases-changed' });
  });

  themesService.on('change', ({ userId }: { userId: number }) => {
    fanOut(userId, { kind: 'themes-changed' });
  });
  avatarSetsService.on('change', ({ userId }: { userId: number }) => {
    fanOut(userId, { kind: 'avatar-sets-changed' });
  });

  systemLog.on('line', (rawLine) => {
    const line = rawLine as LogLine;
    const recipients = line.userId == null ? [...socketsByUser.keys()] : [line.userId];
    const notable = systemLineNotifies(line);
    const event = systemLineToEvent(line);
    for (const userId of recipients) {
      fanOut(userId, { kind: 'irc', ...withBufferId(userId, event) });
      // Only notable lines count toward the system buffer's unread.
      if (notable) {
        broadcastReadState(userId, null, SYSTEM_TARGET, getReadState(userId, null, SYSTEM_TARGET));
      }
    }
  });

  // `originWs` is excluded so a stale echo does not clobber its optimistic state.
  // HTTP-driven writes (sendBeacon on tab close) pass null.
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

  // The session is cascade-deleted with the user; a handler still running on
  // these sockets would hit FK violations on per-user tables.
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

  // Unlike a delete, the user keeps their session and sockets; tabs go read-only.
  ircManager.on('user-suspended', ({ userId }) => {
    const set = socketsByUser.get(userId);
    if (set) {
      for (const ws of set) ws.accountPaused = true;
    }
    clearAutoAway(userId);
    fanOut(userId, { kind: 'account-state', paused: true });
  });

  ircManager.on('user-resumed', ({ userId }) => {
    const set = socketsByUser.get(userId);
    if (set) {
      for (const ws of set) ws.accountPaused = false;
    }
    fanOut(userId, { kind: 'account-state', paused: false });
  });

  // `paused` is restated so a client does not read its absence as unpaused.
  ircManager.on('user-restricted', ({ userId, restrictions }) => {
    fanOut(userId, {
      kind: 'account-state',
      paused: findUserById(userId)?.is_paused === 1,
      restrictions,
    });
  });

  // Logs each refusal reason once per quiet window (#1682).
  const logRefusal = createUpgradeRefusalLog();
  httpServer.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    if (!req.url || !req.url.startsWith('/ws')) return;
    // Reject cross-site browser upgrades before auth or the DB (#574). Native
    // clients send no Origin and pass.
    if (!isAllowedUpgradeOrigin(req)) {
      logRefusal(403, originRefusal(req));
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    // A client too old gets 426 (#569). No ?v is treated as current.
    const clientVersion = parseProtocolParam(req.url);
    if (clientVersion !== null && clientVersion < MIN_PROTOCOL_VERSION) {
      logRefusal(426, versionRefusal(clientVersion));
      socket.write('HTTP/1.1 426 Upgrade Required\r\n\r\n');
      socket.destroy();
      return;
    }
    const auth = authenticateUpgrade(req, sessionSecret);
    if (!auth) {
      logRefusal(401, SESSION_REFUSAL);
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const { user, oauthTokenId } = auth;
    // `?since=N` is the highest event id the client holds; absent or 0 is a fresh connect.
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
      // ws.close() only sends a frame; inbound dispatch continues until the peer
      // answers, so a revoked session's frames are dropped here.
      if (ws.revoked) return;
      // Per-socket flood control, before JSON.parse so a flood pays no parse cost (#574).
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
      // A throw out of this listener is an uncaughtException, which the fatal
      // handler (#442) turns into process.exit, dropping every user's IRC. So the
      // frame shape is checked here and the dispatcher's throws are caught below.
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        send(ws, { kind: 'error', text: 'invalid frame' });
        return;
      }
      const msg = parsed as WsPayload;
      try {
        // Timed so a frame that holds the loop is named on the stall line.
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

  // Times the synchronous snapshot build and contains its throws: the fatal
  // handler (#442) exits on an uncaught one, dropping every user's IRC.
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
    // A throw leaves the breakdown at its zero defaults, which would mislead.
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
    // A fresh connect (no resume cursor) gets channel/DM buffers as lazy shells.
    // `cursor` is the current global max id, so its next ?since pulls only new events.
    const isFreshConnect = (ws.sinceId || 0) === 0;
    const cursor = isFreshConnect ? maxMessageId() : 0;
    // Advisory upload limits so a client can size media before uploading (#627, #872).
    // Resolved for the default uploader at connect time; the 413 settles the rest.
    const {
      maxUploadBytes,
      maxStaticImageDimension,
      maxChunkedUploadBytes,
      uploadChunkBytes,
      uploadCeilingBytes,
    } = advertisedUploadLimits(userId, findUserById(userId)?.role === 'admin');
    // Global ignores have network_id NULL, so they ride beside the per-network blobs (#350).
    const snapshotJson = JSON.stringify({
      kind: 'snapshot',
      // Lets a client that skipped GET /api/config learn the server's version (#569).
      protocolVersion: PROTOCOL_VERSION,
      maxUploadBytes,
      maxStaticImageDimension,
      maxChunkedUploadBytes,
      uploadChunkBytes,
      // The instance ceiling, the bound on the user's own cap setting (#1131).
      uploadCeilingBytes,
      // The admin's Jitsi Meet server for /jitsi, or null (#527).
      jitsiUrl: instanceJitsiUrl(),
      networks,
      globalIgnores: ircManager.listGlobalIgnoresFor(userId),
      // Stored setting overrides, restated on every connect: a disconnected
      // client missed the `settings` frames (#1464).
      settings: getUserSettings(userId),
      // What is set for one network or one buffer (#1768), restated likewise.
      scopedSettings: getScopedSettings(userId),
      // Sent with `settings`: a theme pointer there would otherwise render as the
      // built-in theme until fetched.
      themes: themesService.list(userId),
      ...(isFreshConnect ? { cursor } : {}),
    });
    // The snapshot is one WebSocket message and a client may cap what it reads (lurker-ios#257).
    const snapshotBytes = Buffer.byteLength(snapshotJson);
    if (snapshotBytes >= SNAPSHOT_LARGE_BYTES) {
      console.warn(
        `[wsHub] snapshot frame for user ${userId} is ${snapshotBytes} bytes ` +
          `(${networks.length} networks). A native client may refuse a single message this large.`,
      );
    }
    sendJson(ws, snapshotJson);
    // account-state is otherwise sent only on a change, which a tab that was away missed. Follows
    // the snapshot (every client's first frame) and precedes the terminator.
    const account = findUserById(userId);
    if (account) {
      send(ws, {
        kind: 'account-state',
        paused: account.is_paused === 1,
        restrictions: restrictionsOf(account),
      });
    }
    send(ws, { kind: 'draft-snapshot', drafts: draftsService.snapshotForUser(userId) });
    // The system log rides the same 'backlog' frame as network buffers (#355).
    // Always the latest slice: system ids are independent of the `?since` cursor.
    send(ws, buildSystemBacklog(userId));
    send(ws, favoritesChangedFrame(userId));
    send(ws, categoriesChangedFrame(userId));
    send(ws, bufferNumbersChangedFrame(userId));
    send(ws, topReactionsChangedFrame(userId));
    const readState = listReadStateForUser(userId);
    const clearedState = listClearedStateForUser(userId);
    // Materialized once and reused for the live loop and the offline backlog, to
    // keep its DB reads at 1x on this ping-timeout-sensitive path (#454/#460).
    // Counted in seedsMs.
    const allTargets = [...eachUserBufferTarget(userId)];
    const seedsMs = Date.now() - tSeeds;
    const tOnline = Date.now();
    let maxSentId = ws.sinceId || 0;
    let bufferCount = 0;
    let unreadMs = 0;
    let sliceMs = 0;
    // The system buffer and offline networks ship separately.
    for (const { networkId: nid, target, bufferId, conn } of allTargets) {
      if (nid == null || !conn) continue;
      // A just-connected network: ws.sinceId was advanced by other networks'
      // events, so a cursor read would return nothing.
      const isFreshNetwork = freshNetworkId != null && conn.network.id === freshNetworkId;
      // Fresh connect or fresh network: channel/DM buffers ship as shells and
      // hydrate on open. :server: stays real, for its connection notices.
      // Read/cleared state comes from the bulk maps, avoiding per-buffer queries.
      const key = `${conn.network.id}::${target}`;
      const precomputed = {
        lastReadId: readState[key] || 0,
        cleared: clearedState[key] ?? { clearedBeforeId: 0, clearedAt: null },
        // Lets bufferStateFields skip its id resolve.
        bufferId,
      };
      if ((isFreshConnect || isFreshNetwork) && !target.startsWith(':server:')) {
        // The shell's only per-buffer work is its unread count, so it is timed as unreadMs.
        const tShell = Date.now();
        const shell = buildBufferShell(
          userId,
          conn.network.id,
          target,
          channelJoined(target, conn),
          precomputed,
        );
        unreadMs += Date.now() - tShell;
        // On a resume socket the client holds this buffer and will not hydrate
        // it, so the member list rides the shell (lurker#1292).
        if (!isFreshConnect) sendNames(ws, userId, conn.network.id, target);
        send(ws, shell);
        bufferCount += 1;
        continue;
      }
      const tSlice = Date.now();
      const slice = buildResumeSlice(userId, conn.network.id, target, ws.sinceId || 0);
      sliceMs += Date.now() - tSlice;
      const events = slice.events;
      for (const e of events) {
        if (e.id != null && e.id > maxSentId) maxSentId = e.id;
      }
      // A recent slice only; it is the whole up-arrow recall depth.
      const inputHistory = inputHistoryFields(userId, conn.network.id, target, INPUT_HISTORY_SLICE);
      // Speakers are not shipped on connect: listSpeakers per buffer dominated
      // snapshot cost. The 'history' latest reply seeds them on open, and omitting
      // the key leaves the client's map untouched.
      const tUnread = Date.now();
      const stateFields = bufferStateFields(userId, conn.network.id, target, precomputed);
      unreadMs += Date.now() - tUnread;
      // The client will not hydrate this buffer again, and the gap's join/part
      // rows are history, not membership, so the member list is sent (lurker#1292).
      sendNames(ws, userId, conn.network.id, target);
      send(ws, {
        kind: 'backlog',
        networkId: conn.network.id,
        target,
        events,
        // reset=true: `events` is a fresh latest slice and the client must replace
        // its buffer, not append (#205).
        reset: slice.reset,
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
    // Offline networks ship as shells (no message rows); the client hydrates on first open.
    for (const frame of buildOfflineBacklogFrames(userId, allTargets, offlineSplit)) {
      for (const e of frame.events as Array<{ id?: number | null }>) {
        if (e.id != null && e.id > maxSentId) maxSentId = e.id;
      }
      send(ws, frame);
      bufferCount += 1;
    }
    const offlineMs = Date.now() - tOffline;
    // A fresh connect shipped shells, so the cursor is pinned to the global max
    // handed to the client; otherwise a later re-snapshot on this socket would
    // gap-fill everything the shells skipped.
    ws.sinceId = Math.max(maxSentId, cursor);
    // Terminal frame (#635): lets a client tell "no such buffer" from "not yet
    // sent". `snapshot`'s per-network `channels` cannot: it is empty for offline
    // networks and read before auto-rejoin JOINs land, and an `open-buffer` probe
    // of an unknown channel is treated as a JOIN. Inside sendSnapshotInner so a throw mid-burst suppresses it: a
    // truncated snapshot proves nothing about the buffers it never reached.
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

  function handleClientMessage(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
    const userId = user.id;
    // Handlers trust msg.networkId, so ownership is checked once here.
    if (msg && msg.networkId !== undefined && msg.networkId !== null) {
      const networkId = Number(msg.networkId);
      if (!Number.isInteger(networkId) || !ownsNetwork(userId, networkId)) {
        send(ws, { kind: 'error', text: 'unknown network' });
        // Fail the message's ACK so the client stops waiting on it.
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
    // Paused accounts are read-only: reject anything that would touch IRC.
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
      case 'presence':
        onPresence(ws, user, msg);
        break;
      case 'send':
      case 'action':
        onSend(ws, user, msg);
        break;
      case 'notice':
        onNotice(ws, user, msg);
        break;
      case 'e2e':
        onE2e(ws, user, msg);
        break;
      case 'fish':
        onFish(ws, user, msg);
        break;
      case 'ctcp':
        onCtcp(ws, user, msg);
        break;
      case 'e2e-export':
      case 'e2e-import':
        onE2eExport(ws, user, msg);
        break;
      case 'join':
        onJoin(ws, user, msg);
        break;
      case 'open-buffer':
        onOpenBuffer(ws, user, msg);
        break;
      case 'part':
        onPart(ws, user, msg);
        break;
      case 'close-buffer':
        onCloseBuffer(ws, user, msg);
        break;
      case 'names':
        onNames(ws, user, msg);
        break;
      case 'ping':
        onPing(ws);
        break;
      case 'snapshot':
        // ws.sinceId is the highest id this socket has received, so a resync
        // is a gap-fill from there.
        sendSnapshot(ws, userId);
        break;
      case 'raw':
        onRaw(ws, user, msg);
        break;
      case 'save-login':
        onSaveLogin(ws, user, msg);
        break;
      case 'probe-presence':
        onProbePresence(ws, user, msg);
        break;
      case 'list-channels': {
        // Results land in the chanlist DB cache and are read via
        // `chanlist-search`. `chanlist-state` is echoed even when the refresh
        // is dropped as a duplicate.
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
      case 'chanlist-search':
        onChanlistSearch(ws, user, msg);
        break;
      case 'away':
      case 'back':
        onAway(ws, user, msg);
        break;
      case 'typing':
        onTyping(ws, user, msg);
        break;
      case 'mark-read':
        onMarkRead(ws, user, msg);
        break;
      case 'clear-buffer':
        onClearBuffer(ws, user, msg);
        break;
      case 'unclear-buffer':
        onUnclearBuffer(ws, user, msg);
        break;
      case 'mark-all-read':
        onMarkAllRead(ws, user);
        break;
      case 'input-history-add':
        onInputHistoryAdd(ws, user, msg);
        break;
      case 'draft-set':
        onDraftSet(ws, user, msg);
        break;
      case 'draft-clear':
        onDraftClear(ws, user, msg);
        break;
      case 'pin-buffer':
        onPinBuffer(ws, user, msg);
        break;
      case 'unpin-buffer':
        onUnpinBuffer(ws, user, msg);
        break;
      case 'favorite-buffer':
        onFavoriteBuffer(ws, user, msg);
        break;
      case 'create-category':
        onCreateCategory(ws, user, msg);
        break;
      case 'rename-category':
        onRenameCategory(ws, user, msg);
        break;
      case 'delete-category':
        onDeleteCategory(ws, user, msg);
        break;
      case 'reorder-categories':
        onReorderCategories(ws, user, msg);
        break;
      case 'set-category-collapsed':
        onSetCategoryCollapsed(ws, user, msg);
        break;
      case 'set-section-collapsed':
        onSetSectionCollapsed(ws, user, msg);
        break;
      case 'set-buffer-category':
        onSetBufferCategory(ws, user, msg);
        break;
      case 'reorder-category-buffers':
        onReorderCategoryBuffers(ws, user, msg);
        break;
      case 'unfavorite-buffer':
        onUnfavoriteBuffer(ws, user, msg);
        break;
      case 'set-buffer-number':
        onSetBufferNumber(ws, user, msg);
        break;
      case 'reorder-favorites':
        onReorderFavorites(ws, user, msg);
        break;
      case 'reorder-pins':
        onReorderPins(ws, user, msg);
        break;
      case 'set-nicklist-collapsed':
        onSetNicklistCollapsed(ws, user, msg);
        break;
      case 'set-network-collapsed':
        onSetNetworkCollapsed(ws, user, msg);
        break;
      case 'set-network-hide-muted':
        onSetNetworkHideMuted(ws, user, msg);
        break;
      case 'set-channel-notify-always':
        onSetChannelNotifyAlways(ws, user, msg);
        break;
      case 'set-buffer-retention':
        onSetBufferRetention(ws, user, msg);
        break;
      case 'get-mode-list':
      case 'set-channel-modes':
      case 'set-topic':
      case 'flush-send-queue':
        onGetModeList(ws, user, msg);
        break;
      case 'set-nick-note':
        onSetNickNote(ws, user, msg);
        break;
      case 'set-nick-metadata':
        onSetNickMetadata(ws, user, msg);
        break;
      case 'set-relay-bot':
        onSetRelayBot(ws, user, msg);
        break;
      case 'react':
        onReact(ws, user, msg);
        break;
      case 'redact':
        onRedact(ws, user, msg);
        break;
      case 'sync-reactions':
        onSyncReactions(ws, user, msg);
        break;
      case 'thread':
        onThread(ws, user, msg);
        break;
      case 'threads':
        onThreads(ws, user, msg);
        break;
      case 'thread-read':
        break;
      case 'set-bookmark':
        onSetBookmark(ws, user, msg);
        break;
      case 'unset-bookmark':
        onUnsetBookmark(ws, user, msg);
        break;
      case 'add-ignore':
        onAddIgnore(ws, user, msg);
        break;
      case 'remove-ignore':
        onRemoveIgnore(ws, user, msg);
        break;
      case 'history':
        onHistory(ws, user, msg);
        break;
      case 'search':
        onSearch(ws, user, msg);
        break;
      default:
        send(ws, { kind: 'error', text: `unknown message type: ${frameType(msg)}` });
    }
  }

  return wss;
}
