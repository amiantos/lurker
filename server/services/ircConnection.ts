// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import IRC, { ircLineParser } from 'irc-framework';
import type { Client as IrcClient, ConnectOptions } from 'irc-framework';
import {
  insertMessage,
  hasMessageForTarget,
  hasConversationForTarget,
  hasMessageWithMsgid,
  hasSameMessageWithMsgid,
  hasSameNoticeAnywhere,
  hasRecentMessageLike,
  hasRecentOwnNoticeKept,
  findNoticeByMsgid,
  maxMessageId,
  newestConversationTime,
  newestConversationTimes,
  findReplyParent,
  replyRootFor,
  redactMessage,
} from '../db/messages.js';
import { renameBuffer } from '../db/renameBuffer.js';
import type { RuleScopeMoves } from '../db/ruleScopeRename.js';
import { CHANNEL_RENAME_CAP } from '../../shared/channelRename.js';
import { refoldNetworkBuffers } from '../db/refoldBuffers.js';
import { normalizeCasemapping } from '../db/casemapping.js';
import {
  METADATA_CAP,
  METADATA_NUMERICS,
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
import { ownMetadataRefusal } from '../../shared/metadataKeys.js';
import { avatarClientUrl } from './avatarProxy.js';
import {
  clearNetworkMetadata,
  listNetworkMetadata,
  saveNetworkMetadata,
} from '../db/networkMetadata.js';
import type { Network } from '../db/networks.js';
import {
  isClosed as isBufferClosed,
  getBuffer,
  getState as getBufferState,
  ensureExists as ensureBufferExists,
  setAutojoin as setBufferAutojoin,
  isAutojoin as isBufferAutojoin,
  listAutojoinChannels,
  setChannelKey as setBufferChannelKey,
  deleteBuffer,
  listOpenDms,
  networkCasemapping,
  foldTarget,
  foldTargetFor,
  kindForTarget,
} from '../db/buffers.js';
import { unfavoriteBuffer, isFavoriteDmPeer } from '../db/favoriteBuffers.js';
import { uncategorizeBuffer } from '../db/categories.js';
import { resolveBufferIdByNetwork } from '../db/bufferResolve.js';
import { REDACTION_CAP } from '../../shared/redaction.js';
import { addReaction, findReactionParent, removeReaction } from '../db/reactions.js';
import { isValidReactionValue } from '../../shared/reactions.js';
import { REPLY_LINE_TYPES, replyMsgidFromTags } from '../../shared/replies.js';
import { noteThreadReply } from '../db/threadFollows.js';
import type { ReplyContext } from '../../shared/replies.js';
import { evaluateIgnores } from '../../shared/ignoreMatch.js';
import * as chanlistDb from '../db/chanlist.js';
import type { PeerPresence, PeerState } from '../db/peerPresence.js';
import {
  getPeerPresence,
  listPeerPresenceForNetwork,
  writePeerState,
  deletePeerPresence,
} from '../db/peerPresence.js';
import {
  listUserMetadataCache,
  writeUserMetadataCache,
  pruneUserMetadataCache,
  nickHasChatLines,
} from '../db/userMetadataCache.js';
import type { CachedUserMetadata } from '../db/userMetadataCache.js';
import highlightRulesService from './highlightRulesService.js';
import ignoreRulesService from './ignoreRulesService.js';
import connectScheduler from './connectScheduler.js';
import restoreGate from './restoreGate.js';
import type { RestoreSlot } from './restoreGate.js';
import { envInt as reconnectEnvInt } from '../utils/envInt.js';
import { decideStamp } from './insertDecisions.js';
import * as systemLog from './systemLog.js';
import {
  cachedSetting,
  changedSettings,
  effectiveSetting,
  effectiveSettings,
} from './settingsService.js';
import { APP_NAME, APP_VERSION } from '../utils/userAgent.js';
import { findUserById } from '../db/users.js';
import { isNodeMode } from '../utils/edition.js';
import { deriveIdent } from '../../shared/ident.js';
import { validateClientCertPair, isClientCertProblem } from '../utils/clientCert.js';
import { getNetwork, networkProxy, setNetworkUserModes, updateNetwork } from '../db/networks.js';
import { getEngineMark, pruneEngineMarks, storeUnderMark } from '../db/engineMarks.js';
import { isProxyProblem } from '../../shared/proxy.js';
import type { ProxyConfig } from '../../shared/proxy.js';
import { mayUseProxy } from './networkPolicy.js';
import { ProxyTransport } from './proxyTransport.js';
import { MonitorList } from './monitorList.js';
import type { MonitorHolder, MonitorSync } from './monitorList.js';
import { ReplyRouter, listModeNumerics } from './replyRouter.js';
import { servicesLoginFromMessage, servicesLoginFromRaw } from './servicesLogin.js';
import type { ServicesLogin } from './servicesLogin.js';
import { CommandIssuers, isErrorNumeric } from './commandIssuers.js';
import { ChathistoryBackfill } from './chathistoryBackfill.js';
import type { Asker, QueryEnd, ReplyOwner } from './replyRouter.js';
import { ModeListCollector } from './modeList.js';
import type { ModeListResult } from './modeList.js';
import { classifyModeChange, modeLetter } from '../../shared/modes.js';
import { parseModeSpec, sortByRank } from '../../shared/channelModes.js';
import { unixSecondsToIso } from '../utils/unixTime.js';
import { wallClockStamp } from '../utils/timeZone.js';
import type { ModeSpec } from '../../shared/channelModes.js';
import type { ModeChange } from '../../shared/modes.js';
import { registerIdent, unregisterIdent, isIdentConfigured } from './identd.js';
import { EngineLink, engineConfigured, engineConnectionId } from './engineLink.js';
import {
  ENGINE_CLOSE,
  EngineTransport,
  engineCloseCode,
  swallowedWhileRestoring,
} from './engineTransport.js';
import type { EnginePhase, EnginePhaseInfo } from './engineTransport.js';
import {
  reattachAbandoned,
  reattachGap,
  reattachLive,
  reattachStarted,
} from './engineReattachLog.js';
import type { Reattach } from './engineReattachLog.js';
import {
  MESSAGE_MAX_BYTES,
  hasInteriorNewline,
  partitionMultiline,
  reassembleMultiline,
  splitAction,
  splitSay,
} from './messageSplit.js';
import { DEFAULT_HOSTLEN, MAX_HOSTLEN, textBudget } from '../../shared/wireBudget.js';
import type { MultilineLimits, MultilineWireMessage } from './messageSplit.js';
import { e2eManager } from './e2e/manager.js';
import { cleartextE2eLeak } from './e2e/rawGuard.js';
import type { UserNotice } from './e2e/manager.js';
import { contextKey, isChannelContext } from './e2e/context.js';
import { CTCP_TAG, WIRE_PREFIX } from './e2e/constants.js';
import { parseHandshake } from './e2e/handshake.js';
import { e2eDbg } from './e2e/debug.js';
import fishManager from './fish/manager.js';
import { parseDh1080 } from './fish/dh1080.js';
import { RateLimiter } from './e2e/rateLimiter.js';
import { SendPacer } from './sendPacer.js';
import { installStallAwarePingTimeout, STALL_LATE_MS } from './stallAwarePingTimeout.js';
import type { Line, SendPriority, WriteOptions } from './sendPacer.js';
import type { LineHooks } from './ircManager.js';
import { planChannelRejoins } from './channelRejoins.js';
import {
  buildCtcpReply,
  CTCP_ANSWER_SETTINGS,
  CTCP_SOURCE,
  ctcpAnsweredBySettings,
  ctcpInText,
  enabledCtcpTypes,
  formatCtcpForwardedLine,
  formatCtcpReplyLine,
  formatCtcpRequestLine,
  formatCtcpTime,
  isAnswerableCtcp,
  parseCtcp,
  type CtcpAnswerer,
  type CtcpReplyConfig,
} from './ctcp.js';
import { attachedIrcClients } from './attachedIrcClients.js';
import fs from 'fs';
import path from 'path';
import net from 'net';
import {
  buildDccAccept,
  buildDccResume,
  buildDccChat,
  buildDccChatPassive,
  buildDccChatReverse,
  buildDccSend,
  buildDccSendPassive,
  buildDccSendReply,
  crc32Hex,
  crc32OfFile,
  dccWireFilename,
  encodeDccAddress,
  formatBytes,
  formatDccOfferLine,
  isBlockedDccHost,
  parseCrcFromFilename,
  parseDcc,
  parseDccChatLine,
  parseDccRejectSend,
  PASSIVE_DCC_FAKE_HOST,
} from './dcc.js';
import type { DccAccept, DccChat as DccChatOffer, DccParse, DccResume, DccSend } from './dcc.js';
import {
  dccActiveListenAvailable,
  dccAllowPrivateHosts,
  dccChatEnabledForUser,
  dccReceiveEnabledForUser,
  dccSendEnabledForUser,
  dccExternalHost,
  dccMaxFileBytes,
} from './dccConfig.js';
import { dccFileBytes, resolveDccDestination } from './dccPaths.js';
import { hasFreeSpaceFor } from '../utils/diskSpace.js';
import { getDccStorageLimit } from '../db/dccStorageLimits.js';
import { DccChat } from './dccChat.js';
import {
  DccListenerClosedError,
  DccListenerTimeoutError,
  openDccListener,
  type DccListenHandle,
} from './dccListener.js';
import { describeDccTls, dialDccPeer } from './dccTls.js';
import {
  dccChatHostFor,
  dccChatKey,
  registerDccChatHost,
  unregisterDccChatHost,
} from './dccChatSessions.js';
import { DccReceiver } from './dccReceiver.js';
import { DccSender } from './dccSender.js';
import type { DccFile } from '../db/dccFiles.js';
import {
  type DccTransferRow,
  DCC_ACTIVE_STATES,
  markDccCancelled,
  dccPathClaimed,
  dccUsageBytes,
  findArmedRequest,
  findResumableTransfer,
  type DccCrcStatus,
  getDccTransfer,
  insertDccSend,
  insertDccTransfer,
  markDccCompleted,
  markDccFailed,
  markDccReceiving,
  markDccSending,
  updateDccReceivedBytes,
  updateDccTransferState,
  ackXdccRequests,
  deleteQueuedXdcc,
  enqueueXdccPacks,
  listXdccQueue,
  markXdccRequested,
  nextXdccRequests,
  removeXdccPacks,
  requeueXdccPack,
  requeueXdccRequests,
  xdccQueueOpen,
} from '../db/dccTransfers.js';
import {
  describePacks,
  isXdccRefusal,
  xdccPlaceholderName,
  xdccTrigger,
} from '../../shared/xdcc.js';
import {
  getChannelConfig as getE2eChannelConfig,
  listChannelConfigs as listE2eChannelConfigs,
} from '../db/e2e.js';
import type { ChannelMode } from '../db/e2e.js';
import { randomBytes } from 'node:crypto';
import {
  isChannelTarget,
  channelReadings,
  isDccChatTarget,
  isSinglePeerTarget,
  CHANNEL_PREFIX_CLASS,
  DCC_CHAT_PREFIX,
} from '../../shared/channels.js';

// Optional source address for outbound IRC connections (LURKER_OUTGOING_ADDR),
// passed to irc-framework as `outgoing_addr` → the socket's localAddress. Lets a
// multi-homed host choose which local IP (and therefore which identd) a
// connection originates from. Unset = kernel default source. Mirrors the
// identdBindHost() helper in identd.ts.
export function outgoingAddr(): string | undefined {
  const addr = (process.env.LURKER_OUTGOING_ADDR || '').trim();
  return addr || undefined;
}

// Shown to peers as the QUIT reason on a clean disconnect. Most IRC clients
// surface this in JOIN/PART messages, so it doubles as a Lurker
// announcement — gives operators a quick read on what client + version is
// being used. Per-disconnect overrides (network removal, no-nick failure,
// etc.) pass their own reason and bypass this default.
const DEFAULT_QUIT_MESSAGE = `Lurker ${APP_VERSION} https://lurker.chat`;

/**
 * The manager's policy check, asked before an auto-reconnect opens a socket (#616).
 *
 * Auto-reconnect used to call connect() directly, which walked straight past the
 * two gates every OTHER connect path clears in ircManager.startNetwork: the
 * paused-account check (the linchpin billing hooks into) and the instance network
 * lockdown (#298). It wasn't actively exploitable — suspendUser happens to
 * disconnect() first, which cancels the pending backoff — but that is a
 * coincidence of ordering, not a guarantee, and any future pause path that
 * forgot to disconnect a live connection would have let a transient drop
 * resurrect a connection policy forbids.
 *
 * A callback rather than a manager back-reference: the connection needs to ASK
 * the policy question, not gain the ability to start networks.
 */
export type ReconnectGate = () => { ok: true } | { ok: false; reason: string };

// How many SASL rejections in a row, with no successful registration in
// between, before auto-reconnect gives up (#617).
//
// A COUNT rather than a timer. The obvious discriminator — "did the socket die
// right after the rejection?" — can't actually separate the two cases it needs
// to: #617's scenario (optional SASL, registration stalls, socket times out
// minutes later) and a required-SASL server that holds the socket open and lets
// it time out are the same shape on the wire, so any wall-clock window
// misclassifies one of them. Worse, a window that decides "transient" reproduces
// its own timing on the next attempt, so it re-decides "transient" forever —
// an unbounded failed-login ladder, which is precisely what the give-up flag
// exists to prevent.
//
// A streak has no such failure mode. On an optional-SASL network the retry
// registers unauthenticated and 'registered' resets the count, so #617's
// transient drop recovers; on a network that genuinely refuses the credentials
// nothing ever registers and the count runs out. Worst case is a bounded 3
// attempts spread over the backoff ladder, which is not a hammer.
const MAX_CONSECUTIVE_SASL_FAILURES = 3;

/** How a connection judges a silent server. Mutated by tests only, so one can
 *  stall the loop past the timeout without waiting minutes for it.
 *  - timeoutS: seconds of silence before giving up on the connection (#1146):
 *    irssi's and WeeChat's 5 minutes.
 *  - intervalS: irc-framework's own keepalive PING, its default. With timeoutS
 *    it also sizes the socket's idle timeout, which bounds the dial.
 *  - probeMs: how long the PING sent at the timeout has to get a line back
 *    before the connection QUITs (#1074, stallAwarePingTimeout.ts). */
export const ircPingTiming = { timeoutS: 300, intervalS: 30, probeMs: 30_000 };

/** How long a QUIT may take to go out before the socket is closed anyway: a
 *  dead route with a full send buffer never finishes it. */
const QUIT_GRACE_MS = 10_000;

// The IRC socket under a Client's net.js transport (a proxied one included,
// proxyTransport.ts). Null in engine mode: that transport's `socket` is the
// engine's id for the socket, a string.
function netSocketOf(client: IrcClient): net.Socket | null {
  const socket = (client as unknown as { connection?: { transport?: { socket?: unknown } } })
    .connection?.transport?.socket;
  return socket instanceof net.Socket ? socket : null;
}

// Replies to the state requests a restore makes for each channel (MODE → 324
// (+329), TOPIC → 331 or 332 (+333)). A real join is volunteered these; a
// synthesised one has to ask, and the server-buffer renderer would print each
// answer as a line of history on every app restart. Kept quiet per channel for a
// short window after the restore — see RESTORE_QUIET_MS.
const RESTORE_QUIET_NUMERICS = new Set(['221', '324', '329', '331', '332', '333']);
// LURKER_RESTORE_QUIET_MS overrides it, read per restore, so a test can show
// what the restore's own replies do without it.
const RESTORE_QUIET_MS = 10_000;
// The per-channel state requests after a restore go out one channel at a time,
// and the next channel waits for this one's replies (drainRestoreQueue). This
// deadline is the fallback for a reply that never comes — a server that skips
// a numeric, or a channel the engine still counts us in and the server does
// not — so one silent channel costs one wait, not the whole restore.
// LURKER_RESTORE_STEP_DEADLINE_MS overrides it, read per step, so a test of the
// fallback does not have to sit through it.
const RESTORE_STEP_DEADLINE_MS = 10_000;
// How long a step may hold its restoreGate slot while its requests wait their
// turn in the queue (#1149). The deadline above counts from the last request
// going; behind a long paste that is later than now, and the slot, shared by
// every connection in the process, must come back regardless. Past this the
// slot is given back — but the walk waits for the requests to go before it
// asks the next channel. ⚠ Not "moves on": its lines are unpaced (rawQuiet),
// so a walk that queued channel after channel behind one paste would send
// them all in one burst the moment the paste cleared, with no reply between
// them to pace it — past solanum's 20-line receive queue at seven channels.
const RESTORE_STEP_SLOT_CAP_MS = 60_000;
// The terminal reply of each request a restore step makes. Indexed by an
// arbitrary numeric, so the value is `| undefined` — that is what makes the
// `if (!reply) return` guard in noteRestoreReply type-honest for the numerics
// that are not in the map (e.g. the 329 that follows 324).
type RestoreReply = 'names' | 'topic' | 'mode';
const RESTORE_REPLY_OF: Record<string, RestoreReply | undefined> = {
  '366': 'names', // RPL_ENDOFNAMES
  '331': 'topic', // RPL_NOTOPIC
  '332': 'topic', // RPL_TOPIC
  '324': 'mode', // RPL_CHANNELMODEIS
};
// On a restore, a channel with MORE than this many members does not get the
// eager away-sync WHO (see the 'userlist' handler). That WHO's reply is one
// verbose 352 line PER MEMBER — the heaviest thing a restore does, and what a
// big-channel reconnect turns into an [event-loop] stall — while NAMES packs
// many nicks per 353 line. In a channel this large per-member away dots matter
// least, and away-notify keeps active members' state live regardless; the only
// loss is that a member who was silently away before the reconnect reads as
// present until they next move. Read live (LURKER_RESTORE_WHO_MAX_MEMBERS; 0
// disables the restore WHO entirely). NOT a functional cap — a user /who and
// every fresh interactive join still WHO in full; this only trims the eager
// sync on the reconnect burst.
const RESTORE_WHO_MAX_MEMBERS = 500;
// How long a link-loss re-attach waits for the engine to say what it holds
// before treating the session as gone and taking the ordinary reconnect ladder.
const ENGINE_REATTACH_WAIT_MS = 10_000;
// System-buffer line for a shutdown detach, in place of "Disconnected" — which
// is exactly what did not happen.
const DETACHED_LOG = 'Detached — the engine is keeping this connection open for the next start';

// How long a passive DCC chat offer waits for the peer to reply with a port
// before we stop expecting one. Matches the listener's own default so the two
// halves of an offer time out together.
const PASSIVE_DCC_TIMEOUT_MS = 120_000;

// Bound the dial to a peer's advertised address so an unreachable one fails
// promptly instead of hanging until the OS SYN timeout (~1-2 minutes).
const DCC_CHAT_CONNECT_TIMEOUT_MS = 15_000;
// How long an offered chat's listener waits for the peer, from when the offer
// has gone out.
const DCC_CHAT_LISTEN_WAIT_MS = 120_000;

// How long an unsolicited inbound chat offer stays acceptable. Generous, because
// the cost of a stale one is only a dial that fails — but not unbounded, so a
// drive-by offer doesn't sit accepted-able forever.
const INBOUND_DCC_CHAT_OFFER_TTL_MS = 10 * 60_000;

// Matches the rate limiter's own backoff, so the user is told once per period
// rather than once per dropped offer.
const DCC_FLOOD_WARN_GAP_MS = 5 * 60_000;

// How long a file we offer waits for the peer to take it (#1086): irssi's
// dcc_timeout (dcc.c:576). Expiring ends the offer, not the file.
const DCC_SEND_OFFER_TTL_MS = 5 * 60_000;
// How long we listen for the sender of a passive offer to connect once we've
// answered it (#1145). A sender still waiting connects as soon as it reads the
// answer, and one that gave up never will, so this only covers a slow link.
// Its port is out of a small range meanwhile.
const PASSIVE_DCC_RECEIVE_WAIT_MS = 2 * 60_000;
// How long a sender waits for our answer: KVIrc and HexDroid 120 s, HexChat
// 180 s, irssi and halloy 5 min. Past the longest, an offer isn't answered: it
// would reach irssi and HexDroid as a new offer from us (dcc-get.c:513,
// IrcViewModel.kt:7506). Inside it, a sender that gave up sooner gets the same.
const PASSIVE_DCC_OFFER_MAX_AGE_MS = 5 * 60_000;
// How long a bot has to answer an XDCC request before it counts as no
// response (#1085). Any answer at all ends the wait: iroffer says "Sending
// you pack" or puts you in its queue at once. xget waits 25 s, xdcc-dl 120 s.
const XDCC_NO_REPLY_MS = 2 * 60_000;
// How long a bot that answered a request has to send its offer. A busy bot's
// queue can run for hours; past this the request fails, which frees the
// queue behind it and ends the auto-accept (a bot that left, or answered
// with something we didn't read as a refusal).
const XDCC_ACKED_TTL_MS = 12 * 3_600_000;

// How long a passive offer that ended unanswered is remembered, so a late
// answer to it is recognised (see endedPassiveSends).
const ENDED_PASSIVE_SEND_MEMORY_MS = 60 * 60_000;

// A file we've offered and the peer hasn't connected for yet (#1086).
// A RESUME out to a sender, awaiting its ACCEPT. `timer` runs from when the
// RESUME went out, null while it waits in the queue.
interface PendingResume {
  transferId: number;
  nick: string;
  offer: DccSend;
  destPath: string;
  startOffset: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface DccSendOffer {
  transferId: number;
  nick: string;
  filePath: string;
  /** The file's name, for status lines. */
  name: string;
  /** The name as the offer carried it (dccWireFilename). */
  wireName: string;
  size: number;
  /** Set for a passive offer: the token the receiver's reply carries. */
  token: number | null;
  /** An SSEND (#1157): the socket, dialled or accepted, is wrapped in TLS. */
  secure: boolean;
  /** An active offer's listener, once bound, and its port (0 until then, and
   *  for a passive offer). */
  listener: DccListenHandle | null;
  port: number;
  /** Where the peer asked to resume from (DCC RESUME), 0 for the whole file. */
  resumeAt: number;
  /** A passive offer's dial to the receiver's reply, while it connects. */
  dial: net.Socket | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const NON_PERSISTED_TYPES = new Set([
  'state',
  'names',
  'channel-joined',
  'channel-parted',
  'typing',
  'away-state',
  'channel-modes',
  'lag',
  'send-queue',
  // A message of the user's held in the send queue, and its end (#1326).
  'send-pending',
  'send-pending-done',
  'peer-presence',
  // RPE2E status lines are transient echoes (like /help output), surfaced via
  // publishEphemeral — never write them to history (#382).
  'e2e',
  // CTCP request/reply notices are transient status, surfaced via
  // publishEphemeral — never persisted (#263).
  'ctcp',
  // Incremental nicklist patch (host/account). Like 'names' it describes
  // current membership state, not history — a replayed one would be wrong.
  'member-update',
  // IRCv3 metadata (#607): a nick's or a channel's current record, whole.
  // State, like member-update; the snapshot carries it for a fresh client.
  'user-metadata',
  'channel-metadata',
  // A tracked DM peer's services account, as it stands (#646). State too.
  'peer-account',
  // Our own user modes, whole, as the snapshot also carries them. Stored, it
  // was a row with no text: a blank line in the server buffer after every
  // connect and every engine re-attach (#1518).
  'usermode',
]);

// Diagnostic: a single synchronous IRC-event handler (NAMES/WHO member-list
// rebuild + serialize + fan-out) slower than this is logged. On a reconnect the
// server replays NAMES/WHO for every auto-rejoined channel; on big channels each
// is O(members), and the burst is what shows up as an [event-loop] stall with no
// [wsHub] snapshot line. Console-only. Env-tunable / 0 disables.
const IRC_HANDLER_WARN_MS = (() => {
  const raw = Number(process.env.LURKER_IRC_HANDLER_WARN_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 50;
})();

// Forget an outbound CTCP request we never got a reply to after a minute, so the
// routing map can't grow unbounded.
const CTCP_OUTSTANDING_TTL_MS = 60_000;
// Cap distinct outstanding (nick,type) keys; evict the oldest when exceeded.
const CTCP_OUTSTANDING_MAX_KEYS = 200;

// How recently the user must have sent a real message to a target for a send
// rejection (404/477/531) to be attributed to that message and surfaced inline.
// Beyond this window the bounce is treated as an automated TAGMSG/typing reply
// and swallowed. Generous — IRC error numerics come back in well under a second.
const SEND_REJECTION_ATTRIBUTION_MS = 15000;

// The least time between two typing notifications to one target (#1301). The
// typing spec's rule ("any typing notification is not sent within 3 seconds of
// another one for a given target"), and WeeChat's (irc-typing.c).
export const TYPING_MIN_GAP_MS = 3000;
// How long a target's record is kept with nothing owed and nothing said. Past
// it nobody still shows us typing (the spec drops an `active` after 6 s and a
// `paused` after 30 s), so a `done` would have no news and the gap is long over.
export const TYPING_FORGET_MS = 30_000;
export const TYPING_STATES: ReadonlySet<string> = new Set(['active', 'paused', 'done']);

/** What we have told one target about our typing, and what we still owe it. */
interface TypingOut {
  target: string;
  /** The newest state a client reported and no line has carried yet. */
  wanted: string | null;
  /** The target was last told `active` or `paused`: a `done` has news for it. */
  told: boolean;
  /** When the last notification went, on the send queue's (monotonic) clock. */
  sentAt: number;
  /** Waiting out the gap. */
  gapTimer: ReturnType<typeof setTimeout> | null;
  /** Nothing owed: the record goes when this fires. */
  forgetTimer: ReturnType<typeof setTimeout> | null;
  /** A notification is in the send queue; it carries `wanted` as it goes. */
  queued: boolean;
  /** The state that queued notification was made with, once it has been
   *  made; null again when a message of ours overtook it. */
  sending: string | null;
}

// ---------------------------------------------------------------------------
// Auto-reconnect policy (see IrcConnection.scheduleReconnectIfWarranted)
// ---------------------------------------------------------------------------
// We own the reconnect policy rather than irc-framework's built-in, which only
// retries a connection that was healthy for >5s AND died cleanly, ~3 times —
// so an initial-connect failure, a registration timeout, or a sustained outage
// each got zero or near-zero retries and left the user silently offline until a
// manual reconnect (#236's connectScheduler comment flagged exactly this gap).
// The policy here: retry indefinitely with exponential backoff for ANY drop,
// EXCEPT a confidently-classified terminal reason (a detected ban or a hard SASL
// auth failure), where retrying can't help and hammering an actively-rejecting
// server is antisocial — those stop and require a manual reconnect.

// First-retry delay; each subsequent attempt doubles up to the cap.
const RECONNECT_BASE_MS = reconnectEnvInt('LURKER_RECONNECT_BASE_MS', 2000);
// Ceiling on the backoff interval — a long outage keeps retrying at this cadence
// forever rather than giving up (5 min mirrors irc-framework's own max_wait).
const RECONNECT_MAX_MS = reconnectEnvInt('LURKER_RECONNECT_MAX_MS', 300_000);
// Random extra wait added to each backoff so a fleet-wide outage recovery doesn't
// reconverge every connection on the same instant (the connectScheduler spaces
// same-host launches on top of this, but the jitter de-syncs the herd first).
const RECONNECT_JITTER_MS = reconnectEnvInt('LURKER_RECONNECT_JITTER_MS', 3000);

// Floor for the computed backoff. reconnectEnvInt accepts 0 (a legit "disable
// jitter" value), so a misconfigured base of 0 with jitter off would otherwise
// yield a 0ms delay — a tight reconnect loop that hammers the server and spins
// the event loop. 1s is also the smallest interval the "Reconnecting in Ns"
// notice can honestly display (it rounds to whole seconds, min 1).
const RECONNECT_MIN_MS = 1000;

// Exponential backoff for the Nth reconnect attempt (0-indexed): base·2^n,
// capped, plus jitter, then floored. attempt is clamped so 2^n can't overflow on
// a very long outage — past the cap the doubling is moot anyway.
function reconnectBackoffMs(attempt: number): number {
  const capped = Math.min(attempt, 20);
  const grown = RECONNECT_BASE_MS * Math.pow(2, capped);
  const jitter = RECONNECT_JITTER_MS > 0 ? Math.floor(Math.random() * RECONNECT_JITTER_MS) : 0;
  return Math.max(RECONNECT_MIN_MS, Math.min(grown, RECONNECT_MAX_MS) + jitter);
}

// Conservative, high-confidence match for a server disconnect that won't heal on
// retry: an oper/server ban (K/G/Z/D-line) or an explicit "you are banned". Kept
// narrow on purpose — anything NOT matched here (timeouts, refused, TLS blips,
// netsplits, generic drops) is treated as transient and retried forever. The
// text is the trailing param of a server ERROR / "Closing Link" line. Channel-
// scoped bans (474 ERR_BANNEDFROMCHAN) never reach this — they carry a channel
// and are routed inline, not treated as a connection-terminal event.
function classifyServerBan(reason: string | undefined): string | null {
  if (!reason) return null;
  if (/\b[kgzd][-\s]?lined?\b/i.test(reason)) return reason;
  if (/\byou(?:'re| are)\s+banned\b/i.test(reason)) return reason;
  if (/\bbanned\s+from\s+(?:this\s+)?(?:server|network)\b/i.test(reason)) return reason;
  return null;
}

// SASL failure reasons that mean the credentials themselves are wrong or the
// account is locked — a retry with the same stored password is pointless. Other
// SASL reasons (unsupported_mechanism, capability_missing) are server/config
// mismatches that also won't self-heal, so they're terminal too; only a clean
// abort is left to the normal transient path. irc-framework's reasons:
// fail | nick_locked | unsupported_mechanism | capability_missing | too_long | aborted.
function isTerminalSaslFailure(reason: string | undefined): boolean {
  return reason != null && reason !== 'aborted';
}

// ---------------------------------------------------------------------------
// Internal shapes
// ---------------------------------------------------------------------------

interface ChannelMember {
  nick: string;
  modes: string[];
  away: boolean;
  user: string | null;
  host: string | null;
  // Services account, from extended-join / account-notify. Three states:
  // a string = logged in as that account; null = server told us they're logged
  // out (the `*` sentinel); undefined = we never learned (no cap, or they were
  // already here when we joined — NAMES carries no account). Unknown and
  // logged-out both render as nothing today, but keeping them distinct is what
  // lets a future WHOX backfill (#508 follow-up) write a correct merge rule
  // instead of clobbering fresher data — see irssi's nickrec->account guard.
  account?: string | null;
}

interface ChannelState {
  name: string;
  topic: string | null;
  // Who set the topic and when (ISO), from 333 or a live TOPIC. Null until the
  // server says; 332 clears them because the 333 behind it restates both.
  topicSetBy: string | null;
  topicSetAt: string | null;
  members: Map<string, ChannelMember>;
  modes: Set<string>;
  // Values of the set param modes (`l` → '50'), keyed by letter. NEVER `k`:
  // the key lives encrypted in buffers.key, so channel state (snapshot,
  // channel-modes) never carries it (#727). The MODE row that set it does
  // show it, as every IRC client does to everyone in the channel.
  modeParams: Map<string, string>;
  // IRCv3 metadata set on the channel itself (#607): display-name, avatar.
  metadata: MetadataRecord;
  // Channel creation time (ISO), from 329.
  createdAt: string | null;
}

// irc-framework hands us `{mode, param}`; we add `kind` before publishing (see
// the `mode` handler), so the stored row carries the classification the clients
// can't compute for themselves.
type ModeEntry = ModeChange;

interface AwayState {
  active: boolean;
  message: string | null;
  since: string | null;
  autoSet: boolean;
  backAt: string | null;
}

// Events emitted internally toward wsHub. The shape is open-ended because
// different event types carry very different fields. We keep `type` and the
// common fields typed; the rest is spread dynamically.
/** What a caller wants to know about one line it sends (#1149): that it
 *  went, or that it was dropped with its socket. */
export interface SendHooks {
  onSent?: () => void;
  /**
   * `why`: the reason when Lurker itself decided not to send it (taken back
   * from the queue, #1322); none when it went with its socket.
   */
  onDropped?: (why?: string) => void;
  /**
   * Publishes the sender's own row, where no echo will (#1326). Run when the
   * line goes, so a message held in the send queue is not stored as sent
   * while it waits.
   */
  row?: () => void;
}

// How long a message that has gone stays pending for its echo's row.
export const PENDING_ECHO_WAIT_MS = 3000;

/** A message of the user's waiting in the send queue (#1326). */
export interface PendingSend {
  id: string;
  target: string;
  kind: 'privmsg' | 'action' | 'notice';
  text: string;
  /** When the user sent it (ISO 8601). */
  at: string;
}

interface IrcEvent {
  type: string;
  target?: string;
  // Server-buffer notability (#470). Pass false on Lurker's own status notices
  // so they render but don't mark the server buffer unread; omitted = notable.
  notable?: boolean;
  [key: string]: unknown;
}

// Our own notice to a nick as the server buffer's row (chat.notice_buffer,
// #1174): where it goes, what it says, and the line as it was sent.
export interface MovedNotice {
  target: string;
  text: string;
  sentTo: { target: string; text: string };
  notable: false;
}

// Enriched event with server-stamped fields added by publish().
interface EnrichedEvent extends IrcEvent {
  userId: number;
  networkId: number;
  time: string;
  id?: number | bigint;
  /** buffers(id) the persisted row landed in — the wire's stable buffer key. */
  bufferId?: number;
  alt?: boolean;
  matched?: boolean;
  matchedRuleId?: number | null;
  // Hide-level ignore verdict, stamped at persist time. Callers that surface a
  // secondary copy of the event (e.g. the closed-buffer NOTICE mirror) read this
  // so they don't leak an ignored sender's text past the ignore filter (#439).
  fromIgnored?: boolean;
}

// ---------------------------------------------------------------------------
// Module-level helpers
// ---------------------------------------------------------------------------

// "Is this target a nick we could address on the wire?" — NOT merely "is it not
// a channel". Two shapes are buffers without being IRC targets: the `:server:`
// console, and a `=nick` DCC chat.
//
// ⚠⚠ Every caller of this is a place that would otherwise put the target into an
// IRC command: say/action/notice mark a DM peer from it, probePresence feeds it
// to MONITOR, sendTyping puts it in a TAGMSG. Adding a shape here is how a new
// pseudo-target stays off the wire.
function isDmTargetName(target: string | undefined | null): boolean {
  if (!target) return false;
  return !isChannelTarget(target) && !target.startsWith(':server:') && !isDccChatTarget(target);
}

// Persisted timestamps prefer IRCv3 server-time (#450): irc-framework parses
// the @time= tag into an epoch-ms NUMBER on the raw event; handlers thread it
// through as `time` and this normalizes to canonical ISO-Z. Only that form may
// ever be stored — loadHistoryWindow / listBuffersForNetwork compare the TEXT
// column lexicographically, so a raw number (or an offset-timezone string)
// would corrupt window selection and buffer ordering. Missing/unparseable
// falls back to receive time. Far-FUTURE stamps also fall back (a skewed
// server must not pin MAX(time) buffer ordering); far-past stamps are kept —
// that's legitimate bouncer/ZNC replay. References mostly trust the tag
// as-is; the clamp is a deliberate Lurker deviation and degrades gracefully
// (a wholly-skewed server just gets receive time, i.e. pre-#450 behavior).
const MAX_FUTURE_TIME_SKEW_MS = 2 * 60_000;

// Echo-correlation bounds for sentCiphertext (see noteSentCiphertext): 30s
// mirrors the bouncer's pendingEcho prune window — an echo slower than that
// is pathological — and the cap bounds a hostile/broken flood.
const SENT_CIPHERTEXT_TTL_MS = 30_000;
const SENT_CIPHERTEXT_MAX = 500;
// The largest |ms| a Date can hold (ECMA-262 §21.4.1.1).
const MAX_DATE_MS = 8.64e15;

function normalizeEventTime(t: unknown): string {
  let ms: number | undefined;
  if (typeof t === 'number' && Number.isFinite(t)) ms = t;
  else if (typeof t === 'string' && t) {
    const parsed = Date.parse(t);
    if (Number.isFinite(parsed)) ms = parsed;
  }
  // Past ±8.64e15 ms toISOString() throws, and every event passes through here.
  // irc-framework can't hand us one (its times come from Date.parse / new Date),
  // but a throw in an IRC handler ends the process, so it isn't worth trusting.
  if (ms === undefined || Math.abs(ms) > MAX_DATE_MS || ms - Date.now() > MAX_FUTURE_TIME_SKEW_MS) {
    return new Date().toISOString();
  }
  return new Date(ms).toISOString();
}

function batchTypeOf(event: Record<string, unknown>): string | undefined {
  return (event.batch as { type?: string } | undefined)?.type;
}

// A history replay batch: a CHATHISTORY page, asked for by the gap-fill
// (#1283) or pushed at JOIN by a network that replays unasked, or ZNC's
// playback at attach.
function isHistoryReplayBatch(batchType: string | undefined): boolean {
  return (
    batchType === 'chathistory' ||
    batchType === 'draft/chathistory' ||
    batchType === 'znc.in/playback'
  );
}

function extractExtras(event: IrcEvent): Record<string, unknown> | null {
  let extras: Record<string, unknown> | null = null;
  switch (event.type) {
    case 'kick':
      // `selfKicked` is persisted alongside the kicked nick so a backlog row
      // carries the same shape the live frame did. It records that the kick
      // was of US at the time, which no later nick comparison can recover.
      extras = { kicked: event.kicked, selfKicked: event.selfKicked };
      break;
    case 'invite':
      // The invited nick — `nick` (the standard actor column) holds the
      // inviter. Persisted so the "X invited Y" channel line round-trips (#261).
      extras = { invited: event.invited };
      break;
    case 'nick':
      extras = { newNick: event.newNick };
      break;
    case 'mode':
      extras = { modes: event.modes };
      break;
    case 'chghost':
      // Without this the new mask survives the live fan-out but vanishes from
      // backlog, so the line reads "X changed host to @" after a reload.
      extras = { newIdent: event.newIdent, newHost: event.newHost };
      break;
    case 'join':
      // extended-join account, so the join line still shows it after a reload
      // (#508). Absent on networks without the cap and for logged-out users.
      if (event.account) extras = { account: event.account };
      break;
  }
  // A notice of ours kept in the server buffer (chat.notice_buffer, #1174):
  // the line as sent stays with the row, since the buffer does not say who it
  // was for (sentToOf).
  if (event.type === 'notice' && event.sentTo) extras = { sentTo: event.sentTo };
  // A line sent to a rank of the channel alone (`@#chan`, #1408): which.
  if (event.statusmsg) extras = { ...extras, statusmsg: event.statusmsg };
  // A line sent to us alone that is shown in a channel (+channel-context,
  // #1614): the channel never saw it.
  if (event.private) extras = { ...extras, private: true };
  // RPE2E: persist the lock flag for message/action/notice so the indicator
  // survives a reload and reaches late-attaching clients (round-trips through the
  // `extra` JSON column → rowToEvent's Object.assign).
  if (event.e2e) extras = { ...extras, e2e: true };
  // FiSH (#1607), the same way: the line was read with the buffer's key, could
  // not be, or came in the clear to a buffer that has one.
  if (event.fish) extras = { ...extras, fish: true };
  if (event.fishFailed) extras = { ...extras, fishFailed: true };
  if (event.fishPlain) extras = { ...extras, fishPlain: true };
  return extras;
}

// The peer's server-stamped `ident@host` — the stable identity RPE2E keys
// sessions/peers by (never the nick, which a peer can change at will). Returns
// null when the event lacks an ident/host (server messages), in which case the
// peer can't be matched to a keyring session.
function buildE2eHandle(event: Record<string, unknown>): string | null {
  const ident = ((event.ident as string) || '').trim();
  const host = ((event.hostname as string) || '').trim();
  if (!ident || !host) return null;
  return `${ident}@${host}`;
}

// Map a `/e2e on` mode token to a keyring ChannelMode. `auto` auto-accepts
// inbound handshakes; `quiet` ignores unsolicited ones; the safe default is
// `normal` (prompt the user to /e2e accept). Unknown tokens fall back to normal.
function parseE2eMode(token: string | undefined): ChannelMode {
  switch ((token || '').toLowerCase()) {
    case 'auto':
    case 'auto-accept':
      return 'auto-accept';
    case 'quiet':
      return 'quiet';
    default:
      return 'normal';
  }
}

// Canonical nick!ident@hostname string used for client-side hostmask ignore
// matching. Missing parts are left empty rather than starred — the client's
// glob matcher handles either form, and storing the literal observed value
// keeps the data honest. Returns null when there's no nick (server events).
function buildUserhost(event: Record<string, unknown>): string | null {
  if (!event || !event.nick) return null;
  const ident = (event.ident as string) || '';
  const host = (event.hostname as string) || '';
  if (!ident && !host) return null;
  return `${event.nick}!${ident}@${host}`;
}

// Keys bouncer clients may add to the socket's subscription beyond Lurker's own.
const MAX_EXTRA_METADATA_KEYS = 64;
// How long after a peer's JOIN their metadata is asked for (#1246). A run of
// JOINs is one query whatever this is (the second finds them in a channel of
// ours already); the wait is for a join-and-part — a bot's probe, a
// mis-click — to go unasked, and a nick regained on identify to be asked by
// its final name. Tests shorten it.
function peerJoinSyncDelaySec(): number {
  return reconnectEnvInt('LURKER_METADATA_JOIN_SYNC_MS', 1000) / 1000;
}

// How long changed metadata records wait before their rows are written
// (#1246): a channel's SYNC at connect is hundreds of lines over many ticks,
// and one transaction. Tests shorten it.
function metadataFlushDelayMs(): number {
  return reconnectEnvInt('LURKER_METADATA_FLUSH_MS', 1000);
}

interface PendingMetadataSync {
  timer: ReturnType<typeof setTimeout>;
  peerJoin: boolean;
}

// A peer-join sync from the ask to its end: the nick as last known (a rename
// moves it) and the keys set since the ask.
interface PeerSync {
  nick: string;
  seen: Set<string>;
}

// A `*ALL` or channel SYNC from the ask to its end (#1246): the nicks it
// speaks for — the members as the line went out — and the keys set on each
// since. A whole reply confirms every record in scope: keys it didn't name
// are gone. Without it a kept record never hears what a peer unset while we
// were away.
interface MetadataSweep {
  scope: Set<string>;
  seen: Map<string, Set<string>>;
}

// Bytes of keys on one SUB line: room for `METADATA * SUB `, CRLF and one more
// long key under the 512-byte line limit.
const MAX_SUB_LINE_KEY_BYTES = 400;

// `METADATA * SUB k1 k2 …`, as many lines as the keys need.
function subLines(keys: string[]): string[] {
  const lines: string[] = [];
  let current = '';
  for (const key of keys) {
    const next = current ? `${current} ${key}` : key;
    if (current && Buffer.byteLength(next) > MAX_SUB_LINE_KEY_BYTES) {
      lines.push(`METADATA * SUB ${current}`);
      current = key;
    } else {
      current = next;
    }
  }
  if (current) lines.push(`METADATA * SUB ${current}`);
  return lines;
}

function memberSnapshot(m: ChannelMember): ChannelMember {
  return {
    nick: m.nick,
    modes: m.modes,
    away: !!m.away,
    user: m.user || null,
    host: m.host || null,
    account: m.account,
  };
}

// How long NickServ has to answer an IDENTIFY before its password stops
// counting as the one that logged us in (#1412).
const LOGIN_ANSWER_MS = 60_000;

/** The nick a raw line of the user's asks for: `NICK foo`, tags or colon aside. */
export function nickAskedIn(line: string): string | null {
  return /^\s*(?:@\S+\s+)?NICK\s+:?(\S+)\s*$/i.exec(line)?.[1] ?? null;
}

// Normalize a services account off the wire into ChannelMember.account's
// tristate. There are TWO logged-out sentinels: `*` on JOIN/ACCOUNT, and `0` on
// a WHOX 354 reply — normalize both here, at the parse boundary, so exactly one
// representation reaches the member map. irc-framework hands us `false` for `*`
// on the events it parses, and omits the key entirely when the cap is off.
function normalizeAccount(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined; // cap not enabled — we know nothing
  if (raw === false || raw === null) return null; // framework's `*` sentinel
  const s = String(raw).trim();
  if (!s || s === '*' || s === '0') return null;
  return s;
}

// The watch limit a MONITOR ISUPPORT token gives. irc-framework stores a token
// without a value as `true`, and the spec reads MONITOR with no value as no
// limit. 0 means the network doesn't offer MONITOR.
export function monitorLimitFromIsupport(token: unknown): number {
  if (token === true || token === '') return Infinity;
  const n = Number(token);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// Why a nick is on the presence watch list. Only 'dm' today; the reason set is
// reference-counted (see IrcConnection.trackedPeers) so a future second reason
// (e.g. favorites) shares the MONITOR watch + peer_presence_state row.
type TrackReason = 'dm';

interface PeerWatch {
  reasons: Set<TrackReason>;
}

// What makes a registration line the line it is: the command and its params,
// less the target. Tags are per-delivery (time, msgid, batch), the source is the
// server's name, and the target is OUR NICK — a server re-sending its ISUPPORT
// addresses it to the nick of the moment, so without dropping it every line
// would look new after a /nick. The replay rewrites the target anyway
// (bouncer.rewriteNumericTarget).
function burstPayload(line: string): string {
  const afterSpace = (s: string) => {
    const sp = s.indexOf(' ');
    return sp === -1 ? s : s.slice(sp + 1);
  };
  let rest = line;
  if (rest.startsWith('@')) rest = afterSpace(rest);
  if (rest.startsWith(':')) rest = afterSpace(rest);
  const command = rest.indexOf(' ');
  if (command === -1) return rest;
  const target = rest.indexOf(' ', command + 1);
  return target === -1 ? rest.slice(0, command) : rest.slice(0, command) + rest.slice(target);
}

export class IrcConnection {
  network: Network;
  onEvent: (event: EnrichedEvent) => void;
  /** A frame for every one of the user's clients that isn't an IRC event (a
   *  DCC transfer row). ircManager hands it to wsHub's fan-out. */
  onUserFrame: (frame: Record<string, unknown>) => void;
  /** Move the network's XDCC queue on (#1085), on whichever connection is
   *  mapped for it now: a receive can outlive a Disconnect, and when it ends
   *  the connection that started it may no longer be the one connected. */
  pumpXdcc: () => void;
  client: IrcClient;
  state: string;
  /** Mutate only through setChannel/deleteChannel/forgetJoinedChannels —
   *  never `.set`/`.delete`/`.clear` directly — so joinedFoldedCache can't
   *  drift from what's actually in here. Reads (`.get`, `.values()`, `.has()`,
   *  iteration) are fine raw.
   *
   *  The CURRENT socket's membership and nothing else (#908): only our own
   *  JOIN echo (or the engine replay's synthesised one) adds an entry, a reply
   *  that merely names a channel (NAMES, TOPIC) never does, and every entry
   *  goes when the socket does. */
  channels: Map<string, ChannelState>;
  /** Lazily-built per-network-folded index over `channels` for
   *  isChannelJoined. null = rebuild on next probe. Nulled by setChannel/
   *  deleteChannel/forgetJoinedChannels on every mutation, and separately by a
   *  CASEMAPPING change (the folds move even though membership doesn't). */
  joinedFoldedCache: Set<string> | null;
  // Join keys awaiting their echo, keyed by lowercased channel. Nothing is
  // persisted on a join REQUEST (the buffers row is echo-written), so the key
  // rides here until the join lands; a forward (470) discards it, and so does
  // the socket dying (forgetJoinedChannels). Lost on a process restart
  // mid-join — the user just re-/joins with the key.
  private pendingJoinKeys = new Map<string, string>();
  // Channels whose JOIN is on the wire with no answer yet, folded. Membership
  // is echo-written, so between the request and its echo isChannelJoined says
  // "no" for a channel we are about to be in — indistinguishable, to a caller,
  // from one we left. mayBeJoined() is what tells those apart. Emptied by the
  // same four things that answer a JOIN: the echo, a forward (470), a
  // rejection naming the channel, and the socket dying.
  private pendingJoins = new Set<string>();
  // The mirror: channels whose PART is on the wire with no answer yet, folded.
  // Membership is echo-written in BOTH directions, so between a PART and its
  // echo the map still says we are in a channel we have already left — and a
  // caller that acts on that sends a second PART, which the server answers 442
  // (#967). Emptied wherever membership leaves the map (deleteChannel: the
  // echo, a kick, a 442's eviction, the engine's prune) and by a JOIN for the
  // same channel, which supersedes it.
  private pendingParts = new Set<string>();
  // Channels whose buffer was closed while their JOIN was still unanswered
  // (#971), folded. The close sends nothing then: a PART put on the wire
  // behind the JOIN leaves the JOIN's echo to arrive first, and that echo
  // reopened the buffer the user had just closed. The echo sends the PART
  // instead and opens nothing (the join handler). A mark counts only for the
  // JOIN it was set against: a new JOIN drops it, and so does every answer
  // that ends that JOIN, since the echo honours a mark only when its own JOIN
  // was still pending (or a PART of ours already follows it). No time limit:
  // an echo can be minutes late behind a bouncer whose network is down, and
  // one that came after the limit would leave the user in the channel with no
  // PART ever sent. A buffer opened again since is what takes a close back.
  // The value is the close's part reason.
  private cancelledJoins = new Map<string, string | undefined>();
  userModes: Set<string>;
  awayState: AwayState;
  // Caps this socket's server has answered a REQ for with a NAK. A refusal is
  // an answer, and nothing in irc-framework records one: without this the
  // post-restore REQ (requestUnnegotiatedCaps) would ask again every time the
  // app re-attaches. Kept for the life of this connection object rather than
  // cleared per socket — a fresh dial negotiates from CAP LS anyway, and that
  // path never reads this. (#888)
  private capsRefused: Set<string>;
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
  // One presence watch list keyed by lowercased nick. Each entry records WHY
  // we're watching it. The MONITOR watch and the shared peer_presence_state row
  // are reference-counted against those reasons — added when the first reason
  // appears, torn down only when the last one is released. Hydrated on
  // 'registered' and kept live via trackDmPeer + untrackDmPeer.
  trackedPeers: Map<string, PeerWatch>;
  // The account a tracked peer's own line to us carried (account-tag), or a
  // WHOIS of them reported, by lowercase nick: the sources for a DM peer we
  // share no channel with (#646).
  private heardAccounts: Map<string, string>;
  // What clients were last told of each tracked peer's account (#646), by
  // lowercase nick, so a peer is only spoken of again when it changes.
  private toldPeerAccounts: Map<string, string>;
  // Last time we surfaced an undecryptable-E2E hint per (channel,peer,kind), to
  // collapse a multi-chunk message's per-chunk hints into one (#382). epoch ms.
  private readonly e2eHintAt = new Map<string, number>();
  // Active DCC downloads (#270), keyed by dcc_transfers.id, so their sockets
  // aren't GC'd mid-transfer and can be cancelled on dispose.
  private readonly dccReceivers = new Map<number, DccReceiver>();
  // Sends in flight (#1086), and the offers nobody has connected for yet, both
  // keyed by dcc_transfers.id.
  private readonly dccSenders = new Map<number, DccSender>();
  // Passive offers we're answering (#1145), from binding a port until the
  // sender connects, keyed by dcc_transfers.id. `handle` is null while the
  // port binds.
  private readonly dccPassiveListens = new Map<
    number,
    { handle: DccListenHandle | null; startOffset: number }
  >();
  private readonly dccSendOffers = new Map<number, DccSendOffer>();
  // XDCC requests out to a bot that hasn't answered yet (#1085), by transfer
  // id: the bot's nick and the timer that calls it no response. The bot saying
  // anything at all to us ends the wait (noteXdccBotSpoke).
  private readonly xdccWaiting = new Map<
    number,
    { bot: string; timer: ReturnType<typeof setTimeout>; acked: boolean }
  >();
  // Set while we end the queue's connection ourselves (interruptXdcc).
  private xdccInterrupted = false;
  // Queue rows already settled (retried, or let go), so a terminal row
  // published twice can't queue its retry twice.
  private readonly xdccSettled = new Set<number>();
  // Queue rows refused for a reason a retry would meet again.
  private readonly xdccNoRetry = new Set<number>();
  // Passive offers that ended unanswered (expired, withdrawn, declined, torn
  // down), for a while after, by folded peer and token: WeeChat, HexChat, KVIrc,
  // HexDroid and halloy never expire an offer they were sent, so the peer can
  // still answer one. Its reply would otherwise read as the peer offering us
  // our own file.
  private readonly endedPassiveSends = new Map<string, { name: string; at: number }>();
  // Live DCC CHAT sessions, keyed by the peer's lowercased nick. Each is a
  // direct TCP line-chat surfaced as a `=nick` buffer. Process-bound: the socket
  // is independent of the IRC connection (so it survives a reconnect, exactly as
  // irssi's does) but cannot outlive the process, while the buffer and its
  // history persist — hence the once-per-peer notice in dccChatSend when a line
  // is typed into a chat this process no longer holds.
  private readonly dccChats = new Map<string, { nick: string; chat: DccChat; secure: boolean }>();
  // Peers we've already told "that chat is gone" since their last live session,
  // so typing repeatedly into a dead `=nick` buffer doesn't repeat the notice.
  private readonly dccChatDeadWarned = new Set<string>();
  // Peer key -> when we last said "too many DCC requests", so the warning about
  // a flood can't itself become one.
  private readonly dccFloodWarnedAt = new Map<string, number>();
  // Listeners for offers we've made that nobody has answered yet; closed on
  // dispose so their bound ports are released rather than leaked.
  // handle -> the peer it was opened for, so /dcc close can cancel it.
  private readonly dccChatListeners = new Map<DccListenHandle, string>();
  // Listener requests still binding a port, keyed by lowercased peer. The value
  // is a per-request token, so a request that was cancelled and then re-made
  // before the first bind returned can't be mistaken for the new one.
  private readonly dccListenerRequests = new Map<string, object>();
  // Inbound chat offers awaiting the user's acceptance, keyed by lowercased
  // nick. ⚠ An offer is NOT auto-accepted: dialling would have this server open
  // a TCP connection to an address a stranger chose, and hand them its IP, on
  // nothing but a PRIVMSG. Both mature references refuse by default too —
  // WeeChat's xfer.file.auto_accept_chats is "off" ("use carefully!",
  // xfer-config.c:333-338) and irssi's dcc_autochat_masks is empty
  // (dcc-chat.c:835) — and Lurker's own file path already requires approval.
  private readonly pendingInboundChats = new Map<
    string,
    { nick: string; offer: DccChatOffer; timer: ReturnType<typeof setTimeout> }
  >();
  // Passive chat offers awaiting the peer's reverse reply, keyed by our token.
  private readonly pendingPassiveChats = new Map<
    number,
    { nick: string; secure: boolean; timer: ReturnType<typeof setTimeout> | null }
  >();
  // Resumes awaiting the sender's DCC ACCEPT, keyed by nick|filename. Each holds
  // a timeout so a bot that never accepts fails the transfer cleanly.
  private readonly dccPendingResume = new Map<string, PendingResume>();
  useMonitor: boolean;
  monitorLimit: number;
  // The last modeSpec sent as a `mode-spec` frame, as JSON (#727).
  private publishedModeSpec: string | null = null;
  // The last tag support sent as a `react-support` frame, as JSON; null =
  // none sent on this connection yet.
  private publishedTagSupport: string | null = null;
  // The last userhostBytes sent as a `line-budget` frame (#1043).
  private publishedUserhostBytes: number | null = null;
  // List fetches on the wire, by folded channel + letter (fetchModeList).
  private readonly modeListFetches = new Map<string, Promise<ModeListResult>>();
  pendingMonitorSeed: boolean;
  // The network's MONITOR list: Lurker's nicks plus those of the IRC clients
  // attached through the bouncer (see monitorList.ts and syncMonitor).
  readonly monitor: MonitorList;
  // True once the MOTD (or ERR_NOMOTD) has ended the registration burst, so
  // every 005 has arrived and useMonitor is settled. Reset with the socket.
  isupportComplete: boolean;
  // Nicks watched by MONITOR lines sent raw (connect commands, /quote), kept as
  // a list of their own on the network's list, like a bouncer client's, so a
  // raw MONITOR C can't wipe other watches (see takeRawMonitor). Folded nick →
  // the nick as sent. Cleared with the socket, as the network's list is.
  private readonly rawMonitored = new Map<string, string>();
  private readonly rawMonitorHolder: MonitorHolder = {
    monitorTargets: () => this.rawMonitored.values(),
    onMonitorDropped: (nicks, limit) => this.dropRawMonitors(nicks, limit),
  };
  // Our ident and host as the network relays them, from whatever last showed
  // them: our JOIN, a CHGHOST, a 396 (host only), the echo of our own line.
  // Null until one has, and again on each new registration. The line budget
  // (#1043) and the prefix the bouncer shows its clients were a guess without
  // this — and a STALE one is worse: a cloak set after we joined made every
  // full line overflow, so every source that can carry a change is read.
  private selfUser: string | null = null;
  private selfHost: string | null = null;
  // The ident our identd answers for this connection, when it does — ours on a
  // direct socket, the engine's when it holds the socket: what the network
  // shows in place of `~username` (#643).
  private identdIdent: string | null = null;
  disposed: boolean;
  lagMs: number | null;
  lagPingTimer: ReturnType<typeof setInterval> | null;
  lagPendingToken: string | null;
  lagPendingSentAt: number;
  preRegistered: boolean;
  nickAttempt: number;
  // Our live nick on this network, tracked independently of irc-framework's
  // c.user.nick. The framework updates c.user.nick from its OWN 'registered'
  // listener, which runs AFTER the 'all' proxy that drives our handler — so
  // during the 'connected' dispatch (and the snapshot it triggers) c.user.nick
  // is still the stale configured primary. We set this from the reliable
  // RPL_WELCOME nick / NICK-event new nick so snapshot() can't ship a stale
  // nick that clobbers the input bar after a taken-nick fallback (#362).
  currentNick: string;
  regainNick: string | null;
  pendingRegainSetup: boolean;
  // Handle for this connection's entry in the identd map, while identd is
  // enabled — so we can unregister exactly this connection's ident (not whatever
  // else might share its local port) when it closes.
  identdId: number | null;
  // Targets (channels or nicks) the server has refused our outgoing messages
  // to — a +R/+M channel that needs a registered nick to speak, a +R user, etc.
  // Learned from the first send rejection and used to stop firing typing
  // TAGMSGs that would each bounce back as another rejection (#283). Lowercase
  // keys. This never blocks the user's actual messages (those always go out and
  // surface the error); it only gates typing notifications. Cleared when speak
  // permission may have changed: on RPL_LOGGEDIN, on (re)registration, and when
  // we (re)join the channel — so a /part + /join or a reconnect resumes typing.
  unsendableTargets: Set<string>;
  // Our typing notifications, per target (folded by the network's
  // casemapping): see sendTyping.
  private typingOut = new Map<string, TypingOut>();
  // RPL_LOGGEDIN (900) seen on this connection — the server considers us
  // identified to services. Only used to decide whether a join rejection is
  // durable (see stopAutojoining); the send-permission logic re-probes instead
  // of consulting a flag.
  identifiedToServices: boolean;
  // Autojoin channels the network refused before it considered us identified
  // (#917), by folded name: a 477 from a channel that wants a registered nick,
  // or a 473/474 from one that lets us in by account. On a network without
  // SASL the autojoin and the NickServ IDENTIFY go out in the same tick, and
  // services answer later. Joined again when the network says we are logged
  // in (rejoinAfterLogin). Each channel once per socket (`loginRejoined`), so
  // a network that keeps refusing is asked twice and no more.
  // Our own user mode +r stands, on a network that says "registered" that way.
  private registeredByMode = false;
  private joinsAwaitingLogin = new Map<string, string>();
  private loginRejoined = new Set<string>();
  // A password the user just gave NickServ by hand, and the buffer to answer
  // in, until a 900 says it worked (#1412). Then it is `loginOffer`, which
  // `/save` writes to the network. Both die with the socket.
  private loginAttempt: (ServicesLogin & { where: string; at: number }) | null = null;
  private loginOffer: { account: string; password: string } | null = null;
  // A 900 seen on this socket. With one already in, a login by hand is a
  // second account's and not a saved password gone stale.
  private loggedInOnSocket = false;
  private onNetworkSaved: () => void;
  // The nicks the user has asked for with a NICK of their own, folded, and not
  // yet answered (#1418). When the network grants one, it becomes the
  // network's saved nick. A rename the
  // network makes on its own (a fallback, a forced one) never matches.
  private nickAsked = new Set<string>();
  // The ident connect() registered with, which the saved nick may since have
  // moved away from. Null on a socket this process did not dial.
  private identSent: string | null = null;
  // Last time the user sent a real PRIVMSG/NOTICE/ACTION to a target (lowercase
  // key → epoch ms). Lets the send-rejection handler tell an actual failed
  // message (surface it inline) from an automated TAGMSG/typing bounce (stay
  // silent) — the rejection numeric doesn't say which command it refused (#283).
  //
  // `conversational` separates the sends that ARE a conversation with the
  // target from a CTCP probe, which is also a real user-initiated PRIVMSG but
  // reports its outcome back to the buffer it was issued from. Both count for
  // the rejection handler; only the former may open a DM buffer (#817).
  lastUserSendAt: Map<string, { at: number; conversational: boolean; shownIn?: string }>;
  // nick → the user's last raw COMMAND naming them, for placing a 401 (#434):
  // what went out through raw() — /whois, /kick #c nick, and a /raw PRIVMSG or
  // NOTICE counts too. A null channel means the command was a direct one (a
  // whois), or a channel command that a later DM send superseded: noteUserSend
  // nulls the channel here but records nothing of its own, because the say /
  // notice / ctcp verbs never pass through raw(). `seq` orders the command
  // against outstanding CTCP requests, see takeCtcpIssuer.
  lastNickIntent = new Map<string, { channel: string | null; at: number; seq: number }>();
  // The buffer each raw command was typed in, for an error that names no
  // channel or nick to place it by (#816, commandIssuers.ts).
  readonly commandIssuers = new CommandIssuers(SEND_REJECTION_ATTRIBUTION_MS);
  // Who asked for each reply: Lurker, the user, or a bouncer client. Every query
  // goes out through it, one of each kind on the wire at a time (replyRouter.ts).
  readonly replies: ReplyRouter;
  // Who the server line being handled is for, as the router saw it. Set in the
  // raw listener and cleared by the same microtask as lineArrivedAt, so the
  // line's handlers and every bouncer client's relay read one answer: a WHO the
  // user typed renders, Lurker's own and a client's don't (#931). Null outside
  // a line's handlers.
  replyOwner: ReplyOwner | null;
  // Who answers the CTCP request being handled, for a type Lurker can answer
  // (ctcpAnswererFor, #932). Set in the raw listener, before any bouncer
  // client's relay reads it, and cleared with replyOwner. Null for any other
  // line and outside a line's handlers.
  ctcpAnswerer: CtcpAnswerer | null;
  // The server line being handled is a CTCP request from a sender the user
  // ignores (#430), of a type Lurker has no answer for (FINGER, say), so
  // ctcpAnswerer says nothing about it. The bouncer's relay reads this and
  // keeps the request from the attached clients, which would answer it. Set and
  // cleared with ctcpAnswerer.
  ctcpFromIgnored = false;
  // The command of the server line being handled, for a handler whose event
  // doesn't say which line raised it. Set in the raw listener and cleared with
  // replyOwner; null outside a line's handlers. A batch's lines run when the
  // batch ends, so their handlers read the closing BATCH line's.
  lineCommand: string | null;
  // The error numeric being handled, once the raw listener has put it in the
  // server buffer and nowhere else, with the text it has there. Read by
  // sayWhereAsked; cleared with replyOwner.
  lineServerError: { command: string; params: string[]; text: string } | null = null;
  // The raw listener's decisions for CTCP requests inside a batch, in arrival
  // order per batch reference. irc-framework runs a batch's lines only when it
  // ends, after ctcpAnswerer is cleared, so each request's handler takes its
  // line's decision from here instead of deciding, and spending the peer's
  // allowance, a second time. Capped, and cleared with the socket.
  batchedCtcpAnswerers: Map<string, CtcpAnswerer[]>;
  // In-flight inbound `draft/multiline` batches, keyed by batch reference. Each
  // entry holds the first fragment's event envelope plus the text accumulated
  // so far; flushed as one reassembled message on 'batch end draft/multiline'
  // and cleared on socket close so a never-closed batch can't leak. (#381)
  multilineBatches: Map<string, { event: Record<string, unknown>; text: string }>;
  // Tags from a `draft/multiline` BATCH *start* line, keyed by batch reference.
  // The spec puts the logical message's msgid/@time on the BATCH +ref line, but
  // irc-framework reduces the batch to {id,type,params} and DISCARDS the start
  // line's tags — so the raw handler stashes them here and accumulateMultiline
  // grafts them onto the first fragment. Consumed on first fragment; cleared on
  // socket close with multilineBatches so an unopened batch can't leak.
  multilineBatchTags: Map<
    string,
    { time?: string; msgid?: string; reply?: string; context?: Record<string, string> }
  >;
  // Lines of a WHOIS the profile asked for (PROFILE_WHOIS) that irc-framework
  // has no field for, by folded nick, until its 318: they ride the
  // whois_result as `other`.
  whoisOther = new Map<string, string[]>();
  // The caller-ID accept list being read back (#206): nicks from each
  // RPL_ACCEPTLIST (281), said once at RPL_ENDOFACCEPT (282). Cleared on
  // socket close, so a 281 with no end can't carry into the next connection.
  acceptListNicks: string[] = [];
  // Friends we have sent ACCEPT for on this socket (#1181), folded. The server
  // drops a nick from the accept list when they quit or change nick, and the
  // whole list with our socket, so a friend leaves this set when seen going
  // offline and it empties on socket close (not on an engine link drop, which
  // keeps the socket). acceptJudged holds every nick, friend or not, already
  // weighed since they were last seen coming online, so a busy peer's every
  // line doesn't cost a favorites lookup. acceptListFull stops the sending for
  // the rest of the connection once the server says there's no room.
  acceptedFriends = new Set<string>();
  acceptJudged = new Set<string>();
  acceptListFull = false;
  // Friends we've sent `ACCEPT -nick` for, until InspIRCd says it took.
  acceptRevoking = new Set<string>();
  // User-mode letters we asked for and the server hasn't confirmed yet
  // (#1181), with the sign and when the request went.
  pendingUserModes = new Map<string, { sign: '+' | '-'; at: number }>();
  // When the server line being handled arrived. An event without server-time
  // takes it as its time, and so does the bouncer's copy of the line, so the
  // stored row and the relayed line agree: a MARKREAD from an attached client
  // names the relayed line's time and has to find that row. soju stamps a line
  // once the same way (upstream.go:679). Null outside a line's handlers, so an
  // event a timer fires later gets the time it happened.
  lineArrivedAt: Date | null;
  // Whether the line being read is one the engine kept and delivered again
  // (EngineTransport.deliveringKept); false between lines.
  lineKept = false;
  // Exact ciphertext lines we recently put on the wire for E2E sends, so the
  // echo-message reflection of our OWN ciphertext is recognized by content —
  // not by re-checking channel E2E state at echo time, which races /e2e off
  // (state can flip in the send→echo RTT window and the optimistic plaintext
  // row already exists either way). TTL-pruned; consumed on match.
  sentCiphertext: Array<{ line: string; at: number }>;
  // Consecutive-adoption dedupe for our own msgid: a PRIVMSG to your OWN nick
  // arrives twice under echo-message (delivery copy + echo copy — ergo and
  // solanum both send both, with the same msgid), and both pass the self
  // check. The msgid index is deliberately non-unique, so dedupe here.
  lastAdoptedSelfMsgid: string | null;
  // Per-peer rate limiter for inbound CTCP (requests AND replies). Being
  // per-peer, one flooding peer can't make the cell spew NOTICEs, spam the
  // buffer, OR suppress CTCP from everyone else — it only exhausts its own
  // bucket. Reuses the same limiter the E2E handshake path uses for the
  // identical inbound-flood threat.
  ctcpLimiter: RateLimiter;
  // Every outbound line, in order, paced by what the server charges for them
  // (sendPacer.ts, #1149). `sendQueueWaiting` mirrors its depth for snapshots.
  private readonly sendPacer: SendPacer;
  // The SAFERATE tokens this socket's 005 lines advertised (noteSafeRate).
  private safeRateTokens = new Set<string>();
  // A 005 of this socket's reached us as the server sent it, not in a replay.
  private safeRateHeardLive = false;
  private sendQueueWaiting = 0;
  // The user's messages the queue is holding (#1326), by id, oldest first.
  private readonly pendingSends = new Map<string, PendingSend>();
  // id → the line as sent, for a pending row that reads otherwise (#1174).
  private readonly pendingSentTo = new Map<string, { target: string; text: string }>();
  private pendingSendSeq = 0;
  // Those that have gone and wait for their echo's row (holdSend), oldest first.
  private readonly pendingEchoTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Rows of sent messages held back while a re-attach replays (storeSentRows).
  private rowsToStore: Array<() => void> = [];
  // True while the queue is writing a line, so the write hook lets it through.
  private sendingNow = false;
  /** The lane for lines irc-framework itself writes meanwhile (sendPacer.ts):
   *  set around a client.join() or changeNick() that is Lurker's own doing. */
  private writePriority: SendPriority | undefined;
  // A 001 has been seen on this socket: set as our 'registered' handler
  // starts, ahead of the framework's own flag; cleared with the socket.
  private sawRegistered = false;
  // The timer for the next WAIT-delayed connect command, and a sequence that
  // outdates a run cut short (close, dispose, a re-run).
  private connectCommandTimer: ReturnType<typeof setTimeout> | null = null;
  private connectCommandSeq = 0;
  // Outstanding outbound CTCP requests we sent, so a reply routes back to the
  // buffer the /ctcp was issued from. Key = `${nick-lc} ${TYPE}` → a FIFO queue
  // of issuing buffers, so two concurrent same-type queries to one nick route
  // their replies back in order. Bounded + TTL-pruned on access.
  ctcpOutstanding: Map<string, Array<{ issuingTarget: string; sentAt: number; seq: number }>>;
  // One counter orders every move on a nick — CTCP requests and raw commands —
  // for takeCtcpIssuer's "which came last" rule. A sequence, not the wall
  // clock: two moves can share a millisecond (a scripted client's frames land
  // in one chunk and wsHub dispatches them in one tick), and a clock can step
  // backwards. It fixes ORDER only. `sentAt`/`at` stay for the attribution and
  // TTL windows, which are still Date.now() deltas — a backward step stretches
  // those, as it always did; it just can no longer reorder anything.
  moveSeq = 0;
  // The raw 001–005 registration burst as the server sent it, captured by the
  // 'raw' handler (reset on each 001). The bouncer replays these verbatim
  // (nick-rewritten) to IRC clients that attach mid-session, so they see the
  // network's real ISUPPORT tokens instead of a synthesized approximation.
  registrationLines: string[];
  // Auto-reconnect controller (we own the policy; irc-framework's auto_reconnect
  // is disabled in connect()). See scheduleReconnectIfWarranted.
  //
  // reconnectTimer: pending backoff timer, cleared on connect/dispose/intentional
  //   stop so we never re-open a socket the caller just tore down.
  // reconnectAttempt: monotonic backoff counter, reset to 0 on 'registered'.
  // intentionalDisconnect: the user/system asked us to disconnect (stopNetwork,
  //   dispose, pause) — the 'close' handler must NOT reconnect over their intent.
  // terminalDisconnect: a classified give-up reason (detected ban / hard SASL
  //   auth failure). Non-null = stop retrying and require a manual reconnect; the
  //   string is the human-readable cause shown in the "not reconnecting" notice.
  // pendingSaslFailure: a SASL rejection that has NOT yet been proven fatal (#617).
  //   See the 'sasl failed' handler for why it can't be terminal on sight.
  // pendingServerBan: a ban-classified ERROR that has NOT yet been proven fatal
  //   (#651) — see maybePromoteServerBan for the promote/discard rule.
  // reconnectGate: the manager's policy check, consulted before each retry opens a
  //   socket (#616). Absent = no gate (tests, and any caller that builds a
  //   connection directly).
  private reconnectTimer: ReturnType<typeof setTimeout> | null;
  private reconnectAttempt: number;
  private intentionalDisconnect: boolean;
  private terminalDisconnect: string | null;
  private pendingSaslFailure: string | null;
  private pendingServerBan: string | null;
  // Consecutive SASL rejections with no successful registration between them.
  // Deliberately NOT reset by connect(): it has to survive the retry ladder, or
  // it could never run out. Only 'registered' clears it.
  private saslFailureStreak: number;
  private readonly reconnectGate: ReconnectGate | undefined;
  // Engine mode: a newer process took this connection over. The manager drops
  // us from its map so a later /connect builds a fresh IrcConnection instead of
  // finding this corpse and doing nothing.
  private readonly onTakenOver: (() => void) | undefined;
  // Called when a dial is refused for a reason only a config change can fix, so
  // the owner can drop this object rather than keep a corpse that will never
  // retry (see clientCertBlockedReason).
  private readonly onNeedsRebuild: (() => void) | undefined;
  // Engine mode (services/engineTransport.ts): the IRC socket lives in the
  // engine process and this Client is attached to it over a link.
  //
  // restoring: true while a re-attach replays the recorded session into this
  //   fresh Client. publish() drops anything that would persist (the burst's
  //   MOTD, the "Connected as" notice, the synthesised own-JOIN rows), and the
  //   'registered' handler skips the side effects only a real connect wants.
  // engineTransport: the live transport, for detach() at shutdown.
  // engineSocketAlive: set by 'socket close' when what closed was the LINK
  //   (or a takeover), not the IRC socket — 'close' then re-attaches instead of
  //   running the disconnect path.
  restoring: boolean;
  // True from the engine's `attached` until its `live`: the backlog it held
  // while we were away is being delivered. Hand-over is at-least-once — a line
  // the previous process persisted but had not acked comes again — so in this
  // window a msgid we already have is skipped rather than written twice.
  catchingUp: boolean;
  // A disconnect the user asked for has written its own lines (#1510): our
  // quit in each channel and the server buffer's "Disconnected". Until the
  // next connect, the network's echo of that QUIT and its closing ERROR are
  // second copies, and dropped.
  ownQuitAnnounced = false;
  // The newest message id when this catch-up began: a re-delivered line's
  // original is at or below it, and the catch-up's own rows are above it
  // (hasRecentMessageLike). Null outside a catch-up.
  private catchUpMaxId: number | null = null;
  // This catch-up's line for stdout, written at `live` (engineReattachLog.ts).
  // Null outside a catch-up.
  private reattachLog: Reattach | null = null;
  // The engine reported a hole in the backlog it handed over: when the last
  // line went, the newest row stored before this attach (the hole starts
  // after it), and the time of the first row the kept backlog stored (it
  // ends before it; `at` is later than that by up to the buffer's span). At
  // `live`, every channel we are in is asked for the gap (chathistory.gap).
  // Null when the backlog was whole.
  private backlogGap: { at: number; maxId: number; firstKeptAt: string | null } | null = null;
  // The newest message id when this socket registered: a replay the network
  // pushes unasked (ZNC's playback at attach) repeats lines stored before it,
  // and its own rows sit above it (hasRecentMessageLike). Null until then.
  private replayMaxId: number | null = null;
  // The engine socket and seq this process last stored a row under: a
  // second row under the same seq (the rest of a batch) is its own, not a
  // predecessor's (storeUnderCatchUpMark). Null until the first row.
  private storedUnderSeq: { socket: string; seq: number } | null = null;
  // The history gap-fill (#1283, chathistoryBackfill.ts): fed by the raw
  // listener, asked at our own JOINs and once per registration.
  private chathistory!: ChathistoryBackfill;
  // Channels our own JOIN just put us in, by folded name, with the JOIN's
  // time and the newest line the buffer held at that moment (read then, so
  // nothing the socket delivers after the JOIN can move it): each is asked
  // for its gap once its NAMES is in ('userlist').
  private pendingBackfill = new Map<string, { at: number; anchor: string | null }>();
  // REDACTs inside a batch, by its reference: the line one deletes reaches
  // its handler only when the batch ends, so the deletion waits for that.
  private batchedRedacts = new Map<string, Parameters<IrcConnection['onRedactLine']>[0][]>();
  // The history replay batches irc-framework is delivering, by reference:
  // a batch's lines reach their handlers between its 'batch start' and
  // 'batch end', and a TOPIC or INVITE payload names only the tag
  // (replayBatchRef).
  private replayBatches = new Set<string>();
  // The engine finished registering this socket with no app attached (the
  // previous one died between NICK/USER and 001): nothing ever ran the
  // post-registration steps, so the restore runs them.
  restoreUnattended: boolean;
  private restoredCallbacks: Array<() => void>;
  private restoreQueue: string[];
  private restoreTimer: ReturnType<typeof setTimeout> | null;
  // The restore step in flight: the folded channel and which of its replies
  // are still owed. Null between steps and outside a restore.
  private restoreStep: { key: string; owed: Set<RestoreReply> } | null;
  // The step's turn at the process-wide cap (restoreGate): reserved when the
  // step is queued, held while its requests are out, given back with the step.
  // Null between steps and outside a restore, like restoreStep.
  private restoreSlot: RestoreSlot | null;
  private engineTransport: EngineTransport | null;
  private engineSocketAlive: boolean;
  // folded channel → the state replies still owed from the restore's own
  // requests (MODE → 324/329, TOPIC → 331/332/333; '*' → our umode 221), kept
  // out of the server buffer until they arrive or the deadline passes.
  private restoreQuiet: Map<string, { until: number; mode: boolean; topic: boolean }>;
  // Folded channel keys whose NAMES this connection has heard since it last
  // connected or attached — the one fact membersPending reads.
  private namesHeard: Set<string>;

  constructor({
    network,
    onEvent,
    onUserFrame,
    onNetworkSaved,
    reconnectGate,
    onTakenOver,
    onNeedsRebuild,
    pumpXdcc,
  }: {
    network: Network;
    onEvent: (event: EnrichedEvent) => void;
    onUserFrame?: (frame: Record<string, unknown>) => void;
    /** This connection wrote to its own network row (a `/nick`, #1418). */
    onNetworkSaved?: () => void;
    pumpXdcc?: () => void;
    reconnectGate?: ReconnectGate;
    onTakenOver?: () => void;
    onNeedsRebuild?: () => void;
  }) {
    this.network = network;
    this.onEvent = onEvent;
    this.onUserFrame = onUserFrame ?? (() => {});
    this.onNetworkSaved = onNetworkSaved ?? (() => {});
    this.pumpXdcc = pumpXdcc ?? (() => this.pumpXdccQueue());
    this.reconnectGate = reconnectGate;
    this.onTakenOver = onTakenOver;
    this.onNeedsRebuild = onNeedsRebuild;
    // ALL CTCP handling lives in our 'ctcp request' handler (VERSION/PING/TIME/
    // SOURCE/CLIENTINFO, rate-limited + surfaced), so irc-framework's built-in
    // VERSION auto-reply is disabled with `version: false`. That MUST go in the
    // connect() dict, NOT here: connect() overwrites client.options with its dict
    // (client.js:202), so a constructor `version` doesn't survive — exactly the
    // pitfall the enable_chghost note on the connect() call documents. Mirrors
    // The Lounge, which uses the same library the same way. See services/ctcp.ts.
    this.client = new IRC.Client();
    // The ping timeout PINGs and waits for an answer before it QUITs, so an
    // event-loop stall can't close a healthy connection (#1074). Console only:
    // a stall trips this on every network at once, the write burst the
    // 'ping timeout' handler below explains.
    installStallAwarePingTimeout(this.client, {
      probeMs: () => ircPingTiming.probeMs,
      onProbe: (lateMs) =>
        console.warn(
          `[irc] ping timeout on network ${this.network.id} (${this.network.host}): probing` +
            (lateMs >= STALL_LATE_MS ? ` (timer ${lateMs}ms late: the event loop stalled)` : ''),
        ),
      onAlive: () =>
        console.warn(
          `[irc] ping timeout on network ${this.network.id} (${this.network.host}): probed, alive`,
        ),
    });
    // The one outbound path (#1149): client.raw, irc-framework's CAP and PING
    // handlers and our writeLine all end in connection.write. A write with a
    // callback is QUIT's on the way out, which goes as it is.
    const connection = this.client.connection;
    const write = connection.write.bind(connection);
    this.sendPacer = new SendPacer({
      // Through client.raw, the one method everything outbound already shares
      // (and the one tests observe); the flag lets it past the queue below.
      //
      // ⚠ Refused, and said so, once a disconnect is under way (#1259). The
      // framework's write() drops every line in silence once its QUIT has
      // gone (`requested_disconnect`, which end() sets only in the QUIT's
      // write callback), and the line that squeezes out before that reaches a
      // server that has already read our QUIT. Either way nothing arrives,
      // and the pacer would have called it sent: a CLEAR typed right after
      // /disconnect was saved as the user's, with no "not sent" to be seen.
      // `intentionalDisconnect` is set before quit() is called, so it covers
      // the gap the framework's own flag leaves.
      //
      // ⚠ Not gated on `connected`, the other half of the framework's own
      // condition, though it would be the honest gate for a line that reaches
      // a connection object during an outage (state 'reconnecting': the
      // manager keeps the object, and refuses the user's lines by state before
      // they get here). Every wiring test that drives an IrcConnection with no
      // socket reads its lines off client.raw with `connected` never set, so
      // that gate is a rewrite of thirty test files, not a clause.
      send: (line) => {
        if (connection.requested_disconnect || this.intentionalDisconnect) return false;
        this.sendingNow = true;
        try {
          this.client.raw(line);
        } finally {
          this.sendingNow = false;
        }
        // Every line, here where they all pass, so an error is matched against
        // what really went last (#816).
        this.commandIssuers.sent(line);
        return true;
      },
      // Registered by the framework's flag, or by our own: our 'registered'
      // handler runs before the framework sets its flag, and what the handler
      // writes (the connect commands, the autojoin, MODE, AWAY) must queue
      // and be charged, not bypass as the registration burst does.
      ready: () => this.wireReady(),
      // Through an engine restore the replayed 001 registers the Client while
      // the transport still swallows registration commands; a held NICK keeps
      // waiting until the 'restored' phase. Only that kind: the replay's own
      // reconcile PARTs mid-restore, and chat goes.
      holding: (line) => this.restoring && line !== undefined && swallowedWhileRestoring(line),
      onDepth: (waiting) => this.publishSendQueue(waiting),
      // Per line, so turning a network's flood protection off (#1193) applies
      // to what is already waiting (networkEdited).
      // Nor, for what the user wrote and what must precede it, while the
      // server says it never drops a client for flooding (SAFERATE, #1320):
      // it only delays one, and pacing would wait twice. Lurker's own `low`
      // lines keep their pace there: a reconnect's hundreds of MODE and WHO
      // lines written at once would sit in the server's queue ahead of the
      // next thing typed, with nothing here left to let it overtake them.
      paced: (priority) =>
        this.network.flood_protection !== 0 && !(this.safeRate && priority !== 'low'),
    });
    connection.write = (data: string, callback?: () => void) => {
      // A QUIT closes the socket from its write callback (Connection.end),
      // which never comes on a dead route with a full send buffer. The
      // socket's idle timeout used to end that and is off once connected
      // ('socket connected'), so it comes back on, short, for the QUIT: a
      // Disconnect, a dispose, a ping timeout alike (#1074).
      if (callback) netSocketOf(this.client)?.setTimeout(QUIT_GRACE_MS);
      return callback || this.sendingNow
        ? write(data, callback)
        : this.sendPacer.write(data, { priority: this.writePriority });
    };
    // Lines held while the link was down go once the connection is registered
    // again (an engine re-attach). Hooked here, not in our 'registered'
    // handler: the command handler emits 'all' (which that handler is) before
    // the named event, and it is the named listener that marks the connection
    // registered (client.js, commands.on('registered')), so a resume from the
    // handler would find the connection not ready and send nothing.
    // Not during an engine restore: the replayed 001 registers the Client
    // while the transport still swallows registration commands, and a held
    // `NICK` would be swallowed with them. The 'restored' phase resumes.
    const registered = connection.registeredSuccessfully.bind(connection);
    connection.registeredSuccessfully = () => {
      registered();
      if (!this.restoring) this.sendPacer.resume();
    };
    this.client.requestCap('message-tags');
    // extended-monitor (IRCv3): asks the server to relay away-notify (and the
    // other notify caps irc-framework already negotiates) for nicks on our
    // MONITOR list even when we share no channel with them. That gives our DM
    // peers away/back tracking, not just online/offline — the
    // 'away'/'back' handlers below already feed markPeerEvent regardless of how
    // the AWAY arrived. requestCap is a no-op on networks that don't advertise
    // the cap — irc-framework only emits a CAP REQ for caps the server lists in
    // CAP LS. (#310) The draft name too, for a network that still offers only
    // that one, as soju does.
    this.client.requestCap('extended-monitor');
    this.client.requestCap('draft/extended-monitor');
    // batch + draft/multiline (IRCv3): lets a multi-line compose travel as one
    // logical message instead of N fragmented PRIVMSGs, and lets us reassemble
    // the same from peers (e.g. Ergo). requestCap is a no-op where the server
    // doesn't advertise them; draft/multiline also rides message-tags (above)
    // and batch, so all three are requested. (#381)
    this.client.requestCap('batch');
    this.client.requestCap('draft/multiline');
    // draft/metadata-2 (IRCv3, #607): display names and avatars. Subscribed
    // to on registration (subscribeMetadata); the lines land in userMetadata.
    this.client.requestCap(METADATA_CAP);
    // draft/message-redaction (IRCv3, #1013): a REDACT when someone deletes a
    // line, and the right to send one. No-op where the network doesn't offer it.
    this.client.requestCap(REDACTION_CAP);
    // draft/chathistory (IRCv3, #1283): the lines a buffer missed while we
    // were off the network, asked for at each rejoin (chathistoryBackfill.ts).
    // Asking for it also turns off a network's own replay at JOIN (ergo and
    // soju both skip a client with the cap), which the same code would have
    // had to dedupe. No-op where the network doesn't offer it.
    this.client.requestCap('draft/chathistory');
    // draft/event-playback (IRCv3, #1283): with it, the joins, parts, quits,
    // nick changes, kicks, topic and mode changes a history page holds come
    // as the lines they were, and each is stored as the row its live handler
    // writes (storeReplayedEvent), so history reads as if we had been there.
    // Without it ergo renders each as a PRIVMSG from "HistServ" ("x joined
    // the channel"), which would be stored as chat, and a reaction as "x
    // sent a TAGMSG". No-op where the network doesn't offer it.
    this.client.requestCap('draft/event-playback');
    // draft/channel-rename (#858) is NOT asked for here: whether it may be
    // depends on the engine, which has not said hello yet when this runs. See
    // wantChannelRenameCap.
    this.userMetadata = new Map();
    this.metadataAbsent = new Map();
    this.metadataNicks = new Map();
    this.metadataUnconfirmed = new Set();
    this.metadataSweeps = new Set();
    this.metadataDirty = new Set();
    this.metadataFlushTimer = null;
    this.loadMetadataCache();
    this.peerSyncs = new Map();
    this.metadataSyncTimers = new Map();
    this.metadataExtraKeys = new Map();
    this.ownServerMetadata = new Map();
    this.ownMetadataSettled = false;
    this.ownMetadataRetries = new Map();
    this.ownMetadataEpoch = 0;
    this.ownMetadataReconcileWanted = false;
    this.ownMetadataPending = new Map();
    this.state = 'disconnected';
    this.channels = new Map();
    this.joinedFoldedCache = null;
    this.userModes = new Set();
    this.awayState = { active: false, message: null, since: null, autoSet: false, backAt: null };
    this.capsRefused = new Set();
    // Lowercase nicks we watch for presence, each tagged with why. Gates the
    // per-peer presence writes so we don't churn the DB (and the WS broadcast
    // stream) on every JOIN/QUIT for an unrelated user on a busy network.
    // Hydrated on 'registered' from open DM buffers, and grown as new DM
    // activity arrives.
    this.trackedPeers = new Map();
    this.heardAccounts = new Map();
    this.toldPeerAccounts = new Map();
    // MONITOR (IRCv3) is the presence transport. `useMonitor` is set once
    // ISUPPORT confirms the server speaks it; `monitorLimit` is the per-
    // connection watch cap. `pendingMonitorSeed` flips true on 'registered'
    // so the 'server options' handler knows to bulk-add the tracked DM
    // peers once ISUPPORT arrives. Networks without MONITOR get no presence
    // tracking — by design, no WHOIS fallback.
    this.useMonitor = false;
    this.monitorLimit = 0;
    this.pendingMonitorSeed = false;
    // Presence bookkeeping: behind chat, with the other polls (sendPacer.ts).
    this.monitor = new MonitorList((line) => {
      try {
        this.withPriority('low', () => this.client.raw(line));
      } catch (_) {
        /* ignore */
      }
    });
    this.isupportComplete = false;
    this.disposed = false;
    this.lagMs = null;
    this.lagPingTimer = null;
    this.lagPendingToken = null;
    this.lagPendingSentAt = 0;
    // Pre-registration nick-fallback state. Counts ERR_NICKNAMEINUSE hits while
    // we're still trying to register; resets on every (re)connect so each socket
    // gets a fresh ladder. Once 'registered' fires we stop auto-falling back,
    // because a later 'nick in use' is the user's own /nick attempt.
    this.preRegistered = true;
    this.nickAttempt = 0;
    // Seed with the configured nick; the registration/NICK handlers replace it
    // with the live value once the server confirms one.
    this.currentNick = network.nick;
    // Nick-regain state. When set, we're sitting on a fallback nick and have a
    // server-side MONITOR watch on the configured primary. Cleared once we
    // reclaim it, or the user manually picks a different nick, or the socket
    // dies. `pendingRegainSetup` defers the actual MONITOR + until ISUPPORT
    // tells us the server supports it (005 arrives after 001/'registered').
    this.regainNick = null;
    this.pendingRegainSetup = false;
    this.identdId = null;
    this.identifiedToServices = false;
    this.unsendableTargets = new Set();
    this.lastUserSendAt = new Map();
    this.replies = new ReplyRouter({
      write: (line, onSent, onDropped, priority, unpaced) =>
        this.sendPacer.write(line, { onSent, onDropped, priority, unpaced }),
      canSend: () => this.state === 'connected',
      fold: (name) => foldTargetFor(this.network.id, name),
      isJoined: (channel) => this.isChannelJoined(channel),
      ownNick: () => this.currentNick,
      listModes: () => this.listModes(),
      prefixModes: () => this.prefixModes(),
    });
    this.chathistory = new ChathistoryBackfill({
      // Unpaced, as the re-attach's channel walk is (sendPacer): one request
      // in flight, the next not asked until the server has answered the
      // last, so its replies pace it already, and the flood clock on top
      // made every page wait its own turn for nothing. Still behind whatever
      // waits ahead of it in the lanes, still charged, capped.
      send: (line, onEnd) => this.replies.send('lurker', line, undefined, { onEnd, unpaced: true }),
      limit: () => {
        const token = this.client.network?.supports('CHATHISTORY');
        const n = typeof token === 'string' ? parseInt(token, 10) : 0;
        return Number.isFinite(n) && n > 0 ? n : 0;
      },
      fold: (name) => foldTargetFor(this.network.id, name),
      log: (text, level) => this.logNet(text, level),
    });
    this.replyOwner = null;
    this.ctcpAnswerer = null;
    this.lineCommand = null;
    this.batchedCtcpAnswerers = new Map();
    this.multilineBatches = new Map();
    this.multilineBatchTags = new Map();
    this.lineArrivedAt = null;
    this.sentCiphertext = [];
    this.lastAdoptedSelfMsgid = null;
    this.ctcpLimiter = new RateLimiter();
    this.ctcpOutstanding = new Map();
    this.registrationLines = [];
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.intentionalDisconnect = false;
    this.terminalDisconnect = null;
    this.pendingSaslFailure = null;
    this.pendingServerBan = null;
    this.saslFailureStreak = 0;
    this.restoring = false;
    this.catchingUp = false;
    this.ownQuitAnnounced = false;
    this.restoreUnattended = false;
    this.restoredCallbacks = [];
    this.restoreQueue = [];
    this.restoreTimer = null;
    this.restoreStep = null;
    this.restoreSlot = null;
    this.engineTransport = null;
    this.engineSocketAlive = false;
    this.restoreQuiet = new Map();
    this.namesHeard = new Set();
    this.bind();
  }

  publishUserModes(): void {
    this.publish({
      type: 'usermode',
      target: this.serverTarget(),
      modes: [...this.userModes].join(''),
    });
  }

  publishAwayState(): void {
    const a = this.awayState;
    // Emit the full pair whenever we have ANY away history (since set). The
    // client uses active+since to anchor the "you went away" divider and
    // backAt to anchor the "you came back" divider, so both timestamps must
    // ship even after the user returns.
    const away = a.since
      ? {
          active: a.active,
          since: a.since,
          message: a.message,
          autoSet: a.autoSet,
          backAt: a.backAt,
        }
      : null;
    this.publish({ type: 'away-state', target: this.serverTarget(), away });
  }

  shouldPersist(event: IrcEvent): boolean {
    if (!event.target) return false;
    return !NON_PERSISTED_TYPES.has(event.type);
  }

  // Channels are case-insensitive on IRC, but servers can relay events for the
  // same channel with different casing than we joined with — DALnet echoes your
  // own JOIN as #christian (the case you sent) yet relays everyone else's
  // messages/joins/modes as the registered #Christian. The client keys buffers
  // by exact target string, so a stray case spawns a second, metadata-less
  // buffer (#268). Normalize every channel-scoped target to the case we know
  // the channel by (this.channels is keyed lowercase; .name holds the
  // first-seen/joined case) so all of a channel's events land in one buffer.
  normalizeChannelTarget(event: IrcEvent): IrcEvent {
    const target = canonicalChannelTarget(event.target, this.channels);
    if (target === event.target) return event;
    return { ...event, target };
  }

  // Patch one member's attributes on the client's nicklist. The pre-existing
  // way to push a member change was to republish the whole `names` array (see
  // the WHO ident/host backfill), which is O(members) for a one-nick edit —
  // fine once per join, wasteful for a chghost storm after a netsplit, and no
  // use at all for the silent account-notify path.
  private publishMemberUpdate(target: string, member: ChannelMember): void {
    this.publish({ type: 'member-update', target, member: memberSnapshot(member) });
  }

  // Returns the enriched, persisted event so callers can read server-stamped
  // fields (e.g. the `fromIgnored` verdict the closed-buffer NOTICE mirror needs).
  // Typed `| void` rather than `| undefined` so the many `() => void` test spies
  // that stand in for publish stay assignable.
  publish(event: IrcEvent): EnrichedEvent | void {
    if (this.disposed) return;
    event = this.statusTargeted(event);
    // Once this row is out, whatever becomes of it below.
    if (event.self && this.pendingEchoTimers.size) {
      queueMicrotask(() => this.settlePendingEcho(event));
    }
    // A replayed session is not new history: nothing it would persist is
    // wanted, while the control events (state, channel-joined, own-nick) are
    // exactly what a re-attached process needs.
    if (this.restoring && this.shouldPersist(event)) return;
    event = this.normalizeChannelTarget(event);
    const time = normalizeEventTime(event.time ?? this.lineArrivedAt?.getTime());
    if (this.shouldPersist(event) && this.alreadyPersisted(event, time)) return;
    // Only the dedupe's to read.
    if (event.replayAlso) {
      event = { ...event };
      delete event.replayAlso;
    }
    const enriched: EnrichedEvent = {
      ...event,
      userId: this.network.user_id,
      networkId: this.network.id,
      time,
    };
    // Which dedupe a replayed line gets is this connection's business, not
    // the wire's (`replay` itself rides the frame, CLIENT_PROTOCOL.md).
    delete enriched.replayAsked;

    if (this.shouldPersist(event)) {
      // Decide both per-message stamps before persisting, off cached compiled
      // rule sets (no per-message DB scan): the highlight match (matched_rule_id)
      // and the ignore verdict. A NOHIGHLIGHT ignore nulls the highlight while
      // leaving the message visible; a hide-level ignore sets from_ignored so
      // unread/highlight/search counts skip it. decideStamp gates on self/nick
      // and runs the level test first, so high-churn JOIN/PART/QUIT with no
      // matching-level rule stay cheap. See insertDecisions.ts.
      // IRCv3 reply (#993): find the line it answers now, for two things the
      // stored row can't say later — the live frame's context (what a read
      // resolves through REPLY_COL) and whether that line is ours, which makes
      // this one a highlight. No buffer yet means a first line: nothing to answer.
      const replyMsgid =
        typeof event.replyMsgid === 'string' &&
        event.replyMsgid &&
        REPLY_LINE_TYPES.includes(event.type)
          ? event.replyMsgid
          : undefined;
      let replyTo: ReplyContext | undefined;
      let replyToSelf = false;
      let replyRootMsgid: string | undefined;
      if (replyMsgid) {
        const bufferId = resolveBufferIdByNetwork(this.network.id, event.target as string);
        const parent =
          bufferId === undefined ? null : findReplyParent(this.network.id, bufferId, replyMsgid);
        replyToSelf = !!parent?.self && !event.self;
        // The top of its thread, for the thread panel (see db/index.ts).
        replyRootMsgid = replyRootFor(this.network.id, bufferId, replyMsgid);
        replyTo = { msgid: replyMsgid, parent, root: replyRootMsgid };
      }
      let matchedRuleId: number | null = null;
      let fromIgnored = false;
      try {
        const decided = decideStamp(
          {
            type: event.type,
            nick: event.nick as string | null | undefined,
            userhost: event.userhost as string | null | undefined,
            target: event.target as string,
            text: event.text as string | null | undefined,
            self: event.self as boolean | undefined,
            replyToSelf,
          },
          highlightRulesService.getCompiled(this.network.user_id, this.network.id),
          ignoreRulesService.getCompiled(this.network.user_id, this.network.id),
          isDmTargetName(event.target as string),
        );
        matchedRuleId = decided.matchedRuleId;
        replyToSelf = decided.replyToSelf;
        fromIgnored = decided.fromIgnored;
      } catch (e) {
        console.warn('[ignore/highlight] match-on-insert failed:', (e as Error)?.message || e);
      }
      // The row and the catch-up mark together (#1068, db/engineMarks.ts), when
      // the line came numbered from an engine that names its socket. Null:
      // the mark reached this seq since the check above — a predecessor still
      // finishing its last batch stored it — and nothing is written or sent.
      const inserted = this.storeUnderCatchUpMark(() =>
        insertMessage({
          networkId: this.network.id,
          target: event.target as string,
          time,
          type: event.type,
          nick: event.nick as string | undefined,
          text: event.text as string | undefined,
          kind: event.kind as string | undefined,
          self: event.self as boolean | undefined,
          extra: extractExtras(event),
          matchedRuleId,
          userhost: (event.userhost as string | null | undefined) ?? null,
          fromIgnored,
          mirrored: event.mirrored as boolean | undefined,
          notable: event.notable as boolean | undefined,
          msgid: event.msgid as string | undefined,
          replyMsgid,
          replyToSelf,
          replyRootMsgid,
        }),
      );
      if (!inserted) return;
      const { id, alt, bufferId } = inserted;
      // The first row the kept backlog stores after a hole bounds the hole.
      if (this.backlogGap && this.backlogGap.firstKeptAt === null && this.catchingUp) {
        this.backlogGap.firstKeptAt = time;
      }
      enriched.id = id;
      enriched.alt = alt;
      // The buffer the row landed in — the wire's stable identity for the
      // buffer (schema 17); rides every persisted `irc` frame.
      enriched.bufferId = bufferId;
      enriched.matched = matchedRuleId != null || replyToSelf;
      enriched.matchedRuleId = matchedRuleId;
      // The wire carries the resolved context, never the bare tag value.
      delete enriched.replyMsgid;
      if (replyTo) enriched.replyTo = replyTo;
      if (replyToSelf) enriched.replyToSelf = true;
      enriched.fromIgnored = fromIgnored;
      // A reply can put its thread on the user's followed list (they posted,
      // or were highlighted, or it's their thread), or change one already on
      // it — flag it so wsHub sends every client the new list (#1225). Someone
      // ignored never does. Only while the user keeps replies in threads, and
      // only in a channel: with the setting off nothing reads a follow, and a
      // pointer nothing moves would sit unread for as long as the lines last.
      if (
        replyRootMsgid &&
        !fromIgnored &&
        !isDmTargetName(event.target as string) &&
        cachedSetting(this.network.user_id, 'chat.threads') === true
      ) {
        try {
          const changed = noteThreadReply(this.network.user_id, bufferId, replyRootMsgid, {
            id: Number(id),
            self: !!event.self,
            highlighted: matchedRuleId != null || replyToSelf,
          });
          if (changed) enriched.threadsChanged = true;
        } catch (e) {
          console.warn('[threads] follow-on-insert failed:', (e as Error)?.message || e);
        }
      }
    }

    this.onEvent(enriched);
    return enriched;
  }

  // A STATUSMSG target (`@#chan`: the channel's ops and up, #1408) as the
  // channel its line is shown in and the rank it was for. Null for any other
  // target, and on a network that advertises no STATUSMSG. A name that is
  // itself a channel once the prefix is off: `+room` stays the `+room` channel.
  statusTarget(target: string): { channel: string; prefix: string } | null {
    const parsed = this.client.network?.extractTargetGroup?.(target);
    if (!parsed || !isChannelTarget(parsed.target)) return null;
    return { channel: parsed.target, prefix: parsed.target_group };
  }

  // Our own line to `@#chan`, as sent: its row is the channel's, marked with
  // the rank. What the network relays arrives with the prefix already off
  // (irc-framework's `group`).
  private statusTargeted(event: IrcEvent): IrcEvent {
    if (!event.self || event.statusmsg || typeof event.target !== 'string') return event;
    if (event.type !== 'message' && event.type !== 'notice' && event.type !== 'action') {
      return event;
    }
    const status = this.statusTarget(event.target);
    return status ? { ...event, target: status.channel, statusmsg: status.prefix } : event;
  }

  publishEphemeral(event: IrcEvent): void {
    if (this.disposed) return;
    event = this.normalizeChannelTarget(event);
    this.onEvent({
      ...event,
      userId: this.network.user_id,
      networkId: this.network.id,
      time: normalizeEventTime(event.time ?? this.lineArrivedAt?.getTime()),
    });
  }

  // `opts.log`: false skips the system-buffer line for this transition (the
  // state event still goes to clients); a string replaces its text. Neither
  // reaches the wire.
  // `extra.error`: why a connection attempt failed, in the words of the error
  // row the server buffer gets. ircManager keeps the last one for bouncer
  // clients (BOUNCER NETWORK's `error` attribute) until the next connect.
  setState(
    state: string,
    extra: Record<string, unknown> = {},
    opts: { log?: boolean | string } = {},
  ): void {
    const changed = this.state !== state;
    this.state = state;
    this.publish({ type: 'state', state, ...extra });
    // The XDCC queue (#1085) runs while connected: a bot forgets a request
    // when you leave, so what was out waits again for the next connect.
    // ⚠ Not when only our link to the engine went (a detach, a takeover): the
    // IRC socket, and the bot's place for us, live on.
    // A fresh registration (not a re-attach to a socket the engine kept) means
    // the bot never heard a request we think is out: it goes again, at the
    // front. Under the engine a lost socket can be re-dialed without passing
    // through 'disconnected', so this is the one place that sees it.
    if (changed && state === 'connected') {
      if (!this.restoring) this.requeueXdccOnDisconnect();
      // Now, not on the pump's tick: on a re-attach the engine delivers what
      // the bot said meanwhile right behind the registration, and its answer
      // has to find the request it answers.
      this.armXdccTimers();
      setImmediate(() => this.pumpXdccQueue());
    }
    if (changed && state === 'disconnected' && !this.engineSocketAlive) {
      this.requeueXdccOnDisconnect();
    }
    if (opts.log === false) return;
    if (typeof opts.log === 'string') {
      if (changed) this.logNet(opts.log, 'info');
      return;
    }
    // Only log on a real transition. A disconnect fires both 'socket close' and
    // 'close', each calling setState('disconnected'); without this guard the
    // system buffer gets two "Disconnected" lines per network (#355). The state
    // publish stays unconditional — re-asserting the same dot is harmless and
    // keeps a late-attaching client in sync.
    if (changed) this.logState(state, extra);
  }

  logScope(): string {
    return `net:${this.network.name}`;
  }

  // System-buffer log line tied to this network. The human-readable scope keeps
  // the network's *current* name for the raw log, but `fields.networkId` carries
  // the stable id so the client can resolve the live name at render time — the
  // scope string is frozen at write time and goes stale after a rename (#355).
  // Silent once disposed, like publish(): the socket's close still runs its
  // handlers after dispose(), and on a deletion the user row is already gone —
  // its "Disconnected" line failed the foreign key and took the process down
  // (#936). A disposal writes its own line (ircManager's "Disposing: …").
  logNet(text: string, level?: string): void {
    if (this.disposed) return;
    systemLog.log({
      userId: this.network.user_id,
      scope: this.logScope(),
      fields: { networkId: this.network.id },
      level,
      text,
    });
  }

  logState(state: string, extra: Record<string, unknown>): void {
    let text;
    switch (state) {
      case 'connecting':
        text = 'Connecting…';
        break;
      case 'connected':
        text = extra?.nick ? `Connected as ${extra.nick}` : 'Connected';
        break;
      case 'reconnecting':
        text = 'Reconnecting';
        break;
      case 'disconnected':
        text = 'Disconnected';
        break;
      default:
        text = `State: ${state}`;
    }
    this.logNet(text, state === 'disconnected' ? 'warn' : 'info');
  }

  bind(): void {
    const c = this.client;
    // Every handler registers through this but the socket's own teardown
    // ('socket close', 'close'), and none of them runs once the connection is
    // disposed (#936). A line the server sent before it read our QUIT still
    // arrives, and plenty of handlers write straight to the DB — a tracked
    // peer's QUIT writes its presence row. On a deletion the network and user
    // rows are already gone, so the write fails its foreign key, and thrown
    // from a socket event that exits the process. The teardown still runs: it
    // releases what the socket held (the identd entry, the restore slot), and
    // everything it writes goes through publish() or logNet(), both silent
    // once disposed.
    // Not an irc-framework raw middleware: middleware-handler runs the rest of
    // the dispatch inside its try/catch, so installing one would turn every
    // handler's exception into a console line instead of the fatal exit.
    const on = (event: string, listener: (payload: never) => void): void => {
      c.on(event, (payload: unknown) => {
        if (!this.disposed) listener(payload as never);
      });
    };

    // The server buffer is the authentic log of everything the server sends:
    // we default to surfacing every numeric here (welcome banner, lusers, SASL
    // confirmation, /who, /whois, /oper, /time, …) and only suppress a small
    // denylist (see isServerBufferDeniedNumeric). This is the single place that
    // sees every numeric — the 'raw' event fires for each wire line regardless
    // of whether irc-framework modeled it, so nothing vanishes the way it did
    // under the old curated allowlist (#342). Pretty surfaces (nicklist, topic
    // bar, whois modal) are rendered additively by their structured handlers.
    // Three replace the raw line here, by who asked and not by number: a WHOIS
    // the profile asked for, the topic a JOIN volunteers, and the 301 for a
    // message to a DM peer.
    on('raw', (event: { from_server: boolean; line: string }) => {
      if (!event?.from_server || typeof event.line !== 'string') return;
      // One time for everything this line produces (see lineArrivedAt). This
      // listener is registered before any bouncer client's, and irc-framework
      // runs the line's handlers synchronously once its raw listeners return
      // (connection.js emits raw, then message), so they all read this value
      // before the microtask clears it.
      this.lineArrivedAt = new Date();
      // A line the engine kept for an open batch and is delivering again
      // (#1286): what acts on a line here, at once, acted on it the first
      // time. What is only set aside here for the batch's end is set aside
      // again, the close in between having cleared it.
      this.lineKept = this.engineTransport?.deliveringKept === true;
      queueMicrotask(() => {
        this.lineArrivedAt = null;
        this.lineKept = false;
        this.replyOwner = null;
        this.ctcpAnswerer = null;
        this.ctcpFromIgnored = false;
        this.lineCommand = null;
        this.lineServerError = null;
      });
      // A ban-classified ERROR is only believed if it's the link's LAST line
      // (#651). Every server line passes through here, and for the ban line
      // itself raw fires BEFORE the parsed 'irc error' sets the flag
      // (connection.js emits raw, then message) — so a set flag seen here
      // means a LATER line arrived, the link survived, and the "ban" was
      // noise. Ordering-based, so it needs no freshness window and is immune
      // to event-loop stalls and wall-clock steps.
      if (this.pendingServerBan != null) this.pendingServerBan = null;
      let msg;
      try {
        msg = ircLineParser(event.line);
      } catch (_) {
        return;
      }
      const rawCommand = (msg?.command || '').toString();
      this.lineCommand = rawCommand;
      // Lines of one read run back to back, with no microtask between them.
      this.lineServerError = null;
      // Who this line is for, before anything reads it (see replyOwner).
      this.replyOwner = this.replies.noteServerLine(
        event.line.replace(/[\r\n]+$/, ''),
        rawCommand,
        msg?.params ?? [],
        msg?.prefix?.split('!')[0],
      );
      // Who answers a CTCP request, before any bouncer client's relay passes it
      // on (see ctcpAnswerer).
      this.ctcpAnswerer = rawCommand === 'PRIVMSG' && msg ? this.ctcpAnswererForLine(msg) : null;
      this.ctcpFromIgnored = rawCommand === 'PRIVMSG' && !!msg && this.ctcpLineFromIgnored(msg);
      // A batch's lines reach their handlers only when it ends, after the
      // microtask, so a batched request's decision waits for its handler.
      const batchRef = (msg?.tags as Record<string, string> | undefined)?.batch;
      if (this.ctcpAnswerer && batchRef) {
        let queue = this.batchedCtcpAnswerers.get(batchRef);
        if (!queue) {
          // Past the cap the oldest batch goes, most likely one the server never
          // ended. Its requests are decided again if they ever run.
          if (this.batchedCtcpAnswerers.size >= 100) {
            const oldest = this.batchedCtcpAnswerers.keys().next().value;
            if (oldest !== undefined) this.batchedCtcpAnswerers.delete(oldest);
          }
          queue = [];
          this.batchedCtcpAnswerers.set(batchRef, queue);
        }
        queue.push(this.ctcpAnswerer);
      }
      // ERR_MONLISTFULL: the network refused these nicks, so they aren't on its
      // list. irc-framework's 'irc error' for it doesn't say which. The line
      // stays out of the server buffer, since it can name a bouncer client's
      // nick and that client is sent the 734. Lurker's own nicks get a notice.
      if (rawCommand === '734') {
        const refused = String(msg?.params?.[2] ?? '')
          .split(',')
          .filter(Boolean);
        this.monitor.noteRefused(refused);
        const listLimit = msg?.params?.[1] ?? '?';
        const own = refused.filter((n) => this.isOwnMonitorNick(n));
        if (own.length > 0) {
          this.publish({
            type: 'notice',
            target: this.serverTarget(),
            nick: 'lurker',
            notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
            text: `MONITOR limit (${listLimit}) reached; live presence skipped for ${own.join(', ')}.`,
          });
        }
        // A raw MONITOR + (connect command, /quote) failed for these, as a
        // client's would.
        const rawRefused = refused.filter((n) => this.rawMonitored.has(n.toLowerCase()));
        if (rawRefused.length > 0) this.dropRawMonitors(rawRefused, listLimit);
      }
      // draft/multiline BATCH start: the logical message's msgid/@time ride
      // THIS line per the spec, and irc-framework drops them when it reduces
      // the batch to {id,type,params} — stash them for accumulateMultiline.
      // Bounded: consumed by the first fragment, cleared on socket close, and
      // capped so a server opening batches it never populates can't grow it.
      if (rawCommand === 'BATCH' && msg?.params?.[0]?.startsWith('+')) {
        if (msg.params[1] === 'draft/multiline') {
          const tags = (msg.tags ?? {}) as Record<string, string>;
          const time = tags.time || undefined;
          const msgid = tags.msgid || tags['draft/msgid'] || undefined;
          // A multiline reply's +reply rides the BATCH line too (client-only
          // tags go on the batch, like the msgid).
          const reply = replyMsgidFromTags(tags);
          // As does the channel a private answer belongs in (#1614).
          // Both names as sent: which one names a channel we are in is asked
          // when the message is whole.
          const context = channelContextTag(tags)
            ? Object.fromEntries(
                CHANNEL_CONTEXT_TAGS.filter((name) => tags[name]).map((name) => [name, tags[name]]),
              )
            : undefined;
          if (time || msgid || reply || context) {
            if (this.multilineBatchTags.size >= 100) this.multilineBatchTags.clear();
            this.multilineBatchTags.set(msg.params[0].slice(1), { time, msgid, reply, context });
          }
        }
      }
      // IRCv3 metadata (#607). Read here rather than in a parsed handler: a
      // batched line reaches its handler only when the batch ends, after the
      // microtask has cleared who asked for it, and these are mostly batched.
      // State is applied whoever asked; only the echo reads replyOwner.
      if (rawCommand === 'METADATA' || METADATA_NUMERICS.has(rawCommand)) {
        const batched = !!(msg?.tags as Record<string, string> | undefined)?.batch;
        // Not twice: a value read again would replace the one a later line
        // has set since.
        if (!this.lineKept) this.onMetadataLine(rawCommand, msg?.params ?? [], batched);
      } else if (rawCommand === 'FAIL' && (msg?.params?.[0] ?? '').toUpperCase() === 'METADATA') {
        this.onMetadataFail(msg?.params ?? []);
      } else if (rawCommand === 'REDACT') {
        // Message redaction (#1013). Read raw, like METADATA: irc-framework
        // doesn't model REDACT, and the prefix and @time are wanted whole.
        // Inside a batch (a history page, #1283) the line it deletes may be
        // in the same batch, stored only when it ends: the deletion waits.
        const ref = (msg?.tags as Record<string, string> | undefined)?.batch;
        if (ref && msg) {
          if (this.batchedRedacts.size >= 100) this.batchedRedacts.clear();
          const queue = this.batchedRedacts.get(ref) ?? [];
          queue.push(msg);
          this.batchedRedacts.set(ref, queue);
        } else {
          this.onRedactLine(msg);
        }
      } else if (rawCommand === 'FAIL' && (msg?.params?.[0] ?? '').toUpperCase() === 'REDACT') {
        this.onRedactFail(msg?.params ?? []);
      } else if (rawCommand === 'RENAME') {
        // draft/channel-rename (#858). Read raw: irc-framework doesn't model
        // RENAME, and the bouncer's own raw listener, which runs after this
        // one, has to find the channel under its new name already. Not a
        // line given a second time (#1286): the buffer has moved.
        // Nor one inside a batch: a history page that replayed an old rename
        // would move whatever holds that name today, and that cannot be undone.
        const batched = !!(msg?.tags as Record<string, string> | undefined)?.batch;
        if (!this.lineKept && !batched) this.onRenameLine(msg);
      } else if (rawCommand === 'FAIL' && (msg?.params?.[0] ?? '').toUpperCase() === 'RENAME') {
        this.onRenameFail(msg?.params ?? []);
      } else if (
        this.replyOwner === 'lurker' &&
        (rawCommand === 'BATCH' ||
          rawCommand === 'CHATHISTORY' ||
          (rawCommand === 'FAIL' && (msg?.params?.[0] ?? '').toUpperCase() === 'CHATHISTORY'))
      ) {
        // History gap-fill (#1283): the batch that answers our request, the
        // TARGETS lines inside one, a refusal. Read raw, like METADATA: the
        // batch's lines reach their handlers only when it ends. Only what
        // the router gave Lurker: a user's own CHATHISTORY is answered too,
        // and its batch is not the walk's.
        this.onChathistoryLine(
          rawCommand,
          msg?.params ?? [],
          (msg?.tags as Record<string, string> | undefined) ?? {},
        );
      }
      {
        // Every line inside the backfill's batch counts toward its page: a
        // full page means another may follow. The start of a nested batch,
        // a multiline message, counts as the one message it is; the end line
        // of that nested batch is tagged with ours too and is not a line.
        const tags = (msg?.tags as Record<string, string> | undefined) ?? {};
        const inBatch = tags.batch;
        if (
          inBatch &&
          this.replyOwner === 'lurker' &&
          !(rawCommand === 'BATCH' && (msg?.params?.[0] ?? '').startsWith('-')) &&
          this.chathistory.isOurs(inBatch)
        ) {
          const message =
            rawCommand === 'PRIVMSG' || rawCommand === 'NOTICE' || rawCommand === 'BATCH';
          this.chathistory.onBatchLine(inBatch, tags.time, message);
        }
      }
      // Capture the registration burst for bouncer attach-time replay. 001
      // starts a fresh burst (each (re)registration replaces the last), and
      // the follow-on 002–005 lines are only appended once a burst has begun
      // so a stray mid-session numeric can't graft onto a stale burst. The
      // raw line keeps its trailing CR; strip it so replay consumers get a
      // clean single-line payload.
      // CASEMAPPING capture (#707) reads the RAW 005 tokens, NOT
      // client.network.options: irc-framework pre-seeds options.CASEMAPPING
      // to 'rfc1459' in its NetworkInfo constructor, so through the options
      // bag "the server declared rfc1459" and "the server declared nothing"
      // are indistinguishable — and storing the framework default would
      // trigger a destructive registry merge on servers that declared
      // something else on a later 005 line, or nothing at all. A token seen
      // here is a declaration by construction.
      if (rawCommand === '005') {
        for (const param of msg?.params ?? []) {
          if (typeof param === 'string' && param.startsWith('CASEMAPPING=')) {
            this.adoptDeclaredCasemapping(param.slice('CASEMAPPING='.length));
          }
        }
        // The raw tokens again, for the same reason (#1320): the options bag
        // is never emptied between sockets, so a SAFERATE read there would be
        // the last server's as much as this one's.
        this.noteSafeRate(msg?.params ?? []);
      }
      const burstLine = event.line.replace(/[\r\n]+$/, '');
      if (rawCommand === '001') {
        this.registrationLines = [burstLine];
      } else if (
        this.registrationLines.length > 0 &&
        (rawCommand === '002' ||
          rawCommand === '003' ||
          rawCommand === '004' ||
          rawCommand === '005')
      ) {
        // Servers repeat these: solanum sends its whole ISUPPORT again after
        // every VERSION (show_isupport in m_version.c), and every attach would
        // replay the pile. A line the burst already holds keeps its one place,
        // moved to the end so the newest copy is the one that lands last — a
        // token that went A → B → A is back at A for the client, where dropping
        // the repeat would leave it at B.
        const payload = burstPayload(burstLine);
        const at = this.registrationLines.findIndex((l) => burstPayload(l) === payload);
        if (at !== -1) this.registrationLines.splice(at, 1);
        this.registrationLines.push(burstLine);
      }
      // Command-result errors (a failed kick / invite / mode / topic) name the
      // channel they concern, so surface them in that buffer instead of leaving
      // the user to find them in the server buffer (#434). Read off the raw
      // params rather than the parsed 'irc error' event, which mis-maps some of
      // these — see COMMAND_RESULT_ERRORS. Additive: the raw line still goes to
      // the server buffer below, the same way a join rejection does.
      //
      // channelState answers both questions at once — are we in it, and what do
      // we call it — through ONE equivalence relation. Asking isChannelJoined
      // and then letting publish() canonicalize would use two: membership folds
      // through the server's CASEMAPPING, publish()'s canonicalizer is a plain
      // toLowerCase. On an rfc1459 network (where [ \ ] ^ fold to { | } ~) a 482
      // naming #news{dev} while we're joined as #news[dev] would pass the
      // membership test and then publish a target no buffer is keyed by.
      //
      // One answering a query a bouncer client sent (`MODE #chan e`) is its own.
      const cmdError = commandResultError(rawCommand, msg?.params ?? []);
      const cmdErrorChannel = cmdError ? this.channelState(cmdError.channel) : undefined;
      if (cmdError && cmdErrorChannel && this.replyForUser()) {
        this.publish({
          type: 'error',
          target: cmdErrorChannel.name,
          text: cmdError.text,
          raw: { command: rawCommand, params: msg?.params ?? [] },
        });
      }
      // The topic the user asked for (/topic), for a channel we're in: said
      // in that channel (for the bare form, where they asked; irssi prints
      // `/topic #other` in #other too) as a status line that is not history
      // (#1270). Only theirs: the 332/333 a JOIN volunteers is
      // `unasked` and only moves the topic bar. Additive like the errors
      // above; the server's own line still goes to the server buffer.
      if (this.replyOwner === 'user') {
        const topicReply = topicReplyLine(rawCommand, msg?.params ?? [], (at) =>
          wallClockStamp(at, effectiveSetting(this.network.user_id, 'system.timezone')),
        );
        const topicChannel = topicReply ? this.channelState(topicReply.channel) : undefined;
        if (topicReply && topicChannel) {
          this.publishEphemeral({ type: 'motd', target: topicChannel.name, text: topicReply.text });
        }
      }
      // The same for a ban, exception, invite-exception or quiet list the
      // user asked for (`/mode #chan +b`, #315): each entry in the channel,
      // with who set it and when, where the server buffer has the raw line.
      // An empty list is said too, since its only line is the end. Empty is
      // the router's word for it: an end that follows a refusal (a non-op's
      // 482, then the 349 some servers still send) is the user's line too,
      // and is not a list with nothing in it.
      if (this.replyOwner === 'user') {
        const listReply = modeListReplyLine(rawCommand, msg?.params ?? [], (at) =>
          wallClockStamp(at, cachedSetting(this.network.user_id, 'system.timezone')),
        );
        const listChannel = listReply ? this.channelState(listReply.channel) : undefined;
        if (listReply && listChannel && (!listReply.end || this.replies.endedEmpty)) {
          this.publishEphemeral({ type: 'motd', target: listChannel.name, text: listReply.text });
        }
      }
      // A reply to the restore step in flight is what releases the next
      // channel's requests. Before the denylist: 366 is exactly the kind of
      // line the server buffer never shows. Only the restore's own: a bouncer
      // client's NAMES for the same channel mustn't move the step on.
      if (this.replyOwner === 'lurker') this.noteRestoreReply(rawCommand, msg?.params?.[1]);
      // The server buffer is the user's. A reply to Lurker's own query (the
      // MODE it sends on a join) or to a bouncer client's isn't history (#931).
      if (!this.replyForUser()) {
        // The restore's own replies still retire their channel's quiet mark, so
        // the user's own /topic or /mode a moment later renders.
        if (this.replyOwner === 'lurker' && RESTORE_QUIET_NUMERICS.has(rawCommand)) {
          this.isRestoreQuiet(rawCommand, rawCommand === '221' ? '*' : msg?.params?.[1]);
        }
        return;
      }
      // RPL_AWAY for a message sent to someone away: one per message, and the
      // DM already shows that they are away and why (the 'away' handler keeps
      // the message). Only for a peer whose presence is kept: the 301 a /ctcp
      // or an INVITE draws from anyone else has nowhere else to be read.
      if (
        rawCommand === '301' &&
        this.replyOwner !== 'user' &&
        this.eligiblePeer(msg?.params?.[1])
      ) {
        return;
      }
      // A WHOIS the profile asked for (`profile` on the WS `raw` command) is
      // the profile's, not the server buffer's: the whois_result carries all
      // of it. What irc-framework has no field for is kept as text and rides
      // that event as `other`, so no line a server adds is lost. Not what the
      // server buffer never showed (a WHOIS's metadata, 760). An error (401,
      // 402) is still said. Any other WHOIS prints as it always has: an MCP
      // caller reads it here, and a typed `/quote WHOIS` opens no profile.
      if (
        this.replyOwner === 'user' &&
        this.replies.lineTag === PROFILE_WHOIS &&
        (!isErrorNumeric(rawCommand) || WHOIS_MODELLED_NUMERICS.has(rawCommand))
      ) {
        if (
          !whoisLineModelled(rawCommand, msg?.params ?? []) &&
          !isServerBufferDeniedNumeric(rawCommand)
        ) {
          this.noteWhoisOther(msg?.params ?? []);
        }
        return;
      }
      // NAMES replies are denied because a joined channel's nicklist is where
      // they show. One for a channel we are not in has no nicklist to land in
      // (see 'userlist'), so it renders verbatim like any other numeric.
      const namesChannel =
        rawCommand === '353' ? msg?.params?.[2] : rawCommand === '366' ? msg?.params?.[1] : null;
      const namesElsewhere =
        typeof namesChannel === 'string' && !this.isChannelJoined(namesChannel);
      // The accept list (#206) as one line. solanum packs every nick into one
      // 281 and InspIRCd sends a 281 per nick, so collect them to the end.
      // Only where the network has caller ID: ircu's 281 and 282 are G-line
      // and jupe replies, and those stay verbatim.
      const callerId = !!this.client.network?.supports('CALLERID');
      if (rawCommand === '281' && callerId) {
        for (const param of (msg?.params ?? []).slice(1)) {
          this.acceptListNicks.push(...String(param).split(' ').filter(Boolean));
        }
        return;
      }
      // A friend we accepted ourselves who was on the list already: a re-attached
      // socket keeps its list. They're let through, which is all we wanted.
      // Not ours, then, so removing the friend mustn't take it back.
      if (rawCommand === '457' && callerId) {
        const key = foldTargetFor(this.network.id, String(msg?.params?.[1] ?? ''));
        if (this.acceptedFriends.delete(key)) return;
      }
      if (rawCommand === '456' && callerId) this.acceptListFull = true;
      if (rawCommand === '282' && callerId) {
        const nicks = this.acceptListNicks;
        this.acceptListNicks = [];
        this.publish({
          type: 'notice',
          target: this.serverTarget(),
          nick: 'lurker',
          notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
          text: nicks.length ? `Accept list: ${nicks.join(', ')}` : 'Your accept list is empty.',
        });
        return;
      }
      // A /nick the server refused, once registered: the 'nick in use' and
      // 'nick invalid' handlers say it, and where it was typed too (#816).
      if ((rawCommand === '432' || rawCommand === '433') && !this.preRegistered) {
        const refused = String(msg?.params?.[1] ?? '');
        this.nickAsked.delete(foldTargetFor(this.network.id, refused));
        const why = String(msg?.params?.[msg.params.length - 1] ?? '');
        this.lineServerError = {
          command: rawCommand,
          params: msg?.params ?? [],
          text: nickRefusalText(rawCommand, refused, why),
        };
      }
      if (isServerBufferDeniedNumeric(rawCommand) && !namesElsewhere) return;
      if (
        RESTORE_QUIET_NUMERICS.has(rawCommand) &&
        this.isRestoreQuiet(rawCommand, rawCommand === '221' ? '*' : msg?.params?.[1])
      ) {
        return;
      }
      // The topic a JOIN volunteers, for a channel we're in: the topic bar is
      // where it shows, as the nicklist is for the NAMES beside it. One the
      // user asked for (/topic) keeps its line here.
      if (
        (rawCommand === '332' || rawCommand === '333') &&
        this.replyOwner === 'unasked' &&
        this.isChannelJoined(String(msg?.params?.[1] ?? ''))
      ) {
        return;
      }
      // formatUnknownNumeric only renders 3-digit numerics (it strips the
      // leading recipient-nick param), so PRIVMSG/JOIN/NOTICE/etc. naturally
      // fall through and never pollute the server buffer.
      const text = formatUnknownNumeric(msg);
      if (!text) return;
      this.publish({ type: 'motd', target: this.serverTarget(), text });
      // An error this line is the only word of, so far: the handlers that run
      // next either place it (a channel, a DM, a toast) or leave it for
      // sayWhereAsked.
      if (isErrorNumeric(rawCommand) && !(cmdError && cmdErrorChannel)) {
        this.lineServerError = { command: rawCommand, params: msg?.params ?? [], text };
      }
    });

    // Special-case routing for two overloaded rejection numerics. The generic
    // display of unmodeled numerics now happens on the 'raw' handler above
    // (#342) — this handler only intercepts cases that belong on a channel/DM
    // surface instead of (or in addition to) the server buffer.
    on('unknown command', (cmd: { command?: string; params?: string[] }) => {
      const command = (cmd?.command || '').toString();
      const params = Array.isArray(cmd?.params) ? (cmd.params as string[]) : [];
      // Handled on the raw line (onRedactLine): nothing below applies to it.
      if (command === 'REDACT') return;
      // CHATHISTORY TARGETS lines and a FAIL CHATHISTORY are read raw too
      // (onChathistoryLine); neither is news for the server buffer.
      if (command === 'CHATHISTORY') return;
      if (command === 'FAIL' && (params[0] ?? '').toUpperCase() === 'CHATHISTORY') return;
      // These numerics arrive as [nick, <target>, reason] — usually a channel,
      // but see the nick case below.
      const channel = typeof params[1] === 'string' ? params[1] : '';
      const reason = params[params.length - 1] || null;
      // The join rejections irc-framework doesn't model arrive here rather than
      // on 'irc error' — 476 and 477 have no entry in its generics, and neither
      // does 403, which answers a JOIN without having a toast of its own. Same
      // rule as there: a rejection ends the JOIN, so the mark goes, and only a
      // numeric that can answer a JOIN clears it.
      if (
        channel &&
        isChannelTarget(channel) &&
        (joinRejectionMessage(command) || command === '403')
      ) {
        this.pendingJoins.delete(foldTargetFor(this.network.id, channel));
      }
      // Caller ID (#206): a DM the recipient's own user mode refused — +g/+G
      // (716), +R (486), or our own +g with a full accept list (494). The ircd
      // discards the message and, under echo-message, never echoes it, so
      // without this the only trace was a raw line in the server buffer.
      // Same path as 531, which is the same failure by another number.
      // Three params at least, a target and the reason: an ircd whose 486
      // names nobody would otherwise have its sentence taken for a nick.
      if (channel && !isChannelTarget(channel) && params.length >= 3) {
        const refusal = dmRefusalReason(command, channel, reason);
        if (refusal !== undefined) {
          this.handleSendRejection(channel, refusal, { command, params });
          return;
        }
        // RPL_TARGNOTIFY follows a 716 when the recipient was told. Only for a
        // message the user just said: a 716 drawn by a typing TAGMSG or a
        // /ctcp draws this too, and must not put a line in the DM.
        if (command === '717') {
          if (this.recentConversationalSend(channel)) {
            this.publish({
              type: 'motd',
              target: channel,
              text: `${channel} was told you tried to message them.`,
            });
          }
          return;
        }
      }
      // RPL_UMODEGMSG: someone tried to message us, and our +g discarded it.
      // A toast offers to accept them, and the system buffer keeps the record,
      // as an invite does. The ircd sends one a minute at most, from anyone.
      if (command === '718') {
        const caller = parseCallerIdNotice(params);
        if (caller) this.surfaceBlockedCaller(caller.nick, caller.userhost);
        return;
      }
      // ERR_NEEDREGGEDNICK (477) to a channel we're already in is a speak
      // rejection, not a join failure — surface it inline in that channel so
      // the user sees why their message didn't land, instead of a misleading
      // "Couldn't join" toast (#283). publish() canonicalizes the channel case.
      if (channel && isOverloadedSpeakRejection(command, this.isChannelJoined(channel))) {
        this.handleSendRejection(channel, reason, { command, params });
        return;
      }
      // ⚠ 477 has a THIRD meaning, found by QA against ergo 2.18 (#821): a DM
      // refused because the recipient takes messages only from registered users
      // (+R) answers 477 naming the NICK, where 531 might be expected. Nothing
      // can be joined that isn't a channel, so a 477 whose target is a nick
      // cannot be a join failure at all — it is a send rejection, and routing it
      // as one is what puts it in the DM (or, for a /ctcp, back in the buffer the
      // command came from) instead of raising "This channel requires a registered
      // nickname" as a join toast against a person.
      if (channel && !isChannelTarget(channel) && joinRejectionMessage(command)) {
        this.handleSendRejection(channel, reason, { command, params });
        return;
      }
      // Channel-join rejections irc-framework doesn't model (476/477) arrive
      // here too. Route them to the channel as an ephemeral toast so the failure
      // surfaces where the user tried to join, not buried in the server buffer
      // (#260). The client never opened the buffer (it waits for channel-joined),
      // so this is toast-only — the raw line is still logged to the server buffer
      // by the 'raw' handler, which is the additive authentic record.
      // Gated on the target really being a channel: a join rejection names one by
      // definition, and the branch above has already claimed the nick-targeted
      // 477. Without the gate this is what aimed a "couldn't join" toast at a DM.
      const joinMsg = joinRejectionMessage(command);
      if (joinMsg && channel && isChannelTarget(channel)) {
        // Refused for want of a registered nick, perhaps before NickServ has
        // answered our IDENTIFY: tried again once it has (#917).
        if (command === '477') this.noteJoinRefusedBeforeLogin(channel);
        this.publishEphemeral({
          type: 'join-error',
          target: channel,
          text: joinMsg,
          reason,
        });
        return;
      }
      // Nothing above placed it, so the server buffer has its only copy.
      this.sayWhereAsked();
    });

    // ERR_ERRONEUSNICKNAME for a /nick, once registered: the server refused
    // the nick itself. Said like the one above, and where it was typed (#816).
    // Before registration this changes nothing.
    on('nick invalid', (event: Record<string, unknown>) => {
      if (this.preRegistered) return;
      this.publish({
        type: 'notice',
        target: this.serverTarget(),
        nick: 'lurker',
        notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
        text: nickRefusalText('432', String(event?.nick ?? ''), String(event?.reason ?? '')),
      });
      this.sayWhereAsked();
    });

    // WALLOPS (#1437): a line to everyone with user mode +w, from an oper or a
    // server. It has no target, so it is the server buffer's, as in every
    // client that shows it; a notice there, so the search finds it. An ignored
    // sender's is dropped: the server buffer is past the ignore list.
    on('wallops', (event: Record<string, unknown>) => {
      const text = typeof event?.message === 'string' ? event.message : '';
      if (!text) return;
      const from = typeof event.nick === 'string' && event.nick ? event.nick : '';
      if (from && this.noticeSenderIgnored(from, event, text)) return;
      const tags = event.tags as Record<string, string> | undefined;
      this.publish({
        type: 'notice',
        target: this.serverTarget(),
        nick: from || (event.hostname as string) || 'server',
        text: `[WALLOPS] ${text}`,
        // Our own, relayed back to us, is not news.
        ...(this.isSelfNick(from) ? { notable: false } : {}),
        userhost: buildUserhost(event),
        time: tags?.time || undefined,
      });
    });

    // RPL_LOGGEDIN (900): the user identified to services mid-session (NickServ
    // or SASL). That's exactly what +R/+M channels were waiting on, so drop the
    // unsendable set and let the next message re-probe — typing resumes too (#283).
    on('loggedin', (event: Record<string, unknown>) => {
      this.loginConfirmed(typeof event?.account === 'string' ? event.account : '');
    });

    // SASL authentication failed (ERR_SASLFAIL 904 / 905, or a mechanism/account
    // problem). The stored credentials won't start working on their own, and a
    // network that requires SASL then drops the connection — so classify this as
    // terminal (unless it's a clean abort). The flag is CONSUMED at 'close':
    // whether it actually causes a disconnect is up to the server, but if the
    // socket does die we must not reconnect-loop into the same rejection (which
    // on a server that requires auth is a fast failed-login hammer). We don't
    // publish here — the server's own error/ERROR line surfaces the cause.
    on('cap nak', (event: Record<string, unknown>) => {
      const caps = (event?.capabilities as Record<string, unknown> | undefined) || {};
      for (const name of Object.keys(caps)) this.capsRefused.add(name);
    });

    // Reacting needs message-tags and echo-message, and cap-notify can grant or
    // withdraw either mid-session (irc-framework has already updated its
    // enabled set when these fire). A no-op until the burst has ended.
    on('cap ack', (event: Record<string, unknown>) => {
      this.publishReactSupportIfChanged();
      // The cap landing mid-session: a held socket a newer app REQd it on
      // (#888), or a CAP NEW. Registration already passed, so SUB now.
      const caps = (event?.capabilities as Record<string, unknown> | undefined) || {};
      if (METADATA_CAP in caps && this.sawRegistered) {
        this.subscribeMetadata();
        this.startOwnMetadataReconcile();
      }
      // The cap landing after a restore's `live` (a held socket from before
      // 2.7.0 took it on the restore's REQ): a hole the engine reported
      // waited for exactly this.
      if ('draft/chathistory' in caps && !this.catchingUp) this.fillBacklogGap();
    });
    on('cap del', () => this.publishReactSupportIfChanged());

    on('sasl failed', (event: Record<string, unknown>) => {
      const reason = (event?.reason as string | undefined) || undefined;
      if (isTerminalSaslFailure(reason)) {
        // PENDING, not terminal on sight (#617). On a network where SASL is
        // optional the server does not drop us for a failed auth, so the flag
        // used to sit there until 'registered' cleared it — and if registration
        // then stalled and the socket timed out FIRST, that unrelated transient
        // drop inherited the flag and killed auto-reconnect permanently.
        // Promoted to terminal at 'close' once the streak runs out; see
        // maybePromoteSaslFailure.
        this.saslFailureStreak += 1;
        // Which credential to go and look at depends on which one was offered:
        // under EXTERNAL there is no password to check, and the fix is at
        // NickServ, where the fingerprint has to be registered before the
        // network will recognise it. (#459)
        const usingCert = !!this.network.client_cert && !this.network.sasl_password;
        // Deliberately not "register it while connected": on a network that
        // REQUIRES SASL this rejection is what stops you connecting, so that
        // advice is a closed loop. Name the way out of it too.
        const advice = usingCert
          ? " — this network doesn't recognise your client certificate. Register its fingerprint with NickServ (CERT ADD); if that means getting in first, remove the certificate here"
          : " — check the network's account credentials";
        this.pendingSaslFailure = `SASL authentication failed${
          reason && reason !== 'fail' ? ` (${reason})` : ''
        }${advice}`;
      }
    });

    on('registered', (event: Record<string, unknown>) => {
      // First, before anything here writes: the queue reads it (sawRegistered).
      this.sawRegistered = true;
      this.replayMaxId = this.quietly(() => maxMessageId(), null);
      this.userModes.clear();
      this.lagMs = null;
      this.selfUser = null;
      this.selfHost = null;
      this.publishLineBudgetIfChanged();
      // A full, registered connection is the only signal that the network is
      // genuinely reachable again — reset the backoff so a later drop starts a
      // fresh, fast retry ladder instead of inheriting a long prior interval.
      this.reconnectAttempt = 0;
      // Clear any terminal classification too: if a SASL failure or a ban-looking
      // error was flagged but we registered anyway (e.g. the server didn't drop
      // us for it), it clearly wasn't fatal — a later transient drop must still
      // auto-reconnect rather than inherit a stale give-up flag.
      this.terminalDisconnect = null;
      this.pendingSaslFailure = null;
      this.pendingServerBan = null;
      // Registering is the proof the credentials aren't fatal here (the network's
      // SASL is optional, or they started working) — so the streak starts over.
      this.saslFailureStreak = 0;
      // Fresh registration means a new socket — forget per-connection send
      // state so speak permission is re-probed and stale attribution can't leak
      // across the reconnect (#283).
      this.resetSendState();
      // From here on, 'nick in use' is the user's /nick attempt — not us racing
      // to register. Freeze the fallback ladder.
      this.preRegistered = false;
      // irc-framework's command-handler fires its 'all' proxy (which routes
      // events to us via the client) BEFORE its own specific-event listener
      // that updates `c.user.nick` to the registered nick. So at this moment
      // `c.user.nick` is still the configured primary — useless for detecting
      // fallback. Take the confirmed nick straight from the RPL_WELCOME payload.
      const registeredNick = (event?.nick as string | undefined) || c.user.nick;
      // Record the live nick BEFORE setState below — that publish triggers a
      // synchronous snapshot (wsHub re-snapshots on 'connected'), and snapshot()
      // must report the registered nick, not the stale c.user.nick (#362).
      this.currentNick = registeredNick;
      const fallbackUsed = this.nickAttempt > 0 && registeredNick !== this.network.nick;
      this.startLagPinger();
      // Hydrate the DM-peer tracking set from open DM buffer rows. Closed DMs
      // explicitly opted out, so we don't track them until the user reopens.
      // Filtering here (not later) means we never write peer_presence_state
      // rows for closed buffers in the first place.
      this.trackedPeers.clear();
      try {
        for (const buf of listOpenDms(this.network.id)) {
          // A notice-only buffer (NickServ/ChanServ, #439) is not a real DM —
          // don't seed it into MONITOR or it consumes presence slots and shows
          // a bogus presence dot for a service. Seed actual conversations AND
          // empty just-opened DMs (same intent test as probePresence), so a
          // reconnect doesn't strand a fresh query's presence dot.
          if (
            !hasConversationForTarget(this.network.id, buf.target) &&
            hasMessageForTarget(this.network.id, buf.target)
          ) {
            continue;
          }
          // ⚠⚠ Belt to kindForTarget's braces. This loop reads listOpenDms —
          // raw SQL on `kind = 'dm'` — so it never passes through a shape
          // predicate, and it runs on EVERY reconnect with no user action. A
          // `=nick` row minted before the 'dcc' kind existed would still be
          // 'dm' here and would seed `MONITOR + =nick` upstream.
          if (isDccChatTarget(buf.target)) continue;
          this.addPeerReason(buf.target.toLowerCase(), 'dm');
        }
        this.sweepUntrackedPresenceRows();
      } catch (e) {
        console.warn('[presence] hydrate failed:', (e as Error)?.message || e);
      }
      // On a restore the 001 being replayed carries the nick the socket
      // REGISTERED with, which the NICK line right behind it may change; the
      // engine hook already logged "Re-attached … as <live nick>", so this
      // transition goes to clients only.
      this.setState('connected', { nick: registeredNick }, { log: !this.restoring });
      // IRCv3 metadata (#607): say which keys we want. On a restore too — a
      // repeated SUB is the sync (see subscribeMetadata).
      this.subscribeMetadata();
      // Then our own saved profile (#1189), set again on a fresh registration
      // only: a re-attached socket kept what it was told, and every change
      // since went out on it live. It's still LISTed, to know what it holds.
      this.startOwnMetadataReconcile(!this.restoring);
      // Defer the MONITOR + handshake until ISUPPORT tells us the server
      // supports it (same pattern the nick-regain watch uses). 005 always
      // follows 001, so the 'server options' handler trips shortly after.
      // Without MONITOR there is no presence tracking on this network —
      // by design, no WHOIS fallback.
      this.pendingMonitorSeed = true;
      if (fallbackUsed) {
        this.publish({
          type: 'notice',
          target: this.serverTarget(),
          nick: 'lurker',
          notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
          text: `Connected as ${registeredNick} (configured nick ${this.network.nick} was unavailable).`,
        });
        // Defer the MONITOR + handshake until ISUPPORT tells us the server
        // supports it. 005 always follows 001, so the 'server options' handler
        // below will trip soon.
        this.regainNick = this.network.nick;
        this.pendingRegainSetup = true;
      }
      // Summary line for CAP negotiation. irc-framework doesn't re-emit the
      // CAP LS/REQ/ACK wire lines individually, but by the time 'registered'
      // fires the negotiated set is final on network.cap.enabled.
      try {
        const enabled = (c.network?.cap?.enabled || []).toSorted();
        if (enabled.length > 0) {
          this.publish({
            type: 'motd',
            target: this.serverTarget(),
            text: `Negotiated capabilities: ${enabled.join(' ')}`,
          });
        }
      } catch (_) {
        /* ignore */
      }
      try {
        highlightRulesService.upsertAutoNickRule(
          this.network.user_id,
          this.network.id,
          registeredNick,
        );
      } catch (e) {
        console.warn('[highlight] failed to upsert auto nick rule:', (e as Error)?.message || e);
      }
      // Re-assert /away on reconnect so the IRC server keeps showing us as
      // away — both manual and auto-away. For auto, if a client returns soon
      // after, the socket-reconnect path runs clearAway({autoSet:true}) and
      // clears it cleanly; if not, staying away across an IRC blip is the
      // correct behavior.
      // Not on a restore: that socket has been told before, and whatever changed
      // while the link was down goes out when the restore completes ('restored').
      if (this.awayState.active && this.awayState.message && !this.restoring) {
        this.sendAwayState();
      }
      // IRCCloud-style "commands to run on connect" — newline-delimited raw
      // IRC lines fired after 001. `WAIT <seconds>` pauses before the next
      // command (e.g. waiting for NickServ identify to take effect before
      // joining +r channels). Re-runs on every reconnect by design.
      // Not on a re-attach: the socket already ran them (NickServ is already
      // satisfied, and a WAIT-delayed JOIN would join what we are in). The
      // user modes go first, so a connect command can still override them.
      if (!this.restoring) {
        this.replayUserModes();
        this.runConnectCommands();
      }
    });
    c.on('close', () => {
      // Final safety net (clean disconnect/dispose may not always emit
      // 'socket close'); unregisterIdent is idempotent.
      unregisterIdent(this.identdId);
      this.identdId = null;
      this.userModes.clear();
      // Every query went with the socket. A bouncer client still waiting on one
      // is sent its end numeric.
      this.replies.reset();
      // Our link to the engine, not the socket: the walk waits for the
      // re-attach. The socket: the walk went with it.
      if (this.engineSocketAlive) this.chathistory.suspend();
      else this.chathistory.reset();
      this.pendingBackfill.clear();
      this.batchedRedacts.clear();
      this.replayBatches.clear();
      this.multilineBatches.clear();
      this.multilineBatchTags.clear();
      this.whoisOther.clear();
      // Nobody is present now; the records stay as last known (#1246) and
      // the next registration's SYNCs refresh those still there (#607).
      this.markAllMetadataAbsent();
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
      this.acceptListNicks = [];
      this.batchedCtcpAnswerers.clear();
      // Echo-correlation state is per-socket: no echo can arrive for a line
      // sent on the dead socket.
      this.sentCiphertext.length = 0;
      this.lastAdoptedSelfMsgid = null;
      // CTCP routing/limit state is per-socket: a stale outstanding entry would
      // mis-route a same-type reply on the new socket, and a drained limiter
      // would drop the new socket's first probes. Reset both (#263).
      this.ctcpOutstanding.clear();
      this.ctcpLimiter = new RateLimiter();
      // The socket is gone, and what waited was meant for it: dropped, and
      // each line's sender told. Unless the engine still holds the socket and
      // only our link to it is gone (engineSocketAlive): then the lines wait
      // for the re-attach, and a redial drops them (onEnginePhase 'dialing').
      this.sawRegistered = false;
      if (!this.engineSocketAlive) {
        this.forgetLogin();
        this.sendPacer.drop();
        this.clearTyping();
      }
      this.stopLagPinger();
      this.cancelPendingConnectCommands();
      this.resetRestoreState();
      this.lagMs = null;
      // Next socket starts a fresh fallback ladder from the configured nick.
      this.preRegistered = true;
      this.nickAttempt = 0;
      // Drop the regain watch — the new socket will re-evaluate from scratch
      // after re-registering. (MONITOR state is server-side and dies with the
      // connection, so no explicit `MONITOR -` is needed here.)
      this.regainNick = null;
      this.pendingRegainSetup = false;
      // Same for the DM peer watches: server-side MONITOR list dies with
      // the socket, so the next 'server options' will re-seed from scratch.
      // The DB-backed peer_presence_state survives so reconnect can render
      // "X went offline at <prior time>" markers without losing the anchor.
      this.useMonitor = false;
      this.monitorLimit = 0;
      this.pendingMonitorSeed = false;
      this.monitor.reset();
      this.isupportComplete = false;
      // The next socket's server says for itself whether it flood-kills. The
      // same socket, held by the engine while only our link to it dropped,
      // has said so already (noteSafeRate).
      if (!this.engineSocketAlive) {
        this.safeRateTokens.clear();
        this.safeRateHeardLive = false;
      }
      // The next snapshot sends a null spec (clientModeSpec), so the burst's
      // end must send a frame even if the network's spec hasn't changed.
      this.publishedModeSpec = null;
      this.publishedTagSupport = null;
      this.publishedUserhostBytes = null;
      this.rawMonitored.clear();
      // Safety-net presence sweep. The primary one runs in 'socket close',
      // which fires on every disconnect (including auto-reconnect blips), so it
      // has almost always swept already by the time this terminal 'close'
      // fires. This covers any clean-close path that somehow skipped it;
      // markAllPeersOffline is idempotent and disposed-guarded, so the double
      // call is a no-op.
      if (this.engineSocketAlive) {
        // The IRC socket is alive in the engine; only our side ended. Go
        // straight back to CONNECT (the engine answers ATTACH if it still holds
        // the socket, and dials if it doesn't — the normal handlers take either)
        // unless this was a takeover, which is someone else's connection now.
        this.engineSocketAlive = false;
        this.reattachSoon();
        return;
      }
      this.markAllPeersOffline();
      this.setState('disconnected');
      // Safety net, like the sweep above: 'socket close' has almost always
      // forgotten the channels already, and a second call is a no-op.
      this.forgetJoinedChannels();
      // Decide, now that we know WHEN the socket died, whether a SASL rejection
      // (#617) or a ban-classified ERROR (#651) earlier in this connection is
      // what killed it.
      this.maybePromoteSaslFailure();
      this.maybePromoteServerBan();
      // 'close' is now the single terminal socket-death event (irc-framework's
      // auto_reconnect is disabled, so it no longer retries internally): decide
      // here whether to schedule our own backoff retry. Runs after the state/
      // presence cleanup above so a reconnect starts from a swept slate.
      this.scheduleReconnectIfWarranted();
    });

    // ERR_NICKNAMEINUSE while we're still racing to register. Climb the
    // fallback ladder (nick1, nick2, …, nick9) until the server accepts a
    // NICK or we exhaust attempts. Post-registration hits are user-driven
    // /nick attempts — surface a notice and leave the user in control.
    on('nick in use', (event: Record<string, unknown>) => {
      const requested = (event?.nick as string) || '';
      if (!this.preRegistered) {
        this.publish({
          type: 'notice',
          target: this.serverTarget(),
          nick: 'lurker',
          notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
          text: nickRefusalText('433', requested, ''),
        });
        this.sayWhereAsked();
        return;
      }
      const next = computeFallbackNick(this.network.nick, this.nickAttempt);
      this.nickAttempt += 1;
      if (!next) {
        this.publish({
          type: 'error',
          target: this.serverTarget(),
          text: `Nick ${this.network.nick} and all numeric fallbacks are taken; giving up. Edit the network to pick a different nick.`,
        });
        try {
          this.client.quit('No available nickname');
        } catch (_) {
          /* ignore */
        }
        return;
      }
      try {
        this.withPriority('high', () => this.client.changeNick(next));
      } catch (_) {
        /* ignore */
      }
    });

    // ISUPPORT (numeric 005) — irc-framework re-emits this once per line as
    // it accumulates options. We use it to defer MONITOR-dependent setup
    // (nick-regain watch + DM-peer presence watch) until ISUPPORT confirms
    // the server actually supports MONITOR. The token shows up as
    // options.MONITOR === '100' (the per-connection watch limit). Without
    // this guard we'd send `MONITOR +` blind and trigger 421 on older
    // ircds, which our 'irc error' path surfaces to the user.
    on('server options', () => {
      this.publishModeSpecIfChanged();
      this.publishReactSupportIfChanged();
      // A HOSTLEN changes the worst case while our own host is unknown.
      this.publishLineBudgetIfChanged();
      // 005 lines arrive in multiple bursts; this handler fires once per
      // line as irc-framework accumulates options. The MONITOR token isn't
      // necessarily in the first line, so only act when we transition
      // from "MONITOR unknown" to "MONITOR confirmed supported". If
      // MONITOR never appears, the deferred flags stay pending forever
      // (harmless — they're just booleans, and trackDmPeer's per-add path
      // also checks useMonitor before sending).
      const opts = this.client.network?.options || {};
      const limit = monitorLimitFromIsupport(opts.MONITOR);
      if (limit === 0 || this.useMonitor) return;
      this.useMonitor = true;
      this.monitorLimit = limit;
      if (!this.restoring) {
        const cap = limit === Infinity ? 'no watch limit' : `watch limit ${limit}`;
        this.logNet(`MONITOR (IRCv3 presence) supported, ${cap}`);
      }
      // The regain nick goes on the list with the seed (ownMonitorNicks).
      this.pendingRegainSetup = false;
      if (this.pendingMonitorSeed) {
        this.pendingMonitorSeed = false;
        const seedCount = this.monitoredNicks().length;
        if (seedCount > 0) {
          this.logNet(
            `Seeding MONITOR with ${seedCount} nick${seedCount === 1 ? '' : 's'} (DM peers)`,
          );
        }
      }
      this.seedMonitorWatch();
    });

    // RPL_MONONLINE — peers in our MONITOR watch list that are currently
    // online. Fires both on initial seed (server replies with the current
    // state of each newly-added nick) and live when a watched peer
    // connects. The regain handler doesn't react to online events, so
    // there's no conflict to filter.
    on('users online', (event: Record<string, unknown>) => {
      // irc-framework raises this for an ISON reply (303) as well as MONITOR's
      // 730, with the same payload. ISON is a poll (/ison, or a bouncer client's
      // notify list on a network without MONITOR) and nothing on such a network
      // ever marks the peer offline again, so a tracked DM peer would read
      // online long after they'd gone (#933). Presence is MONITOR's alone.
      if (this.lineCommand === '303') return;
      const nicks: string[] = Array.isArray(event?.nicks) ? (event.nicks as string[]) : [];
      this.monitor.noteStatus(
        nicks.filter((n) => typeof n === 'string'),
        true,
      );
      // The list also holds bouncer clients' nicks; log only Lurker's own.
      const own = nicks.filter((n) => this.isOwnMonitorNick(n));
      if (own.length > 0) {
        this.logNet(`Presence: ${own.join(', ')} online`);
      }
      for (const nick of nicks) {
        if (typeof nick === 'string') this.markPeerEvent(nick, 'online');
      }
    });

    // RPL_MONOFFLINE: a nick we're MONITORing has gone offline. Two
    // consumers share this event:
    //   1. Nick-regain — if the offline nick is the primary we're trying
    //      to reclaim, race to grab it before someone else does.
    //   2. DM peer presence — for any tracked DM peer that just went
    //      offline, write the transition. The two consumers never conflict:
    //      the regain target is never one of our own DM peers, and the
    //      tracked-peer gate inside markPeerEvent filters out anything else.
    on('users offline', (event: Record<string, unknown>) => {
      const nicks: string[] = Array.isArray(event?.nicks) ? (event.nicks as string[]) : [];
      this.monitor.noteStatus(
        nicks.filter((n) => typeof n === 'string'),
        false,
      );
      const own = nicks.filter((n) => this.isOwnMonitorNick(n));
      if (own.length > 0) {
        this.logNet(`Presence: ${own.join(', ')} offline`);
      }
      if (this.regainNick) {
        const target = this.regainNick.toLowerCase();
        if (nicks.some((n) => typeof n === 'string' && n.toLowerCase() === target)) {
          try {
            this.withPriority('high', () => this.client.changeNick(this.regainNick!));
          } catch (_) {
            /* ignore */
          }
        }
      }
      for (const nick of nicks) {
        if (typeof nick === 'string') this.markPeerEvent(nick, 'offline');
      }
    });

    on('pong', (event: Record<string, unknown>) => {
      const token = event?.message as string | undefined;
      if (!token || token !== this.lagPendingToken) return;
      this.lagMs = Math.max(0, Date.now() - this.lagPendingSentAt);
      this.lagPendingToken = null;
      this.lagPendingSentAt = 0;
      this.publishLag();
    });
    // irc-framework's net transport stashes socket-level errors (DNS lookup
    // failures, ECONNREFUSED, TLS handshake errors, etc.) in last_socket_error
    // and hands them to the close handler instead of emitting 'error', so this
    // is the only place we get to see why the connection actually died. Without
    // surfacing it to the server buffer the user just sees a red dot and no
    // log line.
    c.on('socket close', (err: Record<string, unknown>) => {
      const engineCode = engineCloseCode(err);
      if (
        engineCode === ENGINE_CLOSE.LINK_LOST ||
        engineCode === ENGINE_CLOSE.TAKEN_OVER ||
        engineCode === ENGINE_CLOSE.DETACHED
      ) {
        // Not the IRC socket. Our link to the engine dropped (the socket is
        // still held; 'close' re-attaches), a newer app process claimed the
        // connection (it lives on, elsewhere), or we let go on purpose at
        // shutdown (the next process picks it up). Nothing about the network
        // changed: no presence sweep — which would fire a "came online" push
        // for every favorited peer on the next attach — and no error row.
        this.engineSocketAlive = true;
        if (engineCode === ENGINE_CLOSE.TAKEN_OVER) {
          this.intentionalDisconnect = true;
          this.setState('disconnected');
          this.logNet('Another Lurker process took over this connection', 'warn');
          this.onTakenOver?.();
        } else if (engineCode === ENGINE_CLOSE.DETACHED) {
          this.setState('disconnected', {}, { log: DETACHED_LOG });
        } else {
          // `engineLink`: the IRC socket is up, only our link to it is gone, so
          // a bouncer client hears nothing about it (services/bouncer.ts).
          this.setState('reconnecting', { engineLink: true });
        }
        return;
      }
      const errorText =
        err && (err.message || err.code)
          ? formatSocketCloseErrorMessage(
              err,
              `${this.network.host}:${this.network.port}`,
              this.network.trusted_certificates !== 0,
            )
          : null;
      this.setState('disconnected', errorText ? { error: errorText } : {});
      // The IRC socket itself is gone (the engine-link cases returned above),
      // and the channels we were in went with it.
      this.forgetJoinedChannels();
      // Our socket to this network just dropped — from our vantage point every
      // peer we track here is now unreachable, so mark them all offline. This is
      // the fix for the "stuck online" gap on networks without MONITOR: if a
      // peer quit while we were disconnected we never saw their QUIT, but our own
      // disconnect is a discontinuity we DO observe, so we stop asserting a stale
      // 'online'. 'socket close' is the hook because it fires first and carries
      // the socket-level error. (Historically it also mattered that 'socket
      // close' fired on auto-reconnect blips while 'close' was terminal; now that
      // Lurker owns reconnect and irc-framework's auto_reconnect is off, BOTH
      // fire on every drop — but 'socket close' remains the right sweep point.)
      // On reconnect the peers we can still observe are re-lit (MONITOR re-seed +
      // WHO-on-join); the rest stay honestly offline. No came-online suppression
      // — a reconnect re-firing "came online" for peers still around is the honest
      // signal, and toasts are already rate-limited.
      this.markAllPeersOffline();
      // The server's caller-ID accept list went with the socket (#1181).
      this.resetAcceptState();
      // Release this socket's identd mapping (a reconnect re-registers via the
      // 'raw socket connected' handler above and gets a fresh handle).
      unregisterIdent(this.identdId);
      this.identdId = null;
      if (errorText) {
        this.publish({
          type: 'error',
          target: this.serverTarget(),
          text: errorText,
        });
        // 'warn', like the Disconnected line: this fires on every dropped or
        // refused socket, and the error row above already marks the server
        // buffer unread. The system buffer only keeps the record (#1036). When
        // reconnecting gives up, scheduleReconnectIfWarranted and
        // stopReconnecting log at 'error' instead, as does a blocked connect.
        this.logNet(errorText, 'warn');
      }
    });
    // The 'reconnecting' state + notice are now emitted by our own controller
    // (scheduleReconnectIfWarranted), not the library: irc-framework's
    // auto_reconnect is disabled, so it never fires a 'reconnecting' event.
    // On an attach the state still transitions (clients need the dot), but
    // "Connecting…" in the system buffer would describe a connect that isn't
    // happening; the manager already said "Attaching…" and the engine hook
    // says "Re-attached" when it lands.
    on('connecting', () => {
      // Re-attaching to a connection the engine still holds isn't the network
      // connecting: the same flag, and the same silence for bouncer clients.
      const held = this.engineHoldsUs();
      this.setState('connecting', held ? { engineLink: true } : {}, { log: !held });
    });

    // Diagnostic: 'ping timeout' fires when nothing has come from the server
    // for `ping_timeout` seconds (ircPingTiming) — then the connection QUITs
    // (ending the socket with NO socket error, so the disconnect otherwise
    // surfaces as a bare "Disconnected" with no cause) and our controller
    // schedules the reconnect from 'close'. It lands here only after a probe
    // PING went unanswered, so a stalled event loop doesn't (#1074,
    // stallAwarePingTimeout.ts).
    // Deliberately does NOT publish() a notice (which inserts a message row +
    // fanOuts to every socket): a server-side outage trips this on every network
    // on it at once, and a stall that outlasts its probe on every network the
    // user has. logNet is a single lightweight systemLog line (visible in the
    // app's system buffer), and console.warn lands in `docker logs` next to any
    // [event-loop] stall line for correlation.
    on('ping timeout', () => {
      const text = `Ping timeout — ${this.network.host} went silent and didn't answer a PING; reconnecting.`;
      this.logNet(text, 'warn');
      console.warn(`[irc] ping timeout on network ${this.network.id} (${this.network.host})`);
    });

    // Once the socket is up (after the TLS handshake), the ping timeout above
    // owns the question of a silent server, so the socket's own idle timeout
    // (ping_interval + ping_timeout, net.js) comes off. It was there to bound
    // the dial and the handshake, and after them it only ever fires when the
    // event loop stalled: the lag pinger writes every 30 s, and a write resets
    // it. Like the ping timer, it fires after a stall before the lines waiting
    // in the socket are read, and it closes without a probe (#1074).
    on('socket connected', () => {
      netSocketOf(this.client)?.setTimeout(0);
    });

    // Built-in identd: the moment the raw socket connects, register this
    // connection's full 4-tuple (both addresses + both ports) → this user's ident
    // so the identd server (services/identd.ts) can answer the IRC server's :113
    // callback. Without it a multi-user gateway's users are indistinguishable
    // (and unverified) behind one shared IP.
    //
    // This MUST run on 'raw socket connected' (the bare TCP connect, before any
    // TLS handshake) and not 'socket connected' (which irc-framework emits from
    // the transport's 'open'/'secureConnect' — i.e. AFTER the handshake). The
    // IRC server fires its ident query the instant it accepts our TCP
    // connection, concurrently with the TLS handshake, so a post-handshake
    // registration races the callback: on TLS networks the query frequently
    // arrives first and identd answers NO-USER. irc-framework hands us the
    // underlying socket here for exactly this purpose (its own comment:
    // "ideal to read socket pairs for identd"); localPort is already populated
    // at TCP-connect time on both plaintext and TLS sockets.
    on(
      'raw socket connected',
      (socket?: {
        localAddress?: string;
        localPort?: number;
        remoteAddress?: string;
        remotePort?: number;
      }) => {
        // Register whenever EITHER ident mode is active: the in-process identd
        // answers :113 from this map, and the oidentd shared-daemon mode renders
        // the same map to a config file. Skip only when neither is on.
        if (!isIdentConfigured()) return;
        // In engine mode the engine holds the socket and registered the ident
        // when it dialed; this process serves no identd.
        if (engineConfigured()) return;
        // ⚠ Through a proxy, identd is unanswerable and the entry would be a
        // lie (#303). The ircd sends its RFC 1413 query to the address it SEES,
        // which is the proxy's — it never reaches us, and the 4-tuple here is
        // ours-to-the-proxy, so it could not match the query even if it did.
        // Registering anyway would leave a map entry that looks configured and
        // answers nothing.
        if (this.proxyConfig()) return;
        // The full 4-tuple identifies the connection to the identd server; the
        // ports alone are ambiguous (see identd.ts). Both addresses and ports
        // are already populated at TCP connect.
        const localPort = socket?.localPort;
        const remotePort = socket?.remotePort;
        if (!localPort || !remotePort) return;
        // The ident comes from the ACCOUNT, not from this network's username or
        // nick — those are the user's to retype at will, and an ident a user can
        // choose can't attribute anything (#643). See shared/ident.ts.
        const account = findUserById(this.network.user_id);
        this.identdId = registerIdent({
          localAddress: socket.localAddress || '',
          localPort,
          remoteAddress: socket.remoteAddress || '',
          remotePort,
          ident: (this.identdIdent = deriveIdent({
            nodeMode: isNodeMode(),
            accountUsername: account?.username || '',
            accountIdent: account?.ident || null,
          })),
        });
      },
    );

    // RPL_UMODEIS arrives when the server sends our current umode (e.g. on
    // login or in response to /MODE <self>). irc-framework normalises it to
    // 'user info' with the raw mode string ('+iwx').
    on('user info', (event: Record<string, unknown>) => {
      if (!this.isSelfNick(event.nick as string)) return;
      this.userModes = new Set(((event.raw_modes as string) || '').replace(/^[+-]/, '').split(''));
      this.publishUserModes();
    });

    // irc-framework fires 'user updated' for both CHGHOST (ident/host change)
    // and SETNAME (realname change). The cloaked-vhost case after SASL on
    // Libera arrives as a CHGHOST, but only when we've requested the chghost
    // cap (see the client constructor).
    //
    // Requesting that cap makes the server STOP sending the fake QUIT/rejoin
    // pair it uses to describe a host change to clients that lack it. So until
    // #591 this handler's self-only guard meant third-party host changes
    // rendered as literally nothing — strictly less than a client with no
    // IRCv3 support at all. CHGHOST arrives once, globally; every reference
    // client (weechat irc-protocol.c, irssi massjoin.c, halloy, thelounge)
    // fans it out to each channel the user shares with you, updates the
    // nicklist host there, and renders ONE native line. No client synthesizes
    // the fake QUIT/rejoin — that's a server/bouncer compat shim (znc does it
    // only when relaying to a downstream that didn't negotiate the cap).
    // 396 RPL_HOSTHIDDEN / RPL_VISIBLEHOST: our displayed host changed — a cloak
    // or vhost applied after we connected (+x, a NickServ IDENTIFY), on a
    // network or connection without CHGHOST. The line budget (#1043) follows.
    on('displayed host', (event: Record<string, unknown>) => {
      if (this.isSelfNick(event.nick as string)) {
        this.learnSelf(undefined, event.hostname as string | undefined);
      }
    });

    on('user updated', (event: Record<string, unknown>) => {
      if (!event || !event.nick) return;
      if (!event.new_hostname && !event.new_ident) return; // SETNAME — not ours
      const eventNick = event.nick as string;
      const lower = eventNick.toLowerCase();
      const isSelf = this.isSelfNick(lower);
      // CHGHOST only carries the half that changed on some ircds; fall back to
      // the previous value so the mask we store and show is always complete.
      const newIdent = (event.new_ident as string) || (event.ident as string) || '';
      const newHost = (event.new_hostname as string) || (event.hostname as string) || '';
      const mask = newIdent ? `${newIdent}@${newHost}` : newHost;
      if (!mask) return;

      if (isSelf) {
        this.learnSelf(newIdent, newHost);
        // Keep the long-standing server-buffer line for your own host change —
        // it's the SASL-cloak confirmation, and it belongs where you'll see it
        // even when you share no channels yet.
        this.publish({
          type: 'motd',
          target: this.serverTarget(),
          text: `Your hostmask: ${mask}`,
        });
      }

      const oldUserhost = buildUserhost(event);
      for (const ch of this.channels.values()) {
        const member = ch.members.get(lower);
        if (!member) continue;
        // Update the stored mask, not just the rendered line. thelounge is the
        // cautionary case here: it prints the line but has no host field on its
        // user model, so its nicklist stays stale — the exact complaint in #591.
        member.user = newIdent || member.user;
        member.host = newHost || member.host;
        this.publish({
          type: 'chghost',
          target: ch.name,
          nick: eventNick,
          userhost: oldUserhost,
          newIdent,
          newHost,
          time: event.time,
        });
        this.publishMemberUpdate(ch.name, member);
      }
    });

    // account-notify. Deliberately silent: no channel line, nicklist/hover
    // only. On Libera (and most Atheme networks) identifying to services fires
    // ACCOUNT and CHGHOST back to back, so rendering both would mean two lines
    // per identify in every shared channel. chghost earns its line because it
    // regressed against the no-cap baseline (#591); this never showed anything.
    // halloy and gamja both treat ACCOUNT as a pure state update too.
    on('account', (event: Record<string, unknown>) => {
      if (!event || !event.nick) return;
      const eventNick = event.nick as string;
      const lower = eventNick.toLowerCase();
      const account = normalizeAccount(event.account);
      // Our own login, on a network that sends no 900 for one made through
      // NickServ: ergo answers with a notice and this (#1412).
      // An `ACCOUNT *` of our own is the logout.
      if (this.isSelfNick(eventNick)) {
        if (account) this.loginConfirmed(account);
        else if (account === null) this.loggedInOnSocket = false;
      }
      for (const ch of this.channels.values()) {
        const member = ch.members.get(lower);
        if (!member) continue;
        member.account = account;
        this.publishMemberUpdate(ch.name, member);
      }
      // A peer we share no channel with reaches us here too, under
      // extended-monitor, and a logout is as much news as a login.
      this.noteHeardAccount(eventNick, event.account, true);
    });

    on('motd', (event: Record<string, unknown>) => {
      // The MOTD, or its absence, ends the registration burst after every 005.
      this.isupportComplete = true;
      // History gap-fill (#1283): which conversations had a line while we were
      // off the network. Once per registration, now that the 005 named the
      // limit. Not on a restore's replayed MOTD: the engine held the lines.
      if (!this.restoring && this.capEnabled('draft/chathistory')) {
        this.chathistory.registered(
          Date.now(),
          this.quietly(() => newestConversationTimes(this.network.id), new Map()),
        );
      }
      this.publishModeSpecIfChanged();
      this.publishReactSupportIfChanged();
      // irc-framework also fires 'motd' for ERR_NOMOTD (no MOTD configured)
      // with `error` instead of `motd`, and for servers with an empty MOTD
      // file `motd` is just ''. Skip the blank-line publish either way.
      const text = (event.motd as string) || (event.error as string) || '';
      if (!text.trim()) return;
      this.publish({ type: 'motd', target: this.serverTarget(), text });
    });

    on('message', (event: Record<string, unknown>) => {
      // A history replay (#1283): the lines of a CHATHISTORY batch we asked
      // for (chathistoryBackfill.ts), or a network's own playback at attach
      // (ZNC core wraps its buffer in `znc.in/playback`; ergo and soju replay
      // only to a client without the history cap). Stored by the same path as
      // a live line, deduped against what the buffer already holds
      // (alreadyPersisted), at its original time, and marked `replay` so
      // nothing treats it as news: no push or toast (wsHub.decorateMessage),
      // no presence, no DM peer tracking, no caller-ID bookkeeping. Until
      // 2.7.0 these batches were dropped whole, as the only way to keep a
      // replay from storing every line twice.
      const batchType = batchTypeOf(event);
      const replay = isHistoryReplayBatch(batchType);
      // Asked for by the gap-fill, as against pushed by the network: it
      // decides which rows the dedupe may match (alreadyPersisted).
      const replayAsked =
        replay && this.chathistory.isOurs((event.batch as { id?: string } | undefined)?.id);
      const replayFlags = replay
        ? { replay: true, ...(replayAsked ? { replayAsked: true } : {}) }
        : {};
      // A `draft/multiline` batch is one logical message fragmented across N
      // PRIVMSGs (#381). Buffer the fragments and flush a single reassembled
      // message on 'batch end draft/multiline' instead of rendering N lines.
      if (batchType === 'draft/multiline') {
        this.accumulateMultiline(event);
        return;
      }
      // FiSH (#1607): a `+OK` line under a name with a key is read here, once,
      // and `event.message` becomes what was said, so everything below (the
      // ignore list, highlights, the adoption of our own echo) sees the text.
      const fish = this.readFish(event, replay);
      if (fish === null) return;
      const me = this.currentNick;
      const eventNick = event.nick as string | undefined;
      const eventTarget = event.target as string | undefined;
      const eventHostname = event.hostname as string | undefined;
      const eventMessage = event.message as string | undefined;
      const eventType = event.type as string | undefined;
      const tags = event.tags as Record<string, string> | undefined;
      // IRCv3 server message id (#450) — the future react/reply anchor. Tag
      // keys arrive lowercased; draft/msgid covers pre-ratification servers.
      const msgid = tags?.msgid || tags?.['draft/msgid'] || undefined;
      // IRCv3 reply (#993): the msgid this line answers, if it's a reply.
      const replyMsgid = replyMsgidFromTags(tags);
      const targetIsChannel = isChannelTarget(eventTarget);
      // Sent to a rank of the channel alone (`@#chan`): irc-framework takes
      // the prefix off the target and hands it over as `group` (#1408).
      const statusmsg =
        targetIsChannel && typeof event.group === 'string' && event.group
          ? { statusmsg: event.group }
          : {};
      const type =
        eventType === 'action' ? 'action' : eventType === 'notice' ? 'notice' : 'message';

      // Self-echoes. Without echo-message, ircManager.send/.action already
      // published the local copy, so a reflection (ergo's always-on relay, some
      // bouncers) would land as a duplicate — drop it, as ever. With the cap
      // ACKed the roles flip: the send path SKIPPED its optimistic publish and
      // this echo IS the message — adopt it as the persisted self row, carrying
      // the server's msgid + @time (the only way our own sends learn their
      // msgid, #450).
      // A bot we asked for a pack answering at all (#1085): it has the request,
      // so its offer is coming, however long its own queue takes.
      if (eventNick && !targetIsChannel && !replay && this.xdccWaiting.size > 0) {
        this.noteXdccBotSpoke(eventNick, typeof eventMessage === 'string' ? eventMessage : '');
      }
      // Someone messaging us may have lifted what refused our last message to
      // them: a +g user accepts whoever they message (#206). Typing goes back
      // on, and if they still refuse us, the next bounce marks it again. Not a
      // NOTICE, which solanum lets through without accepting anyone.
      if (
        eventNick &&
        !targetIsChannel &&
        !replay &&
        type !== 'notice' &&
        eventNick.toLowerCase() !== me?.toLowerCase()
      ) {
        this.unsendableTargets.delete(eventNick.toLowerCase());
      }
      if (eventNick && me && eventNick.toLowerCase() === me.toLowerCase()) {
        // Our prefix exactly as the network relays it, on every echo: the one
        // source that keeps up with a host change nothing announced.
        // Not from history: a prefix from before a cloak or host change is
        // not who we are now (#1283).
        if (!replay) this.learnSelf(event.ident as string | undefined, eventHostname);
        // Without echo-message our own lines were stored as sent, without a
        // msgid, so a replayed one can only be matched by content: it goes
        // on without its msgid, where alreadyPersisted's probe finds the row
        // (a line sent through another client of the upstream has none to
        // find, and is stored).
        if (!this.echoActive() && !replay) return;
        if (!eventTarget || typeof eventMessage !== 'string') return;
        // Our own E2E ciphertext coming back: the optimistic PLAINTEXT row
        // (self, e2e) was already published at send time. Recognized by
        // CONTENT (the exact lines ircManager's E2E branch registered when it
        // wired them), not by re-checking channel E2E state — which races
        // /e2e off inside the send→echo RTT window. A literal "+RPE2E01…" the
        // user actually typed was never registered, so it still adopts as
        // ordinary cleartext.
        if (eventMessage.startsWith(WIRE_PREFIX) && this.consumeSentCiphertext(eventMessage)) {
          return;
        }
        // A PRIVMSG to your OWN nick arrives twice under echo-message (the
        // delivery copy AND the echo — ergo and solanum both send both, same
        // msgid). Adopt the first copy, drop the twin.
        if (msgid && msgid === this.lastAdoptedSelfMsgid) return;
        if (msgid) this.lastAdoptedSelfMsgid = msgid;
        // Route by RECIPIENT (event.target), never nick — the echo's nick is
        // us, and keying off it would file every DM under our own nick. DMs
        // fold to the existing buffer row's casing (#289); channel case is
        // normalized inside publish().
        const selfTarget = targetIsChannel ? eventTarget : this.canonicalDmTarget(eventTarget);
        // Our own notice to a nick whose buffer it is not to be put in (#1174).
        const moved = type === 'notice' ? this.ownNoticeElsewhere(eventTarget, eventMessage) : null;
        this.publish({
          type,
          target: moved?.target ?? selfTarget,
          nick: eventNick,
          text: moved?.text ?? eventMessage,
          ...(moved ? { sentTo: moved.sentTo, notable: moved.notable } : {}),
          kind: eventType,
          self: true,
          userhost: buildUserhost(event),
          time: event.time,
          msgid: replay && !this.echoActive() ? undefined : msgid,
          replyMsgid,
          ...fish,
          ...statusmsg,
          ...replayFlags,
        });
        // Parity with the optimistic path it replaces: no closed-buffer notice
        // mirror, no trackDmPeer/markPeerEvent for ourselves.
        return;
      }
      const isServer = !eventNick;
      const isNotice = eventType === 'notice';
      // Bookkeeping for Lurker's own caller-ID ACCEPTs (#1181), not news.
      if (isServer && isNotice && this.isOwnAcceptNotice(eventMessage ?? '')) return;

      let target: string;
      // Sent to us alone and shown in a channel (+channel-context, #1614).
      let aside = false;
      let replayAlso: string | undefined;
      if (isServer) target = `:server:${this.network.id}`;
      else if (eventTarget && targetIsChannel) target = eventTarget;
      else if (isNotice) {
        // A NOTICE addressed to us persists to the sender's buffer (its natural
        // home), like a PRIVMSG — so the buffer surfaces on first notice and the
        // history lives in the right place. (Where the user asked for it:
        // chat.notice_buffer can keep it in the server buffer instead, see
        // noticeHome.) Open/closed is a client display
        // concern: the wsHub fan-out drops live delivery to a buffer the user has
        // closed (closed stays closed — a notice never reopens it, see
        // DM_ELIGIBLE_TYPES), and the closed-buffer mirror below persists a
        // durable copy in the server buffer so the notice isn't lost.
        //   - EXCEPTION 1: a channel-context hint (the IRCv3 +channel-context
        //     tag, or a leading "[#chan]" body prefix) for a channel we're in
        //     routes the notice to that channel.
        //   - EXCEPTION 2: a notice NOT addressed to our nick and not placeable in a
        //     channel — an oper broadcast (`$$*`), a mask target, a STATUSMSG whose
        //     channel we aren't in — has no DM home, so surface it in the server
        //     buffer rather than fabricating a bogus DM with the sender.
        //     (This used to name `&`/`!`/`+` channels as the example; since #724 they
        //     route as the channels they are and never reach here.)
        const ctx = resolveChannelContext(
          event.tags as Record<string, string> | undefined,
          eventMessage,
          this.channels,
          (name) => foldTargetFor(this.network.id, name),
        );
        if (ctx) {
          target = ctx;
          // Not a broadcast (`$$*`) that happens to begin "[#chan]".
          aside = this.isSelfNick(eventTarget);
        } else if (
          eventTarget &&
          this.currentNick &&
          eventTarget.toLowerCase() === this.currentNick.toLowerCase()
        ) {
          // Someone ignored keeps their own buffer, where the ignore hides
          // the line: in the server buffer it would be past the ignore list,
          // as its mirror would be (below).
          const home = this.noticeHome(eventNick as string);
          target =
            home === this.serverTarget() &&
            this.noticeSenderIgnored(eventNick as string, event, eventMessage ?? '')
              ? this.canonicalDmTarget(eventNick as string)
              : home;
        } else {
          target = `:server:${this.network.id}`;
        }
      } else {
        // A private PRIVMSG or /me that names its channel: a bot answering a
        // command there. By the tag alone; a "[#chan]" at the start of what
        // someone says to us is only how they began.
        const ctx = this.isSelfNick(eventTarget)
          ? resolveChannelContext(
              event.tags as Record<string, string> | undefined,
              undefined,
              this.channels,
              (name) => foldTargetFor(this.network.id, name),
            )
          : null;
        target = ctx ?? (eventNick as string);
        aside = !!ctx;
        // Which of the two it is filed in depends on whether we were in the
        // channel when it came. A replayed copy is looked for in the other
        // too (alreadyPersisted).
        const named = channelContextTag(event.tags as Record<string, string> | undefined);
        if (replay && named && this.isSelfNick(eventTarget)) {
          replayAlso = ctx ? this.canonicalDmTarget(eventNick as string) : named;
        }
      }

      const nick = eventNick || eventHostname || 'server';

      // RPE2E: a `+RPE2E01` chunk on an encryption channel is decrypted to its
      // plaintext (rendered with the flag) before persistence. A
      // missing-key/rejected/replay outcome means we can't read it — never
      // persist the raw ciphertext as a message; surface a transient hint
      // instead, then fall through to presence tracking only.
      let bodyText = eventMessage;
      let e2eFlag = false;
      // Only attempt decryption on a `+RPE2E01` line for a channel we've actually
      // enabled E2E on. Without the `isChannelEnabled` gate, ANY peer (or griefer)
      // sending `+RPE2E01 …` on any channel would make us drop the message and
      // render a "could not decrypt" hint — and legit cleartext that happens to
      // start with the magic prefix would be lost (#1). Off-channel + non-enabled
      // lines fall through and publish as ordinary cleartext.
      if (
        typeof eventMessage === 'string' &&
        eventMessage.startsWith(WIRE_PREFIX) &&
        isChannelContext(eventTarget ?? '') &&
        e2eManager.isChannelEnabled(
          this.network.user_id,
          this.network.id,
          contextKey(eventTarget as string, ''),
        )
      ) {
        const handle = buildE2eHandle(event);
        const outcome = handle
          ? e2eManager.decryptIncoming(
              this.network.user_id,
              this.network.id,
              handle,
              contextKey(eventTarget as string, handle),
              eventMessage,
            )
          : ({ kind: 'missing-key' } as const);
        e2eDbg(
          () => `inbound +RPE2E01 on ${eventTarget} from ${eventNick} (${handle}): ${outcome.kind}`,
        );
        if (outcome.kind === 'plaintext') {
          bodyText = outcome.text;
          e2eFlag = true;
        } else if (replay) {
          // History (#1283): a line we could not read when it was said can't
          // be read now, and it was missed already. No handshake, no hint.
          return;
        } else {
          // A peer is talking to us encrypted on a channel we've enabled but have
          // no session for yet — auto-initiate the handshake (rate-limited),
          // matching repartee, so an encrypted channel "just works" once both
          // sides turn it on, with no manual /e2e handshake. The KEYREQ goes back
          // to the sender's nick as a CTCP NOTICE.
          //
          // Two questions for a sender the user ignores (#430). The KEYREQ is
          // something we send them, so CTCPS or ALL stops it. The hint is about
          // a channel line of theirs, so it shows only if that line would have.
          const noKeyReq = !!eventNick && this.ctcpSenderIgnored(eventNick, event);
          const lineHidden =
            !!eventNick &&
            this.ignoreHides(eventNick, event, {
              target: eventTarget as string,
              text: eventMessage,
              type: 'message',
              isDm: false,
            });
          let handshaking = false;
          if (
            outcome.kind === 'missing-key' &&
            handle &&
            eventNick &&
            !noKeyReq &&
            e2eManager.wouldAutoHandshake(this.network.user_id, this.network.id, handle)
          ) {
            // Built when it goes (#1149): the outgoing limiter is charged and
            // the pending secret created then, not while it waits its turn.
            const ctx = contextKey(eventTarget as string, handle);
            const channel = eventTarget as string;
            const peer = eventNick;
            this.sendHandshakeThunk(
              eventNick,
              'KEYREQ',
              ctx,
              // Asked again as it goes: an ignore added while it waited counts.
              () =>
                this.ctcpSenderIgnored(peer, event)
                  ? null
                  : e2eManager.autoHandshakeBody(
                      this.network.user_id,
                      this.network.id,
                      ctx,
                      handle,
                    ),
              // To the nick the peer has when it goes, or the one they spoke
              // as when the member list can't say (right after a restore).
              () => this.nickForHandle(channel, handle),
              // "Establishing…" was said at once, as before the queue. If no
              // KEYREQ goes after all (the limiter charged meanwhile, the peer
              // revoked, dropped with the socket), the manual hint instead.
              () => {
                if (!lineHidden) {
                  this.surfaceE2eDecryptIssue(channel, peer, 'missing-key', false, true);
                }
              },
            );
            handshaking = true;
          }
          if (!lineHidden) {
            this.surfaceE2eDecryptIssue(
              eventTarget as string,
              eventNick,
              outcome.kind,
              handshaking,
            );
          }
          if (eventNick && !replay) this.markPeerEvent(eventNick, 'online');
          return;
        }
      }

      const published = this.publish({
        type,
        target,
        nick,
        text: bodyText,
        kind: eventType,
        self: false,
        userhost: buildUserhost(event),
        time: event.time,
        msgid,
        replyMsgid,
        ...(e2eFlag ? { e2e: true } : {}),
        ...fish,
        ...(target === eventTarget ? statusmsg : {}),
        ...(aside ? { private: true } : {}),
        ...(replayAlso ? { replayAlso } : {}),
        ...replayFlags,
      }) as EnrichedEvent | undefined;
      // If a notice's home buffer is one the user has closed, the wsHub fan-out
      // drops its live delivery — so without this the notice would be invisible
      // until the buffer is reopened. Persist a SECOND copy in the server buffer
      // (a durable mirror, not a transient emit) so it's visible there for every
      // client, including one that was offline when it arrived — an ephemeral copy
      // would never reach a reconnecting or mobile client. The real copy still
      // lives in the closed home buffer for when it's reopened; `:server:` targets
      // bypass the closed-buffer fan-out guard and are excluded from search, so the
      // duplicate doesn't double up search results. Skip ignored senders
      // (`fromIgnored`): the home copy is ignore-flagged and client-filtered, so
      // mirroring the raw text would bypass the ignore list (a harassment vector).
      // Only a notice that was stored gets a mirror: a repeat of one already
      // stored gets no second copy.
      if (
        isNotice &&
        !isServer &&
        target !== this.serverTarget() &&
        published &&
        !published.fromIgnored &&
        isBufferClosed(this.network.user_id, this.network.id, target)
      ) {
        this.publish({
          type: 'notice',
          target: this.serverTarget(),
          nick,
          text: bodyText,
          kind: eventType,
          self: false,
          mirrored: true,
          ...(aside ? { private: true } : {}),
          // Server time yes, msgid no — the msgid names the REAL copy in the
          // home buffer; a react/reply lookup must never resolve to the mirror.
          time: event.time,
          ...replayFlags,
        });
      }
      // An incoming PRIVMSG (not NOTICE) is the moment this nick becomes a
      // tracked DM peer — add them via trackDmPeer so MONITOR + fires too.
      // A NOTICE now opens a buffer under the sender's nick too, but we
      // deliberately don't start presence-tracking for notice senders: they're
      // overwhelmingly services/bots (NickServ, ChanServ, oper notices) that
      // shouldn't consume MONITOR slots or show a presence dot. Channel chatter
      // still flips presence only for peers we already track.
      // A replayed line says nothing about who is here now.
      if (replay) return;
      if (eventNick && !isServer && !targetIsChannel && !isNotice && !aside) {
        this.trackDmPeer(eventNick);
        this.noteHeardAccount(eventNick, event.account, this.capEnabled('account-tag'));
      }
      if (eventNick) this.markPeerEvent(eventNick, 'online');
    });

    // Every batch's end, after irc-framework ran the lines it held: the
    // REDACTs read raw inside it apply now that their lines are stored.
    // A history replay about to be delivered (#1283): its events are stored
    // as rows by their handlers (replayBatchRef), which need the type a
    // TOPIC or INVITE payload does not carry.
    on('batch start', (info: Record<string, unknown>) => {
      const ref = info?.id as string | undefined;
      if (ref && isHistoryReplayBatch(info?.type as string | undefined)) {
        this.replayBatches.add(ref);
      }
    });
    on('batch end', (info: Record<string, unknown>) => {
      const ref = info?.id as string | undefined;
      if (!ref) return;
      this.replayBatches.delete(ref);
      const queued = this.batchedRedacts.get(ref);
      if (!queued) return;
      this.batchedRedacts.delete(ref);
      for (const msg of queued) this.onRedactLine(msg);
    });

    on('batch end draft/multiline', (info: Record<string, unknown>) => {
      // irc-framework buffers a batch's PRIVMSGs and replays them (each firing
      // the 'message' handler above with event.batch set) before emitting this
      // close event — so accumulateMultiline already holds every fragment. (#381)
      const id = info?.id as string | undefined;
      if (id) this.flushMultiline(id);
    });

    // RPE2E handshake transport (#382). irc-framework routes a NOTICE whose body
    // is CTCP-framed (`\x01…\x01`) to 'ctcp response' with the inner body in
    // `.message` (framing stripped) and the first word in `.type`. We claim only
    // RPEE2E and hand the body to the manager, which returns the bodies to NOTICE
    // straight back to the sender's nick (re-framed) plus an optional user notice.
    on('ctcp response', (event: Record<string, unknown>) => {
      // Under echo-message the server reflects our own CTCP-framed NOTICEs
      // (RPE2E handshake replies, standard CTCP answers) back to us — without
      // this guard our own KEYREQ/KEYRSP would re-enter handleHandshakeBody
      // under our own handle. handleInboundCtcpReply has its own self guard,
      // but the RPE2E branch below ran unguarded.
      if (this.isSelfNick(event.nick as string | undefined)) return;
      e2eDbg(
        () =>
          `ctcp-response from ${event.nick}!${event.ident}@${event.hostname} type=${event.type} body=${String(event.message).slice(0, 140)}`,
      );
      // Response `event.type` is raw-case (the library uppercases request types
      // but not response types), so compare case-insensitively — otherwise a
      // lowercase `rpee2e` NOTICE would slip past and surface as a bogus CTCP
      // reply line instead of routing to the E2E path.
      // A receiver declining a file we offered (#1086).
      if (String(event.type).toUpperCase() === 'DCC' && this.handleDccRejectSend(event)) return;
      if (String(event.type).toUpperCase() !== CTCP_TAG) {
        // A standard CTCP reply (VERSION/PING/TIME/…) — someone answered a query
        // we sent. Surface it; RPE2E claims only the RPEE2E tag.
        this.handleInboundCtcpReply(event);
        return;
      }
      const senderNick = (event.nick as string) || null;
      const senderHandle = buildE2eHandle(event);
      const body = event.message as string | undefined;
      // A stable ident@host is the keyring identity, and we reply to the nick;
      // without either we can't complete a handshake, so drop quietly.
      if (!senderHandle || !senderNick || typeof body !== 'string') {
        e2eDbg(() => `  dropped pre-dispatch: handle=${senderHandle} nick=${senderNick}`);
        return;
      }
      // An ignored sender's KEYREQ gets no answer and raises no notice (#430),
      // judged by the channel it asks about. Only a KEYREQ: a KEYRSP answers a
      // handshake the user started, and a REKEY draws nothing and must not be
      // lost, or their lines stop decrypting once the ignore ends.
      let asked: ReturnType<typeof parseHandshake> = null;
      try {
        asked = parseHandshake(body);
      } catch (_) {
        /* the manager reports a malformed one */
      }
      const ignored = !!asked && this.ctcpSenderIgnored(senderNick, event, asked.msg.channel);
      if (ignored && asked?.kind === 'KEYREQ') return;
      const outcome = e2eManager.handleHandshakeBody(
        this.network.user_id,
        this.network.id,
        senderHandle,
        senderNick,
        body,
      );
      e2eDbg(() =>
        outcome
          ? `  outcome: replies=${outcome.replies.length} notice=${outcome.notice?.text ?? '-'} channel=${outcome.channel ?? '-'}`
          : `  outcome: null (parseHandshake returned not-RPEE2E)`,
      );
      if (!outcome) return; // not an RPEE2E message after all
      for (const reply of outcome.replies) this.sendHandshakeReply(senderNick, reply);
      // Their REKEY is taken in, quietly: a notice about it is theirs to raise
      // at will. A KEYRSP's is about a handshake the user asked for.
      if (outcome.notice && !(ignored && asked?.kind === 'REKEY')) {
        this.surfaceE2eNotice(outcome.notice, outcome.channel);
      }
    });

    // Inbound CTCP request (a peer probed us over PRIVMSG, e.g. VERSION/PING).
    // ACTION never reaches here — irc-framework emits it as an 'action' message.
    on('ctcp request', (event: Record<string, unknown>) => {
      if (event.type === CTCP_TAG) {
        // RPE2E rides NOTICE; an RPEE2E PRIVMSG is a misconfigured peer, not a
        // real CTCP query. Log it for interop debugging and don't auto-answer.
        e2eDbg(
          () =>
            `ctcp-REQUEST (PRIVMSG, not NOTICE!) from ${event.nick}!${event.ident}@${event.hostname} body=${String(event.message).slice(0, 140)}`,
        );
        return;
      }
      this.handleInboundCtcpRequest(event);
    });

    on('join', (event: Record<string, unknown>) => {
      const eventChannel = event.channel as string;
      const eventNick = event.nick as string;
      // Replayed from history: the row, not a membership change
      // (storeReplayedEvent).
      const replayRef = this.replayBatchRef(event);
      if (replayRef !== null) {
        const account = normalizeAccount(event.account);
        this.storeReplayedEvent(
          replayRef,
          {
            type: 'join',
            target: eventChannel,
            nick: eventNick,
            userhost: buildUserhost(event),
            time: event.time,
            ...(account ? { account } : {}),
          },
          [eventNick],
        );
        return;
      }
      // Case-insensitive, like the part and kick handlers: a server that echoes
      // our nick in a different case is still telling us about our own join.
      const isSelf = this.isSelfNick(eventNick);
      // Only our own JOIN makes a channel ours (#908). Someone else's updates a
      // channel we are in and creates nothing for one we are not — a backlog
      // line replayed for a channel we have since left, say. Fold-aware, like
      // the NAMES and TOPIC handlers.
      const ch = isSelf ? this.upsertChannel(eventChannel) : this.channelState(eventChannel);
      if (isSelf) this.learnSelf(event.ident as string, event.hostname as string);
      // History gap-fill (#1283): our own JOIN on a socket that registered the
      // ordinary way. Asked once the NAMES is in ('userlist'), not here: a
      // server answers the JOIN whole before it reads what follows it. A
      // restore's synthesised JOIN missed nothing (the engine held the lines);
      // a hole in its backlog is reported as one (onEnginePhase 'gap').
      if (isSelf && !this.restoring && this.capEnabled('draft/chathistory')) {
        const at = typeof event.time === 'number' ? event.time : Date.now();
        // The anchor now, not when the NAMES is in: a line the channel
        // delivers in between would be the newest and the outage before it
        // never asked for. A read that fails asks for nothing.
        const anchor = this.quietly(
          () => newestConversationTime(this.network.id, eventChannel),
          null,
        );
        this.pendingBackfill.set(foldTargetFor(this.network.id, eventChannel), { at, anchor });
      }
      // extended-join: irc-framework parses the account param when the cap is
      // enabled, and omits the key when it isn't (#508).
      const joinAccount = normalizeAccount(event.account);
      // Whether we shared a channel with them before this JOIN (#1246): then
      // the server has been telling us their changes, and the record is good.
      // A watched DM peer's isn't: it outlived their QUIT.
      const wasFriend = !isSelf && this.inSharedChannel(eventNick);
      if (ch) this.noteNickPresent(eventNick.toLowerCase());
      ch?.members.set(eventNick.toLowerCase(), {
        nick: eventNick,
        modes: [],
        away: false,
        user: (event.ident as string) || null,
        host: (event.hostname as string) || null,
        account: joinAccount,
      });
      if (ch) this.syncPeerAccount(eventNick);
      // Someone joining a channel we're in (#1246): the server syncs the
      // room's metadata to them and tells the room nothing of theirs — ergo
      // broadcasts the JOIN, a MODE and an AWAY, and the spec asks no more —
      // so a peer who signed off and back on wore a generated tile until a
      // WHOIS. Ask, unless we were already in a channel with them (an
      // autojoin's second JOIN). A restore's replayed joins are covered by
      // its own sync.
      if (!isSelf && ch && !wasFriend && !this.restoring) this.syncPeerMetadata(eventNick);
      // A close that found this JOIN unanswered (#971, see cancelledJoins), and
      // whose buffer nobody has opened again. Read here because the join line
      // below mints an open row for a channel that has none.
      const selfFolded = isSelf ? foldTargetFor(this.network.id, eventChannel) : '';
      const closeCancelled =
        isSelf &&
        this.cancelledJoins.has(selfFolded) &&
        getBufferState(this.network.user_id, this.network.id, eventChannel) !== 'open';
      const cancelReason = this.cancelledJoins.get(selfFolded);
      if (isSelf) this.cancelledJoins.delete(selfFolded);
      this.publish({
        type: 'join',
        target: eventChannel,
        nick: eventNick,
        userhost: buildUserhost(event),
        time: event.time,
        // Only when we actually know an account — a logged-out `null` renders
        // as nothing anyway, and omitting it keeps the persisted `extra` JSON
        // off every join row on networks without the cap.
        ...(joinAccount ? { account: joinAccount } : {}),
      });
      if (!isSelf) {
        // JOIN means they're online. If they were marked away and JOIN fires,
        // the away marker stays — markPeerEvent is idempotent against the
        // current state, and 'online' from JOIN doesn't fire if state is
        // already 'online'. (It WILL fire if state is 'offline' or null.)
        // The away-notify 'back' event is the authoritative back signal.
        this.markPeerEvent(eventNick, 'online');
      }
      // Before the restoring arm below returns: any self-JOIN answers the JOIN
      // we sent, replayed or live, so the mark goes either way. Left behind in
      // the replay case it would never be cleared again (only a dial forgets
      // the set, and a re-attach doesn't dial), and a close of that channel
      // would PART it forever after — the 442 this all exists to stop.
      const answersOurJoin = isSelf && this.pendingJoins.delete(selfFolded);
      if (isSelf && this.restoring) {
        // A synthesised JOIN from the engine's replay. autojoin is lowered only
        // by a part, a kick or a close (db/buffers.ts) — so a channel the socket
        // is still in whose row says autojoin=0 means the user left it while
        // the app (or its link) was away and the PART never went out. This is
        // that PART, late. Otherwise it is state, not intent: the row's flag
        // stays whatever it was.
        const row = getBuffer(this.network.user_id, this.network.id, eventChannel);
        if (
          row &&
          (!row.autojoin || isBufferClosed(this.network.user_id, this.network.id, eventChannel))
        ) {
          this.deleteChannel(eventChannel.toLowerCase());
          try {
            c.raw('PART', eventChannel);
          } catch (_) {
            /* ignore */
          }
          return;
        }
        this.publish({ type: 'channel-joined', target: eventChannel });
        return;
      }
      const partFollows = this.pendingParts.has(selfFolded);
      if (closeCancelled && (answersOurJoin || partFollows)) {
        // The buffer was closed while this JOIN was on its way (#971). No
        // autojoin and no channel-joined — the last is what reopens a closed
        // buffer (wsHub's reopensClosedBuffer) — and the key and the gap-fill
        // waiting on this join go unused.
        this.takeStashedJoinKey(eventChannel);
        this.pendingBackfill.delete(selfFolded);
        // A PART sent since the close (an attached client's, a typed /part) is
        // already behind this JOIN and its echo ends the membership. Otherwise
        // this is where the close's PART goes: we are in the channel only now.
        // Out of the map first, as the restore's late PART does it, so the
        // NAMES that follows this echo starts no WHO for a channel we are
        // leaving. In the ordinary lane: sent ahead of the queue it would
        // overtake a second JOIN for this channel still waiting there, and
        // that JOIN's echo would put us back in.
        if (!partFollows) {
          this.deleteChannel(eventChannel.toLowerCase());
          try {
            this.part(eventChannel, cancelReason);
          } catch (_) {
            /* ignore */
          }
        }
        return;
      }
      if (isSelf) {
        // The ECHO is the only signal the join actually landed on the channel
        // we asked for, so this is where the buffers row is written: creation,
        // autojoin, and the key stashed at request time. A forwarded (470) or
        // refused join therefore leaves no row and no rejoin entry behind.
        // The open/closed flip is deliberately NOT done here — wsHub's live
        // filter owns it (reopensClosedBuffer) and fans out buffer-reopened;
        // flipping state first would hide the reopen from it.
        const stashedKey = this.takeStashedJoinKey(eventChannel);
        try {
          const { record } = ensureBufferExists(
            this.network.user_id,
            this.network.id,
            eventChannel,
            { kind: 'channel' },
          );
          // Skip the no-op UPDATE on the steady-state reconnect burst, where
          // every rejoined channel already carries autojoin=1.
          if (!record.autojoin) {
            setBufferAutojoin(this.network.user_id, this.network.id, eventChannel, true);
          }
          if (stashedKey !== undefined) {
            setBufferChannelKey(this.network.user_id, this.network.id, eventChannel, stashedKey);
          }
          // #707: adopt the WIRE spelling when the row's display name
          // diverges beyond ASCII case — the state a refold merge leaves
          // behind when the surviving twin wasn't the joined spelling
          // ('#chat{dev}' survived on recency, the ircd echoes
          // '#chat[dev]'). Left alone, the id-less control frames
          // (channel-joined, names) fork a message-less ghost buffer
          // client-side, since clients fold without the network rule. Both
          // spellings resolve to this row, so this is renameBuffer's
          // casing-only path: one UPDATE, one announce, clients rekey — and
          // it converges permanently. Plain ASCII case differences (legacy
          // folds equal) keep first-writer-wins display casing, as ever.
          if (
            record.target !== eventChannel &&
            foldTarget(record.target) !== foldTarget(eventChannel)
          ) {
            const adopted = renameBuffer(
              this.network.user_id,
              this.network.id,
              record.target,
              eventChannel,
            );
            if (adopted?.renamed) this.applyRuleScopeMoves(adopted.rulesMoved);
            if (adopted?.renamed && adopted.open) this.announceBufferRenamed(adopted);
          }
        } catch (_) {
          /* ignore */
        }
        this.publish({ type: 'channel-joined', target: eventChannel });
        // Re-joining is a clean "try again" gesture: drop any stale
        // can't-speak-here mark so typing notifications resume. If we still
        // can't speak, the next attempt re-learns it from the bounce (#283).
        this.unsendableTargets.delete(eventChannel.toLowerCase());
        // No system-buffer "Joined #x" line — the channel buffer already shows
        // the join event, so logging it here too is just noise (#355).
        // Most servers volunteer 324 on join, but a few don't. Request it so
        // the channel's mode flags reach the status bar consistently. The reply
        // is Lurker's own, so no bouncer client sees it (#931).
        this.replies.send('lurker', `MODE ${eventChannel}`);
      }
    });

    // ERR_LINKCHANNEL (470): the server forwarded our JOIN somewhere else
    // (Libera forwards #apple → ##apple). irc-framework models this as its own
    // event with from/to — it never reaches the 'unknown command' handler.
    //
    // Under echo-written buffers the request persisted nothing, so there is
    // usually nothing to undo — but a row for `from` can pre-exist (stale
    // history, or a configured default channel the server now forwards), and
    // its autojoin would replay the forwarded JOIN on every reconnect. Evict
    // corrects that; the stashed join key is discarded since no echo for
    // `from` will ever consume it. The forward itself is still logged to the
    // server buffer verbatim by the 'raw' handler.
    on('channel_redirect', (event: Record<string, unknown>) => {
      const from = event?.from as string | undefined;
      if (!from) return;
      this.takeStashedJoinKey(from);
      this.pendingJoins.delete(foldTargetFor(this.network.id, from));
      // forget: a channel we were never in must not keep an autojoin or a row
      // with nothing to show.
      this.evictChannel(from, { forget: true });
    });

    on('part', (event: Record<string, unknown>) => {
      const eventChannel = event.channel as string;
      const eventNick = event.nick as string;
      // Replayed from history: the row, not a membership change
      // (storeReplayedEvent).
      const replayRef = this.replayBatchRef(event);
      if (replayRef !== null) {
        this.storeReplayedEvent(
          replayRef,
          {
            type: 'part',
            target: eventChannel,
            nick: eventNick,
            text: event.message as string | undefined,
            userhost: buildUserhost(event),
            time: event.time,
          },
          [eventNick],
        );
        return;
      }
      // Resolve the canonical (joined-case) channel name *before* the self-part
      // deletes it from this.channels below — the post-delete channel-parted
      // publish can't normalize once the entry is gone, and would otherwise leak
      // the server's relayed case (#268).
      const channel = canonicalChannelTarget(eventChannel, this.channels) ?? eventChannel;
      const ch = this.channels.get(eventChannel.toLowerCase());
      if (ch) ch.members.delete(eventNick.toLowerCase());
      this.forgetUserMetadata(eventNick);
      this.syncPeerAccount(eventNick);
      this.publish({
        type: 'part',
        target: channel,
        nick: eventNick,
        text: event.message as string | undefined,
        userhost: buildUserhost(event),
        time: event.time,
      });
      // Case-insensitive self-match, like the self-kick branch below: this
      // branch now lowers autojoin, so a server that echoes our nick in the
      // PART prefix with different casing must not skip the correction.
      if (this.isSelfNick(eventNick)) {
        this.deleteChannel(eventChannel.toLowerCase(), true);
        this.sweepUserMetadata();
        // The echo lowers autojoin, not just ircManager.partChannel. That path
        // is the app's own /part and buffer-close, so a PART Lurker did not
        // originate — a raw /quote PART, another client on the bouncer, a
        // script, a server forcing one — left the row flagged for auto-rejoin,
        // and the next reconnect put the user back into a channel they had
        // left. It reads as the part having silently failed. Nothing converged
        // either: the restoring branch in the join handler that sends a late
        // PART for exactly this case reads the same flag, so a row stuck at 1
        // defeats the correction too. Same reasoning as the self-kick below.
        // The second write on the app's own path is idempotent, and this is
        // update-only, so a PART for a channel with no row conjures nothing.
        try {
          setBufferAutojoin(this.network.user_id, this.network.id, channel, false);
        } catch (_) {
          /* ignore */
        }
        this.publish({ type: 'channel-parted', target: channel });
        // No system-buffer "Parted #x" line — symmetric with the join above; the
        // part already shows in the channel buffer (#355).
      }
    });

    on('kick', (event: Record<string, unknown>) => {
      const eventChannel = event.channel as string;
      const eventNick = event.nick as string;
      const eventKicked = event.kicked as string;
      // Replayed from history: the row, not a membership change
      // (storeReplayedEvent).
      const replayRef = this.replayBatchRef(event);
      if (replayRef !== null) {
        this.storeReplayedEvent(
          replayRef,
          {
            type: 'kick',
            target: eventChannel,
            nick: eventNick,
            kicked: eventKicked,
            text: event.message as string | undefined,
            userhost: buildUserhost(event),
            time: event.time,
          },
          [eventKicked],
        );
        return;
      }
      // Canonical (joined-case) name, resolved before the self-kick deletes the
      // channel from this.channels — so the persisted channels row and the
      // channel-parted publish use our case, not the server's relayed case. A
      // kick relayed as #Christian was how a stray-case channels row got written
      // and then auto-rejoined verbatim (#268).
      const channel = canonicalChannelTarget(eventChannel, this.channels) ?? eventChannel;
      const ch = this.channels.get(eventChannel.toLowerCase());
      if (ch) ch.members.delete(eventKicked.toLowerCase());
      this.forgetUserMetadata(eventKicked);
      this.syncPeerAccount(eventKicked);
      // Were WE the one kicked? Decided here because this is the only place
      // that knows both the kicked nick and our current one — decorateMessage
      // sees neither, and a nick comparison made later would answer for the
      // nick we hold THEN, not the one we were wearing when it happened.
      // ⚠ Not `self`, which means "we sent this line": the kicker is someone
      // else. This says the kicked party is us (#968).
      //
      // isSelfNick reads `this.currentNick` — the server-tracked nick — where
      // this used to read `c.user.nick`. The framework lags: it fires the 'all'
      // proxy that routes events to us BEFORE its own listener updates
      // user.nick, which is why RPL_WELCOME and snapshot() already route around
      // it (#362). A nick fallback at registration is the case that bites — the
      // server lands you on `me_`, c.user.nick still says `me`, and a kick of
      // `me_` reads as someone else's: no notification, and the buffer stays
      // styled as joined with its autojoin intact.
      const selfKicked = this.isSelfNick(eventKicked);
      this.publish({
        type: 'kick',
        target: channel,
        nick: eventNick,
        kicked: eventKicked,
        text: event.message as string | undefined,
        userhost: buildUserhost(event),
        time: event.time,
        ...(selfKicked ? { selfKicked: true } : {}),
      });
      // Mirror the self-PART path when we ourselves are the one kicked, so
      // the buffer dims in the sidebar instead of staying styled as joined.
      // Lowering autojoin also prevents the reconnect replay — rejoining a
      // channel that just kicked you reads as ban evasion to ops.
      if (selfKicked) {
        this.deleteChannel(eventChannel.toLowerCase());
        this.sweepUserMetadata();
        try {
          setBufferAutojoin(this.network.user_id, this.network.id, channel, false);
        } catch (_) {
          /* ignore */
        }
        this.publish({ type: 'channel-parted', target: channel });
      }
    });

    on('invite', (event: Record<string, unknown>) => {
      // Replayed from a DM's history: long since answered, and not a row
      // (replayBatchRef).
      if (this.replayBatchRef(event) !== null) return;
      // irc-framework parses an inbound INVITE as { nick: inviter, invited:
      // target nick, channel }. Three cases land here (#261):
      const inviter = event.nick as string | undefined;
      const invited = event.invited as string | undefined;
      const rawChannel = event.channel as string | undefined;
      if (!inviter || !rawChannel || !invited) return;
      const me = this.currentNick;
      const meLower = me?.toLowerCase();
      const channel = canonicalChannelTarget(rawChannel, this.channels) ?? rawChannel;

      // (1) Someone invited US → actionable toast + durable system line. Routed
      // through the server pseudo-buffer, not the channel: we're not in the
      // channel (that's the point of an invite), and if we'd previously closed
      // its buffer the wsHub closed-buffer guard would drop an ephemeral
      // targeted at it. The client toast reads `channel`/`from`, never `target`.
      if (meLower && invited.toLowerCase() === meLower) {
        this.publishEphemeral({
          type: 'invite',
          target: this.serverTarget(),
          channel,
          from: inviter,
          userhost: buildUserhost(event),
        });
        this.logNet(`${inviter} invited you to ${channel}`);
        return;
      }

      // (2) Our OWN invite, echoed back to us via the invite-notify cap. The
      // RPL_INVITING (341) 'invited' handler already renders the channel line,
      // so drop the echo to avoid a duplicate.
      if (meLower && inviter.toLowerCase() === meLower) return;

      // (3) invite-notify op-visibility: a third party invited someone to a
      // channel we're in → persisted channel line "inviter invited invited".
      this.publish({ type: 'invite', target: channel, nick: inviter, invited, time: event.time });
    });

    on('invited', (event: Record<string, unknown>) => {
      // RPL_INVITING (341): the server confirms OUR /invite was relayed.
      // irc-framework gives { nick: the invited nick, channel }. Render the same
      // persisted channel line as the op-visibility path, attributed to us — so
      // the confirmation shows up in the channel rather than the server buffer,
      // and the invite-notify self-echo above is deduped against it (#261).
      const invited = event.nick as string | undefined;
      const rawChannel = event.channel as string | undefined;
      const me = this.currentNick;
      if (!invited || !rawChannel || !me) return;
      const channel = canonicalChannelTarget(rawChannel, this.channels) ?? rawChannel;
      this.publish({ type: 'invite', target: channel, nick: me, invited, time: event.time });
    });

    on('quit', (event: Record<string, unknown>) => {
      const eventNick = event.nick as string;
      const lower = eventNick.toLowerCase();
      const userhost = buildUserhost(event);
      // Replayed from a channel's history: its row there, not a departure
      // nor offline (storeReplayedEvent).
      const replayRef = this.replayBatchRef(event);
      if (replayRef !== null) {
        const channel = IrcConnection.replayBatchTarget(event);
        if (!channel) return;
        this.storeReplayedEvent(
          replayRef,
          {
            type: 'quit',
            target: channel,
            nick: eventNick,
            text: event.message as string | undefined,
            userhost,
            time: event.time,
          },
          [eventNick],
        );
        return;
      }
      const time = event.time;
      // Our own QUIT, echoed: its lines are already written (announceOwnQuit).
      if (this.ownQuitAnnounced && this.isSelfNick(eventNick)) return;
      for (const ch of this.channels.values()) {
        if (ch.members.delete(lower)) {
          this.publish({
            type: 'quit',
            target: ch.name,
            nick: eventNick,
            text: event.message as string | undefined,
            userhost,
            time,
          });
        }
      }
      // QUIT means they've left the network entirely, not just a channel —
      // any DM with this nick is now into-the-void territory.
      this.markPeerEvent(eventNick, 'offline');
      this.forgetUserMetadata(eventNick);
    });

    on('nick', (event: Record<string, unknown>) => {
      const eventNick = event.nick as string;
      const eventNewNick = event.new_nick as string;
      // Replayed from a channel's history: its row there, not a change
      // (storeReplayedEvent). irc-framework's own listener still moves its
      // user.nick for a replayed change away from our current nick; nothing
      // here trusts that copy (below).
      const replayRef = this.replayBatchRef(event);
      if (replayRef !== null) {
        const channel = IrcConnection.replayBatchTarget(event);
        if (!channel) return;
        this.storeReplayedEvent(
          replayRef,
          {
            type: 'nick',
            target: channel,
            nick: eventNick,
            newNick: eventNewNick,
            userhost: buildUserhost(event),
            time: event.time,
          },
          [eventNick, eventNewNick],
        );
        return;
      }
      const oldLower = eventNick.toLowerCase();
      const newLower = eventNewNick.toLowerCase();
      // irc-framework's command-handler runs the 'all' proxy (which routes
      // events to us) BEFORE its specific-event listeners. So when we receive
      // this event, `c.user.nick` is still the OLD nick — not the new one.
      // Detect self by matching the event's old nick against the current
      // tracked nick, mirroring what the framework's own listener does at
      // client.js:265 before it updates user.nick.
      //
      // ⚠⚠ …and against OUR nick too, because the framework's copy goes stale
      // and stays stale. client.js:266 refuses to store a nick beginning with a
      // digit ("reserved for uuids... they cannot be used"), which is exactly
      // what a server hands you when it resolves a netsplit nick collision —
      // Libera SAVEs you to your UID ("042AAEL37 Nick collision, forcing nick
      // change to your unique ID"). So `user.nick` keeps the pre-collision nick
      // forever, and the NEXT change — the one taking you back to a real nick —
      // has an old nick that matches neither. Keying on that alone lost the
      // user's identity for the rest of the session: own-nick never updated,
      // the auto-highlight rule kept the old name, and self-echo filtering
      // started treating our own lines as a stranger's.
      //
      // ⚠⚠ And OUR record is the authority, not the framework's. Preferring
      // theirs is not merely less accurate, it is wrong in a way that hands our
      // identity to someone else: while we sit on a UID, their `user.nick` still
      // names our old nick — which is now FREE. A stranger takes it, renames,
      // and we would follow them, because their rename's old nick matches the
      // stale copy. currentNick is seeded in the constructor and never unset, so
      // the framework check is a fallback that should never be needed.
      const isSelfNick = this.isSelfNick(eventNick);
      if (isSelfNick) {
        try {
          highlightRulesService.upsertAutoNickRule(
            this.network.user_id,
            this.network.id,
            eventNewNick,
          );
        } catch (e) {
          console.warn('[highlight] failed to update auto nick rule:', (e as Error)?.message || e);
        }
        // If a regain watch is active, tear it down on any self-nick change:
        // either we just reclaimed the primary (publish a notice), or the user
        // manually picked a different nick (their choice, drop the watch
        // silently). Either way the watch is now stale.
        if (this.regainNick) {
          const reclaimed = newLower === this.regainNick.toLowerCase();
          if (reclaimed) {
            this.publish({
              type: 'notice',
              target: this.serverTarget(),
              nick: 'lurker',
              notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
              text: `Reclaimed nick ${this.regainNick}.`,
            });
          }
          this.regainNick = null;
          this.pendingRegainSetup = false;
          // Drop the regain watch. syncMonitor sends nothing on a server without
          // MONITOR, where no watch was placed and a `MONITOR -` would only draw
          // a 421 (#384). It keeps the nick listed if a bouncer client watches it.
          this.syncMonitor();
        }
        this.currentNick = eventNewNick;
        // After currentNick: what hears of the save reads it (the bouncer's
        // network attributes).
        this.keepAskedNick(eventNewNick);
        // Repair the framework's copy when it would otherwise stay behind. Its
        // own rule is kept — a digit-leading UID still isn't stored, because
        // other parts of it treat user.nick as something you could send as —
        // but the moment we're back on a usable nick the two agree again.
        // Without this, ircManager publishes self-messages under `client.user
        // .nick`, so a stale one puts the WRONG name on the user's own lines.
        if (!/^\d/.test(eventNewNick)) c.user.nick = eventNewNick;
        this.publish({ type: 'own-nick', nick: eventNewNick });
      }
      const userhost = buildUserhost(event);
      for (const ch of this.channels.values()) {
        const member = ch.members.get(oldLower);
        if (member) {
          ch.members.delete(oldLower);
          ch.members.set(newLower, {
            nick: eventNewNick,
            modes: member.modes,
            away: !!member.away,
            user: (event.ident as string) || member.user || null,
            host: (event.hostname as string) || member.host || null,
            // A nick change doesn't log you out — carry the account across, or
            // it's lost for good (account-notify only fires when the account
            // itself changes, which it hasn't) (#508).
            account: member.account,
          });
          this.publish({
            type: 'nick',
            target: ch.name,
            nick: eventNick,
            newNick: eventNewNick,
            userhost,
            time: event.time,
          });
        }
      }
      // Metadata rides the nick (#607): a rename changes none of it, and the
      // server sends nothing to say so. The new nick gets the record. The old
      // keeps a copy as its last known (#1246), so the lines under it stay
      // dressed, and goes the way of any nick that left.
      const metaRecord = this.userMetadata.get(oldLower);
      if (metaRecord && oldLower !== newLower) {
        this.userMetadata.set(newLower, { ...metaRecord });
        this.metadataNicks.set(newLower, eventNewNick);
        this.noteNickPresent(newLower);
        if (this.metadataUnconfirmed.has(oldLower)) this.metadataUnconfirmed.add(newLower);
        this.noteMetadataDirty(newLower);
        this.publishUserMetadata(eventNewNick, metaRecord);
        this.forgetUserMetadata(eventNick);
      }
      this.rekeyPeerSync(eventNick, eventNewNick);
      // From a DM-buffer perspective: the old name is no longer reachable
      // (sending to it would 401), and the new name is reachable (if we have
      // a DM with them, or now). Don't fire either side for our own /nick.
      if (!isSelfNick) {
        // The account we heard of rides the nick too (#646): 'offline' below
        // drops it with the old one.
        const heardAccount = this.heardAccounts.get(oldLower);
        this.markPeerEvent(eventNick, 'offline');
        this.markPeerEvent(eventNewNick, 'online');
        this.rekeyCtcpOutstanding(eventNick, eventNewNick);
        // A FiSH key is its peer's, under whichever nick (#1607), and needs
        // no DM to exist: here, for every rename, not with the DM's.
        fishManager.rename(this.network.user_id, this.network.id, eventNick, eventNewNick);
        this.renameDmForNickChange(eventNick, eventNewNick, userhost, event.time);
        if (heardAccount && this.trackedPeers.has(newLower)) {
          this.heardAccounts.set(newLower, heardAccount);
        }
        this.syncPeerAccount(eventNick);
        this.syncPeerAccount(eventNewNick);
        // The server took them off the accept list with the old nick, and the
        // 'online' above came before the rename made the new one a friend.
        this.acceptFriend(eventNewNick);
      }
    });

    on('topic', (event: Record<string, unknown>) => {
      const eventChannel = event.channel as string;
      // A topic set by a FiSH client is encrypted like a line (#1607): the
      // live TOPIC and the 332 at a join alike. Left as it came when it can't
      // be read.
      const rawTopic = event.topic as string | undefined;
      const readTopic =
        typeof rawTopic === 'string'
          ? fishManager.incoming(this.network.user_id, this.network.id, eventChannel, rawTopic)
          : null;
      const eventTopic = readTopic?.kind === 'decrypted' ? readTopic.text : rawTopic;
      // Replayed from history: the row; the 332 at the rejoin has the topic
      // as it is now (storeReplayedEvent).
      const replayRef = this.replayBatchRef(event);
      if (replayRef !== null) {
        this.storeReplayedEvent(
          replayRef,
          {
            type: 'topic',
            target: eventChannel,
            nick: event.nick as string,
            text: eventTopic,
            time: event.time,
          },
          [],
        );
        return;
      }
      // A topic for a channel we are not in answers a query (/topic #elsewhere,
      // which the 'raw' handler already showed in the server buffer); it is not
      // membership (#908). Fold-aware, so a reply spelled #a{b} lands on the
      // #a[b] we joined.
      const ch = this.channelState(eventChannel);
      if (!ch) return;
      ch.topic = eventTopic ?? null;
      if (event.nick) {
        // A live TOPIC names its own setter and time. The row below carries
        // both to clients, so no channel-topic frame is needed.
        ch.topicSetBy = event.nick as string;
        ch.topicSetAt = normalizeEventTime(event.time ?? this.lineArrivedAt?.getTime());
        // Live TOPIC change — persist + render in the message list.
        this.publish({
          type: 'topic',
          target: ch.name,
          nick: event.nick as string,
          text: eventTopic,
          time: event.time,
        });
      } else {
        // RPL_TOPIC on join — sync the topic bar without printing a row, so
        // rejoining an already-open buffer doesn't repeat the same topic line
        // every time. The 333 behind it restates the setter and time; until
        // then the ones we hold may belong to an older topic.
        ch.topicSetBy = null;
        ch.topicSetAt = null;
        this.publishTopic(ch);
      }
    });

    // RPL_TOPICWHOTIME (333): who set the topic and when. Arrives as
    // `<setter> <ts>`, or on some servers `<ts>` alone — irc-framework reads a
    // lone ts as the setter's mask, so it lands in `nick` with `when` unset.
    on('topicsetby', (event: Record<string, unknown>) => {
      const ch = this.channelState(event.channel as string);
      if (!ch) return;
      let setBy = (event.nick as string | undefined) || null;
      let when = event.when as string | undefined;
      if (when == null && setBy && /^\d+$/.test(setBy)) {
        when = setBy;
        setBy = null;
      }
      ch.topicSetBy = setBy;
      ch.topicSetAt = unixSecondsToIso(when);
      this.publishTopic(ch);
    });

    on('mode', (event: Record<string, unknown>) => {
      const target = event.target as string | undefined;

      const eventModes = (event.modes as ModeEntry[] | undefined) || [];
      const eventRawModes = event.raw_modes as string | undefined;
      const eventRawParams = (event.raw_params as string[] | undefined) || [];
      const eventNick = event.nick as string | undefined;

      // Self user-mode change (e.g. server sets +i on connect, /OPER yields +o, etc.)
      if (target && this.isSelfNick(target)) {
        let changed = false;
        let confirmed = '';
        for (const m of eventModes) {
          if (!m || !m.mode) continue;
          const sign = m.mode[0];
          const letter = m.mode.slice(1);
          if (sign === '+' && !this.userModes.has(letter)) {
            this.userModes.add(letter);
            changed = true;
            // +r is "registered nick" where a network says so by mode and by
            // nothing else (DALnet). Where account-notify is on, the ACCOUNT
            // says it, and +r can mean other things (#917).
            if (letter === 'r' && !this.capEnabled('account-notify')) {
              // Enough to try the waiting channels and to stop keeping new
              // ones. Not identifiedToServices: +r is not everywhere a login,
              // and that flag lets a 473 end an autojoin for good.
              this.registeredByMode = true;
              this.rejoinAfterLogin();
            }
          } else if (sign === '-' && this.userModes.delete(letter)) {
            changed = true;
            // Logged out, or renamed: the next +r is a login of its own.
            if (letter === 'r') this.registeredByMode = false;
          }
          if (this.takePendingUserMode(sign, letter)) confirmed += sign + letter;
        }
        if (changed) this.publishUserModes();
        if (confirmed) this.storeUserModes(mergeUserModes(this.network.user_modes, confirmed));
        // Solanum-style servers (Libera) send self-modes as a MODE command
        // after MOTD instead of RPL_UMODEIS (221). The raw-numeric forwarder
        // catches 221; this surfaces the MODE path so the user mode lands in
        // the server buffer either way.
        if (eventRawModes) {
          this.publish({
            type: 'motd',
            target: this.serverTarget(),
            text: `Your user mode: ${eventRawModes}`,
          });
        }
        return;
      }

      if (!target || !isChannelTarget(target)) return;
      // Fold-aware, like the topic handler: on an rfc1459 network a MODE for
      // #a{b} is about the #a[b] we joined.
      const ch = this.channelState(target);
      // Apply per-user prefix modes (+o/-o, +v/-v, etc.) to the member map so
      // the snapshot keeps current modes after page reload.
      let memberModesChanged = false;
      let chanModesChanged = false;
      const spec = this.modeSpec();
      const listModes = new Set(spec.list);
      const prefixModes = new Set(spec.prefix.map((p) => p.mode));
      // Classify each change once, up front, and carry the class onto the row we
      // publish. The clients never see ISUPPORT, so this stamp is the only way
      // they can tell op/voice churn from a ban — which is what the event
      // filters need in order to hide the first without hiding the second.
      //
      // Stamped unconditionally, before the `ch` guard: the class is a property
      // of the letters and the server's 005, not of whether we happen to be
      // tracking this channel's members. And it is the SAME call the member
      // branch below now switches on, so a change can never be filtered as one
      // thing and applied as another.
      const stampedModes: ModeEntry[] = eventModes
        .filter((m) => m && m.mode)
        .map((m) => ({ ...m, kind: classifyModeChange(m, prefixModes, listModes) }));
      // Replayed from history: the row; the 324 at the rejoin has the modes
      // as they are now (storeReplayedEvent).
      const replayRef = this.replayBatchRef(event);
      if (replayRef !== null) {
        this.storeReplayedEvent(
          replayRef,
          {
            type: 'mode',
            target,
            nick: eventNick,
            text: [eventRawModes, ...eventRawParams].filter(Boolean).join(' '),
            modes: stampedModes,
            time: event.time,
          },
          [],
        );
        return;
      }
      if (ch) {
        for (const m of stampedModes) {
          const sign = m.mode[0];
          const letter = modeLetter(m.mode);
          // Per-user prefix mode: lands on the member, not on the channel.
          if (m.kind === 'prefix') {
            // classifyModeChange only returns 'prefix' for a change that has a
            // param, so this is a narrowing rather than a second condition.
            const member = ch.members.get(m.param!.toLowerCase());
            if (!member) continue;
            const set = new Set(member.modes);
            if (sign === '+') set.add(letter);
            else set.delete(letter);
            // Rank order, so the array reads highest-first the way a NAMES
            // reply with multi-prefix does — never grant order.
            member.modes = sortByRank([...set], spec.prefix);
            memberModesChanged = true;
            continue;
          }
          // Channel-level flag mode (or parameter mode like +k/+l). We track
          // them to surface them in the status bar, but exclude list-type modes
          // (bans/exceptions/quiets) so their masks don't pollute the display —
          // which is exactly what `kind` already says, so read it rather than
          // re-testing listModes and giving the two a chance to drift.
          if (m.kind === 'chan') {
            if (sign === '+' && !ch.modes.has(letter)) {
              ch.modes.add(letter);
              chanModesChanged = true;
            } else if (sign === '-' && ch.modes.delete(letter)) {
              chanModesChanged = true;
            }
            // Param values (`+l 50`) for the channel modal — all but the key.
            if (letter !== 'k') {
              if (sign === '+' && m.param) {
                if (ch.modeParams.get(letter) !== m.param) {
                  ch.modeParams.set(letter, m.param);
                  chanModesChanged = true;
                }
              } else if (sign === '-' && ch.modeParams.delete(letter)) {
                chanModesChanged = true;
              }
            }
          }
          // Keep the persisted +k key current so a live key change survives a
          // reconnect (see resolveKeyModeChange for the value-less / masked-key
          // guards that stop an on-join mode burst from wiping the real key).
          if (letter === 'k') {
            const change = resolveKeyModeChange(sign, m.param);
            if (change) {
              setBufferChannelKey(this.network.user_id, this.network.id, ch.name, change.key);
            }
          }
        }
      }
      const text = [eventRawModes, ...eventRawParams].filter(Boolean).join(' ');
      this.publish({
        type: 'mode',
        target,
        nick: eventNick,
        text,
        modes: stampedModes,
        time: event.time,
      });
      if (memberModesChanged && ch) {
        this.publishNames(ch);
      }
      if (chanModesChanged && ch) this.publishChannelModes(ch);
    });

    // RPL_CHANNELMODEIS (324) and friends. Sent on join by most servers and
    // on demand via `MODE #chan`. Captures the current flag set without
    // requiring us to have observed the +/− history. 324 is the whole state,
    // so the letters and param values replace rather than merge (weechat, soju
    // and ZNC all do).
    //
    // ⚠ It never touches the STORED key, in either direction. The value a 324
    // shows can be a mask — `*`, or InspIRCd's `<key>` to a non-member — and a
    // 324 without `k` may be about a key we still need; only a live MODE ±k
    // (resolveKeyModeChange) writes buffers.key.
    on('channel info', (event: Record<string, unknown>) => {
      const eventChannel = event.channel as string | undefined;
      if (!eventChannel) return;
      const ch = this.channelState(eventChannel);
      if (!ch) return;
      // RPL_CREATIONTIME (329) arrives as its own 'channel info' carrying only
      // `created_at`, in unix seconds.
      if (event.created_at !== undefined) {
        const createdAt = unixSecondsToIso(event.created_at);
        if (createdAt !== ch.createdAt) {
          ch.createdAt = createdAt;
          this.publishChannelModes(ch);
        }
        return;
      }
      const eventModes = event.modes as ModeEntry[] | undefined;
      if (!eventModes) return;
      const listModes = this.listModes();
      const next = new Set<string>();
      const nextParams = new Map<string, string>();
      for (const m of eventModes) {
        if (!m || !m.mode) continue;
        const letter = m.mode.replace(/^[+-]/, '');
        if (!letter || listModes.has(letter)) continue;
        next.add(letter);
        if (letter !== 'k' && m.param) nextParams.set(letter, m.param);
      }
      const before = [...ch.modes].toSorted().join('');
      const after = [...next].toSorted().join('');
      if (before !== after || !sameModeParams(ch.modeParams, nextParams)) {
        ch.modes = next;
        ch.modeParams = nextParams;
        this.publishChannelModes(ch);
      }
    });

    on('userlist', (event: Record<string, unknown>) => {
      const tHandler = Date.now();
      const eventChannel = event.channel as string;
      const eventUsers = (event.users as Record<string, unknown>[]) || [];
      // Only a channel we are in has a nicklist to replace. A NAMES reply for
      // any other — a typed /names #elsewhere, a restore step answered after a
      // KICK — used to create one, and the channel then read as joined with a
      // nicklist that didn't have us in it (#908). The 'raw' handler shows such
      // a reply in the server buffer instead.
      const ch = this.channelState(eventChannel);
      if (!ch) return;
      // Preserve known away flags AND user/host across re-issued NAMES
      // (e.g. on /NAMES or a fresh join). NAMES doesn't carry ident/host on
      // most ircds — the JOIN event and WHO reply do — so we hold onto
      // whatever we already learned.
      const prev = new Map<
        string,
        { away: boolean; user: string | null; host: string | null; account?: string | null }
      >();
      for (const [k, v] of ch.members)
        prev.set(k, {
          away: !!v.away,
          user: v.user || null,
          host: v.host || null,
          account: v.account,
        });
      ch.members.clear();
      for (const u of eventUsers) {
        const nick = u.nick as string;
        const lc = nick.toLowerCase();
        const carry = prev.get(lc) || { away: false, user: null, host: null };
        this.noteNickPresent(lc);
        ch.members.set(lc, {
          nick,
          modes: (u.modes as string[]) || [],
          away: carry.away || false,
          user: (u.ident as string) || carry.user || null,
          host: (u.hostname as string) || carry.host || null,
          // NAMES never carries an account, so this is carry-forward only —
          // same reasoning as user/host above (#508).
          account: carry.account,
        });
      }
      // Who the list no longer has left while we weren't told — a link to
      // the engine that was down, a NAMES we typed (#1246). The record of
      // anyone the list has, that we held without hearing about them, is the
      // network's to confirm: one SYNC of the room.
      let unconfirmed = false;
      for (const lc of prev.keys()) {
        if (!ch.members.has(lc)) this.forgetUserMetadata(this.nickSpelling(lc));
      }
      // And a DM peer among them took what this room told us of their account.
      this.syncAllPeerAccounts();
      for (const lc of ch.members.keys()) {
        if (this.metadataUnconfirmed.has(lc) && !this.peerSyncs.has(lc)) unconfirmed = true;
      }
      if (unconfirmed && this.metadataLimits()) this.scheduleMetadataSync(ch.name, 0);
      this.namesHeard.add(foldTargetFor(this.network.id, eventChannel));
      this.publishNames(ch);
      const pending = this.pendingBackfill.get(foldTargetFor(this.network.id, eventChannel));
      if (pending) {
        this.pendingBackfill.delete(foldTargetFor(this.network.id, eventChannel));
        this.chathistory.channelJoined(ch.name, pending.at, pending.anchor);
      }
      // Issue a WHO so we learn the current away state for everyone in the
      // channel. away-notify keeps it live after this initial sync. The reply is
      // Lurker's own, so the 'wholist' handler takes it in silently instead of
      // echoing every member to the server buffer (#342). Only after the NAMES
      // a JOIN brings or a restore asks for: by the time the user or a bouncer
      // client asks for NAMES, the away state is already live.
      //
      // Exception: on a RESTORE, a very large channel's away-sync WHO is skipped
      // (RESTORE_WHO_MAX_MEMBERS) — its 352-per-member reply is the heaviest part
      // of the reconnect burst. The restore's own NAMES is Lurker's, and
      // restoreQuiet marks the channels whose NAMES the previous process asked
      // for, so this never touches a fresh interactive join (which WHOs in
      // full, any size).
      const owner = this.replyOwner;
      const syncAway = owner === null || owner === 'unasked' || owner === 'lurker';
      const rq = this.restoreQuiet.get(eventChannel.toLowerCase());
      const inRestore = owner === 'lurker' || (!!rq && Date.now() < rq.until);
      const whoMax = reconnectEnvInt('LURKER_RESTORE_WHO_MAX_MEMBERS', RESTORE_WHO_MAX_MEMBERS);
      if (syncAway && inRestore && ch.members.size > whoMax) {
        // Diagnostic only (docker logs), never a server-buffer row: on a big
        // multi-network restore this can fire per channel.
        console.log(
          `[irc] restore: skipped away-sync WHO for ${eventChannel} (${ch.members.size} members > ${whoMax}) ` +
            `on network ${this.network.id}; away-notify keeps it live`,
        );
      } else if (syncAway) {
        this.sendAwaySyncWho(eventChannel, inRestore);
      }
      const ms = Date.now() - tHandler;
      if (IRC_HANDLER_WARN_MS > 0 && ms >= IRC_HANDLER_WARN_MS) {
        console.warn(
          `[irc] NAMES(userlist) for ${eventChannel} took ${ms}ms (${ch.members.size} members) ` +
            `on network ${this.network.id} — synchronous member rebuild + fan-out; a burst of ` +
            `these across auto-rejoined channels is the reconnect [event-loop] stall`,
        );
      }
    });

    on('wholist', (event: Record<string, unknown>) => {
      const tHandler = Date.now();
      const eventTarget = event.target as string | undefined;
      const targetKey = eventTarget?.toLowerCase() ?? '';
      const users = (event.users as Record<string, unknown>[]) || [];

      // Render a user-typed /who to the server buffer. The auto-WHO we fire on
      // join is Lurker's own and taken in silently (echoing one line per member
      // would flood the buffer), and a bouncer client's is the client's (#931);
      // the user's surfaces like any other server response (#342). This runs
      // before the channel lookup below so /who <nick> and /who <unjoined-chan>
      // — where we have no tracked channel — still render. Whoever asked, the
      // members' away state below is still news.
      if (this.replyForUser()) {
        for (const u of users) {
          const text = formatWhoReplyLine(u);
          if (text) this.publish({ type: 'motd', target: this.serverTarget(), text });
        }
        this.publish({
          type: 'motd',
          target: this.serverTarget(),
          text: `End of /WHO list${eventTarget ? ` for ${eventTarget}` : ''}.`,
        });
      }

      const ch = this.channels.get(targetKey);
      if (!ch) return;
      let changed = false;
      for (const u of users) {
        if (!u || !u.nick) continue;
        const m = ch.members.get((u.nick as string).toLowerCase());
        if (!m) continue;
        const next = !!u.away;
        // Bridge the WHO snapshot to the DM presence rail for tracked peers.
        // away-notify doesn't fire on join, so this is where a peer we
        // share a channel with gets (re-)established — critically on reconnect,
        // where markAllPeersOffline has just forced every tracked peer offline
        // and a DM peer still sitting in a channel we rejoin must be promoted
        // back to online here (the server sends existing occupants via NAMES,
        // not JOIN, so the 'join' handler never fires for them). 'away' sets
        // away; for a present, non-away member 'online' promotes an
        // offline/unknown row while 'back' clears a stale away. Each call is
        // gated to its valid prior state, so at most one writes and an
        // already-online peer is left untouched.
        if (next) {
          this.markPeerEvent(u.nick as string, 'away');
        } else {
          this.markPeerEvent(u.nick as string, 'online');
          this.markPeerEvent(u.nick as string, 'back');
        }
        if (m.away !== next) {
          m.away = next;
          changed = true;
        }
        // WHO carries ident/host (RPL_WHOREPLY 352) — backfill so the
        // nicklist's right-click "Ignore…" modal has a hostmask to suggest
        // even for members whose join we never observed (e.g. they were
        // already in the channel when we joined).
        if (u.ident && m.user !== (u.ident as string)) {
          m.user = u.ident as string;
          changed = true;
        }
        if (u.hostname && m.host !== (u.hostname as string)) {
          m.host = u.hostname as string;
          changed = true;
        }
        // WHOX carries the account (#508's follow-up, #646): the one way to
        // learn it for a member who was here before us, since NAMES has none.
        // A plain WHO has no such field and leaves what we know alone.
        const account = normalizeAccount(u.account);
        if (account !== undefined && m.account !== account) {
          m.account = account;
          changed = true;
          this.syncPeerAccount(m.nick);
        }
      }
      if (changed) {
        this.publishNames(ch);
      }
      const ms = Date.now() - tHandler;
      if (IRC_HANDLER_WARN_MS > 0 && ms >= IRC_HANDLER_WARN_MS) {
        console.warn(
          `[irc] WHO(wholist) for ${ch.name} took ${ms}ms (${ch.members.size} members) ` +
            `on network ${this.network.id} — synchronous away/host backfill${changed ? ' + fan-out' : ''}; ` +
            `part of the reconnect burst`,
        );
      }
    });

    // Per-user away/back. away-notify drives the non-self events; self events
    // come from RPL_NOWAWAY/RPL_UNAWAY in response to our own /AWAY. We honor
    // both so the self nick also dims in the nicklist.
    on('away', (event: Record<string, unknown>) => {
      if (!event || !event.nick) return;
      this.applyMemberAway(event.nick as string, true);
      this.markPeerEvent(event.nick as string, 'away', (event.message as string | null) || null);
    });
    on('back', (event: Record<string, unknown>) => {
      if (!event || !event.nick) return;
      this.applyMemberAway(event.nick as string, false);
      this.markPeerEvent(event.nick as string, 'back');
    });

    // irc-framework aggregates RPL_WHOIS* (311/312/317/319/330/...) into a
    // single 'whois' event when RPL_ENDOFWHOIS arrives. We fan it out as a
    // structured `whois_result` event so the client can render it in the
    // user-profile modal (issue #92). `error: 'not_found'` surfaces here too so
    // the modal can flip to its empty state.
    //
    // ⚠ It is synthesized at RPL_ENDOFWHOIS when the preceding numerics filled
    // nothing in (irc-framework `handlers/user.js`), NOT at ERR_NOSUCHNICK —
    // that numeric is mapped to a different event entirely (`irc error`, with
    // `error: 'no_such_nick'`) and never touches the whois reply. The two look
    // identical in practice, because a conforming server sends the 401 and then
    // the 318. They differ for anything that waits: a 401 with no 318 following
    // it produces no signal at all. (This comment said ERR_NOSUCHNICK for a
    // year and misled a reviewer into reading the protocol docs as wrong.)
    //
    // The server buffer gets the raw lines too, unless the profile asked
    // (PROFILE_WHOIS): then the 'raw' handler keeps them out, and the ones
    // irc-framework has no field for ride this event as `other`.
    on('whois', (event: Record<string, unknown>) => {
      if (!event || !event.nick) return;
      // Whoever asked, what it says of a DM peer's account is news (#646).
      if (!event.error) this.noteHeardAccount(event.nick as string, event.account, false);
      // A bouncer client's /whois is its own, not the profile modal's (#931).
      if (!this.replyForUser()) return;
      const otherKey = foldTargetFor(this.network.id, String(event.nick));
      const other = this.whoisOther.get(otherKey);
      this.whoisOther.delete(otherKey);
      this.publishEphemeral({
        type: 'whois_result',
        whois: other ? { ...event, other } : event,
      });
    });

    // Channel list (`/LIST`). irc-framework batches RPL_LIST every 50 rows and
    // again at RPL_LISTEND. Each batch lands in the per-network SQLite cache;
    // clients only see progress events (running count) — the actual rows are
    // fetched via the chanlist-search WS handler against the cache. Keeps a
    // 6k-row libera.chat list off the wire and out of client memory. Only the
    // user's LIST touches the cache: a bouncer client's used to wipe and
    // rewrite it under the web app (#931).
    on('channel list start', () => {
      if (!this.replyForUser()) return;
      const nid = this.network.id;
      try {
        chanlistDb.clearChannels(nid);
        chanlistDb.setMeta(nid, { inProgress: true, totalCount: 0, fetchedAt: null });
      } catch (e) {
        console.warn(`[chanlist:${nid}] start failed:`, (e as Error)?.message || e);
      }
      this.publishEphemeral({ type: 'chanlist-start' });
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on('channel list', (channels: any) => {
      if (!this.replyForUser()) return;
      const nid = this.network.id;
      try {
        chanlistDb.upsertChannels(nid, channels || []);
        const total = chanlistDb.countChannels(nid);
        chanlistDb.setMeta(nid, { totalCount: total, inProgress: true });
        this.publishEphemeral({ type: 'chanlist-progress', total });
      } catch (e) {
        console.warn(`[chanlist:${nid}] batch failed:`, (e as Error)?.message || e);
      }
    });
    on('channel list end', () => {
      if (!this.replyForUser()) return;
      const nid = this.network.id;
      let total = 0;
      try {
        total = chanlistDb.countChannels(nid);
        chanlistDb.setMeta(nid, {
          inProgress: false,
          totalCount: total,
          fetchedAt: new Date().toISOString(),
        });
      } catch (e) {
        console.warn(`[chanlist:${nid}] end failed:`, (e as Error)?.message || e);
      }
      this.publishEphemeral({ type: 'chanlist-end', total });
    });

    on('irc error', (event: Record<string, unknown>) => {
      // irc-framework maps the IRC ERROR command (sent right before the
      // server drops you) and ERR_* numerics to this event. `error` is a
      // short tag like 'irc' / 'no_such_nick' / 'password_mismatch';
      // `reason` is the human-readable trailing param from the server
      // ("Closing Link: foo[u@h] (G-Lined)", etc.). The earlier handler
      // returned the first truthy of (error, reason), so an ERROR command
      // with both fields collapsed to the literal string "irc" and the
      // actual disconnect reason was thrown away.
      const tag = (event?.error as string) || 'irc error';
      const reason = event?.reason as string | undefined;
      const eventNick = event?.nick as string | undefined;
      // The ERROR a network closes the link with, after a quit the user asked
      // for: the server buffer already says "Disconnected" (announceOwnQuit),
      // and this is no error.
      if (tag === 'irc' && this.ownQuitAnnounced) return;
      // Classify an oper/server ban (K/G/Z/D-line) so the auto-reconnect
      // controller stops instead of hammering a server that's actively refusing
      // us. Only server-scoped bans qualify: a channel-scoped ban (474) carries a
      // channel param and is routed inline below, so gate on its absence.
      //
      // PENDING, not terminal on sight — the same treatment SASL got in #617
      // (#651). A real ban ERROR is the last thing the server says before it
      // closes the link, so 'close' promotes this; any LATER server line
      // discards it first (the 'raw' handler), because a line after the ERROR
      // proves the link survived whatever the classifier matched — that
      // ban-shaped noise must not lie in wait to be blamed for an unrelated
      // transient drop later. See maybePromoteServerBan.
      const banChannel = event?.channel as string | undefined;
      if (!banChannel) {
        const banned = classifyServerBan(reason);
        if (banned) this.pendingServerBan = `banned by the server (${banned})`;
      }
      // A 401 for a nick we just named in a channel command belongs in that
      // channel, not the server buffer (#434). Checked before the DM fallback
      // below because it is the more specific signal: an explicit command,
      // aimed at a named channel, seconds ago — against "we have DM history
      // with this nick at some point in the past".
      // A 401 answering a bouncer client's WHOIS is that client's; the raw
      // handler kept it out of the server buffer too (#931).
      if (tag === 'no_such_nick' && !this.replyForUser()) return;
      if (tag === 'no_such_nick' && eventNick) {
        // The command's `seq` rides along for the CTCP bucket below: a nick-only
        // command (/whois, /whowas) is not a SEND, so takeCtcpIssuer's "is the
        // CTCP still the last move here" gate — which reads lastUserSendAt —
        // cannot see it on its own. Both maps record moves on a nick; the rule
        // is only true to its own statement if it consults both (Copilot, PR
        // #823).
        const command = this.takeCommandIntent(eventNick);
        const joined = command?.channel ? this.channelState(command.channel) : undefined;
        if (joined) {
          this.publish({
            type: 'error',
            target: joined.name,
            text: `${eventNick} isn't on this network.`,
            raw: event,
          });
          return;
        }
        // A /ctcp to this nick is outstanding, so the failure belongs where the
        // attempt was announced — the exchange already put "→ CTCP VERSION to
        // bob" there, and the reply would have landed there too (#821). Ahead of
        // the DM-miss bucket below on purpose: with DM history the failure used
        // to land in that query instead, splitting one command's visible attempt
        // from its outcome.
        //
        // Ephemeral, via surfaceCtcp, because the rest of the exchange is: the
        // echo and the reply are both transient status. A persisted error row
        // would outlive the echo that gives it meaning and strand "bob isn't on
        // this network." in a channel after a reload.
        const ctcpIssuer = this.takeCtcpIssuer(eventNick, command?.seq ?? null);
        if (ctcpIssuer) {
          this.surfaceCtcp(ctcpIssuer, `${eventNick} isn't on this network.`);
          return;
        }
      }
      const isDmMiss = tag === 'no_such_nick' && eventNick && isDmTargetName(eventNick);
      // For ERR_NOSUCHNICK against a nick the user just messaged, or has any DM
      // history with, route the error into that DM buffer so the failure
      // surfaces where they sent the message instead of getting lost in the
      // server buffer. Presence is no longer driven from here — MONITOR is the
      // authority for online/offline state.
      //
      // recentUserSend is checked first, and not just because it's a map read
      // against a DB one. Under echo-message the FIRST message to a nick that
      // doesn't exist has no history to find, by construction: the optimistic
      // publish is skipped (ircManager waits for the server to echo) and the
      // server answers 401 instead of echoing, so no row is ever written. So
      // history alone is blind to precisely the case that needs this most —
      // the first thing you ever say to someone (#817). handleSendRejection
      // already gates the sibling numeric (531) on recentUserSend for the same
      // reason; this brings the two into line.
      //
      // The publish below is what leaves a buffer behind, too: an 'error' row
      // persists, so the query survives a reload instead of vanishing with the
      // optimistic one the client opened.
      //
      // The signal has to stay narrower than "any recent interest in this
      // nick": neither a /whois nor a /ctcp may CONJURE a DM buffer — a whois
      // isn't a message at all, and a ctcp already reports into the buffer it
      // was issued from. So this reads recentConversationalSend (say / action /
      // notice / multiline) rather than recentUserSend, and not lastNickIntent,
      // which a whois writes to.
      //
      // ⚠ "Conjure" is the exact scope. A CTCP miss no longer reaches here at
      // all — the bucket above claims it first and routes it to the buffer the
      // /ctcp was issued from, 401 and 531 alike (#821). What this gate still
      // decides is whether a 401 with no outstanding CTCP may open a NEW query,
      // and the hasMessageForTarget fallback below stays the wider signal for a
      // nick the user already has history with.
      if (
        isDmMiss &&
        (this.recentConversationalSend(eventNick as string) ||
          hasMessageForTarget(this.network.id, eventNick as string))
      ) {
        // Same sentence the channel-routed 401 uses (#815) and the profile
        // modal now uses (#818). It replaces the server's raw `reason`, which
        // on almost every ircd is the literal "No such nick/channel" — one
        // failure the user can meet in three places shouldn't speak ircd in
        // one of them and English in the other two.
        // For a notice kept in the server buffer (#1174) the raw handler's
        // line there is the report, as for the unclaimed 401 below.
        const home = this.sendErrorHome(eventNick as string);
        if (home === this.serverTarget()) return;
        this.publish({
          type: 'error',
          target: home,
          text: `${eventNick} isn't on this network.`,
          raw: event,
        });
        return;
      }
      // A 401 nothing above claimed is already reported: the raw handler logged
      // "<nick> No such nick/channel" in the server buffer. The generic line at
      // the bottom would be a second copy, and as an 'error' row it counts
      // toward the server buffer's unread badge — so a /whois for someone
      // offline, whose miss the profile modal already shows, badged the server
      // tab (#904). Same call as the command-result tags below. A 401 is only
      // ever an answer to something we sent, never the killed/banned/dropped
      // class that badge is for.
      if (tag === 'no_such_nick') return;
      // Channel-join rejections (full / invite-only / banned / bad key / too
      // many channels) carry the target in event.channel. Route them to that
      // channel as an ephemeral toast so the failure surfaces where the user
      // tried to join instead of in the server buffer (#260). Toast-only: the
      // client waits for channel-joined before opening the buffer, so on
      // failure there is no buffer to render into.
      const rejectChannel = event?.channel as string | undefined;
      // A rejection of a JOIN ends it, so the mark goes (see pendingJoins) —
      // every join rejection, not just the durable ones below, since a 471 we
      // will retry still ended THIS join.
      //
      // ⚠ Only the ones that can answer a JOIN. `event.channel` is set on
      // plenty of errors that answer something else — a 404 refusing a message
      // to the channel, a 482 refusing a mode — and clearing on those drops a
      // mark for a JOIN still in flight. The close that followed would then
      // send no PART, and the echo would reopen the buffer it had just closed.
      // Being too narrow here is the safer miss: an exotic rejection nobody
      // listed leaves the mark, and the close sends the PART it always used to.
      if (rejectChannel && joinRejectionMessageByTag(tag)) {
        this.pendingJoins.delete(foldTargetFor(this.network.id, rejectChannel));
      }
      // ERR_NOTONCHANNEL (442) is authoritative: the server says we are not on
      // that channel, so the PART echo that normally evicts it from
      // this.channels is never coming. Evict here instead. Without this, any
      // channel the server refuses to part stays in the joined set for the life
      // of the connection, and join-precedence (eachUserBufferTarget) lets that
      // stale entry outrank the user's closed flag — an un-closable buffer.
      if (tag === 'not_on_channel' && rejectChannel) {
        this.evictChannel(rejectChannel);
        // Falls through to the generic server-buffer line below: 442 is rare
        // and worth showing, and the eviction above is silent on its own.
      }
      // A rejection the server will keep giving us: stop replaying the join on
      // every reconnect. Without this an auto-rejoin the ircd always refuses
      // retries forever, and for a channel whose buffer is closed (or was
      // never surfaced — a config-seeded default channel that has not had its
      // first join echo) there is nothing on screen to cancel it: the user
      // sees a rejection scroll past on every connect with no affordance
      // attached to it.
      //
      // ONLY the durable three. 471 (+l full) and 405 (too many channels) are
      // states of the moment, and 477 (needs a registered nick) is the classic
      // race where the rejoin fires before SASL/NickServ identification lands
      // — dropping autojoin on those would quietly unsubscribe people from
      // channels they are perfectly able to join. (477 arrives on a different
      // event entirely, so it is excluded structurally, not just by this map.)
      //
      // Lowering is not destructive: autojoin is raised again by the next join
      // ECHO, so a channel that becomes joinable again is one /join away from
      // being restored. That is what makes acting on a single rejection safe.
      if (rejectChannel && PERMANENT_JOIN_REJECTION_TAGS.has(tag)) {
        this.stopAutojoining(rejectChannel, tag);
      }
      const rejectMsg = rejectChannel ? joinRejectionMessageByTag(tag) : null;
      if (rejectChannel && rejectMsg) {
        this.publishEphemeral({
          type: 'join-error',
          target: rejectChannel,
          text: rejectMsg,
          reason,
        });
        return;
      }
      // Send rejections (ERR_CANNOTSENDTOCHAN 404 / ERR_CANNOTSENDTOUSER 531):
      // the message we just optimistically echoed never landed. Surface an
      // inline error in the buffer the user sent to — the channel (event.channel)
      // or the DM peer (event.nick) — instead of letting it fall through to the
      // server buffer, where the optimistic echo makes the send look fine (#283).
      const sendRejectKind = sendRejectionTargetKind(tag);
      const sendRejectTarget =
        sendRejectKind === 'channel' ? rejectChannel : sendRejectKind === 'nick' ? eventNick : null;
      if (sendRejectKind && sendRejectTarget) {
        this.handleSendRejection(sendRejectTarget, reason, event);
        return;
      }
      // Command-result errors are routed to their channel off the raw line (see
      // the 'raw' handler). The generic line below would be a second copy in the
      // server buffer of what the raw handler already logged verbatim there, so
      // it goes — whether or not the routing found a buffer to use (#434).
      //
      // One that named a channel we aren't in found no buffer there, and is
      // said where its command was typed instead (#816).
      if (isCommandResultErrorTag(tag)) {
        this.sayWhereAsked();
        return;
      }
      // ERR_MONLISTFULL is handled off the raw line, which says which nicks.
      if (tag === 'monitor_list_full') return;
      // ERR_UNKNOWNCOMMAND (421) carries the rejected command name in
      // event.command (irc-framework parses it from the numeric's params).
      // Include it so the buffer line names the offending command —
      // "unknown_command FOO — Unknown command" — instead of just the tag.
      const ctx = [eventNick, event?.channel, event?.command, event?.server]
        .filter(Boolean)
        .join(' ');
      const parts = [tag];
      if (ctx) parts.push(ctx);
      if (reason) parts.push(`— ${reason}`);
      const text = parts.join(' ');
      console.warn(`[irc:${this.network.id}] ${text}`);
      // Said where its command was typed (#816): they have seen it, and the
      // raw handler's verbatim line is the server buffer's record. This row
      // would be a second copy there, and the one that badges the buffer.
      if (this.sayWhereAsked()) return;
      this.publish({
        type: 'error',
        target: this.serverTarget(),
        text,
        raw: event,
        // Unknown slash commands are forwarded verbatim as raw IRC (see
        // MessageInput's default case), so this 421 is the first sign the
        // command was bad — and it lands in the server buffer, easy to miss
        // when you typed in a channel. Tag it so the client can also raise a
        // toast where the user is actually looking. Scoped to
        // ERR_UNKNOWNCOMMAND with a known command name; other server errors
        // stay buffer-only to keep toast noise down.
        ...(tag === 'unknown_command' && event?.command
          ? { unknownCommand: event.command as string }
          : {}),
      });
    });

    on('tagmsg', (event: Record<string, unknown>) => {
      // A replayed TAGMSG (#1283). A typing notice is stale by definition. A
      // reaction is kept only from a batch we asked for: everything in that
      // window was missed, the react and any unreact alike, so the react is
      // the best fact we hold (and the insert is idempotent). A replay nobody
      // asked for has no window, so a reaction long since taken back could
      // come back — ergo's default history keeps reacts and not unreacts —
      // and those stay dropped, as every replay was until 2.7.0. A page holds
      // the TAGMSG itself only under draft/event-playback (asked for at
      // connect); without it ergo sends "x sent a TAGMSG" from HistServ.
      const replay = isHistoryReplayBatch(batchTypeOf(event));
      if (replay && !this.chathistory.isOurs((event.batch as { id?: string } | undefined)?.id)) {
        return;
      }
      const me = this.currentNick;
      const eventNick = event.nick as string | undefined;
      // Case-folded, matching the message handler's self check — under
      // echo-message our own TAGMSGs reflect back, and a server relaying a
      // case-variant nick must not show us our own typing indicator.
      const isSelf = !!eventNick && !!me && eventNick.toLowerCase() === me.toLowerCase();
      const tags = event.tags as Record<string, string> | undefined;
      // Reactions are the one TAGMSG we take from ourselves: our own react
      // comes back as the echo, and that echo is how it's recorded (the send
      // path writes nothing — see sendReaction).
      if (tags && ('+draft/react' in tags || '+draft/unreact' in tags)) {
        this.handleReaction(event, tags, isSelf);
        return;
      }
      if (isSelf || replay) return;
      const typing = tags && tags['+typing'];
      if (!typing) return;
      const eventTarget = event.target as string | undefined;
      const targetIsChannel = isChannelTarget(eventTarget);
      const target = targetIsChannel ? eventTarget : eventNick;
      this.publishEphemeral({
        type: 'typing',
        target,
        nick: eventNick,
        state: typing,
        userhost: buildUserhost(event),
      });
    });
  }

  // An IRCv3 reaction (client-tags/react) arriving on a TAGMSG: a react or an
  // unreact of `value`, by the sender, on the line whose msgid `+reply` names.
  // Stored (an unreact as a tombstone, #1009) and fanned out as a `reaction`
  // frame; anything
  // that doesn't resolve to a line we hold is dropped. Reactions sent on a
  // PRIVMSG (the spec's text-fallback form) are left to render as the ordinary
  // message they also are.
  private handleReaction(
    event: Record<string, unknown>,
    tags: Record<string, string>,
    isSelf: boolean,
  ): void {
    // A replayed session is not new history — same rule as publish().
    if (this.restoring) return;
    const react = tags['+draft/react'];
    const unreact = tags['+draft/unreact'];
    // "MUST NOT both be attached to a single message" — no way to tell which
    // one was meant.
    if (react !== undefined && unreact !== undefined) return;
    const value = react ?? unreact;
    if (!isValidReactionValue(value)) return;
    const parentMsgid = tags['+reply'] || tags['+draft/reply'];
    if (!parentMsgid) return;
    const nick = event.nick as string | undefined;
    const eventTarget = event.target as string | undefined;
    if (!nick || !eventTarget) return;
    // Same routing as a PRIVMSG: a channel by name; a DM by the other party,
    // which for our own echo is the recipient and otherwise the sender.
    const target = isChannelTarget(eventTarget)
      ? eventTarget
      : this.canonicalDmTarget(isSelf ? eventTarget : nick);
    const bufferId = resolveBufferIdByNetwork(this.network.id, target);
    if (bufferId === undefined) return;
    const parent = findReactionParent(this.network.id, bufferId, parentMsgid);
    if (!parent) return;
    const userhost = buildUserhost(event);
    const remove = unreact !== undefined;
    // Someone the user has ignored doesn't get to annotate their lines either.
    // Judged as the message it would have been, so the ignore's levels apply.
    // New reactions only: an unreact always goes through, or a reaction given
    // before the ignore was added could never be taken off again.
    if (!isSelf && !remove) {
      try {
        const verdict = evaluateIgnores(
          ignoreRulesService.getCompiled(this.network.user_id, this.network.id),
          { nick, userhost, target, text: value, type: 'message', isDm: isDmTargetName(target) },
        );
        if (verdict.hide) return;
      } catch (e) {
        console.warn('[reactions] ignore check failed:', (e as Error)?.message || e);
      }
    }
    const time = normalizeEventTime(
      (event.time as number | undefined) ?? this.lineArrivedAt?.getTime(),
    );
    const changed = remove
      ? removeReaction(parent.id, nick, value, isSelf, time)
      : addReaction({
          messageId: parent.id,
          networkId: this.network.id,
          nick,
          userhost,
          value,
          self: isSelf,
          toSelf: parent.self,
          time,
        });
    if (!changed) return;
    this.publishEphemeral({
      type: 'reaction',
      target,
      bufferId: parent.bufferId,
      messageId: parent.id,
      nick,
      value,
      self: isSelf,
      remove,
      toSelf: parent.self,
      time,
    });
  }

  // A REDACT from the network (#1013): `<nick> REDACT <target> <msgid> [:reason]`.
  // Someone deleted a line — the author, an op, or us (our own comes back the
  // same way, and that echo is how it's applied). Routed like a reaction: a
  // channel by name; a DM by the other party, which is the sender when the
  // REDACT is addressed to us and the target when we sent it. The line is
  // found by msgid in that buffer; one we don't hold (retention, a reaction's
  // TAGMSG, a msgid learned elsewhere) is ignored, as the spec requires. A
  // replayed REDACT (an upstream bouncer's chathistory) applies too: deleting
  // is idempotent, and a line deleted while we were away is still deleted.
  private onRedactLine(msg: {
    nick?: string;
    prefix?: string;
    params?: string[];
    tags?: Record<string, string>;
  }): void {
    const params = msg.params ?? [];
    const eventTarget = params[0] ?? '';
    const msgid = params[1] ?? '';
    if (!eventTarget || !msgid) return;
    const by = msg.nick || msg.prefix || '';
    const reason = (params[2] ?? '').trim() || undefined;
    const me = this.currentNick;
    const toMe =
      !!me && foldTargetFor(this.network.id, eventTarget) === foldTargetFor(this.network.id, me);
    const target = isChannelTarget(eventTarget)
      ? eventTarget
      : this.canonicalDmTarget(toMe ? by : eventTarget);
    if (!target) return;
    const time = normalizeEventTime(msg.tags?.time || this.lineArrivedAt?.getTime());
    const redactIn = (name: string) => {
      const bufferId = resolveBufferIdByNetwork(this.network.id, name);
      return bufferId === undefined
        ? null
        : redactMessage({ networkId: this.network.id, bufferId, msgid, by, reason, time });
    };
    let shownIn = target;
    let line = redactIn(target);
    // A notice to or from a nick may be the server buffer's row
    // (chat.notice_buffer, #1174): found by its msgid, and only if it is that
    // nick's — one we sent them, or one of theirs.
    if (!line && !isChannelTarget(eventTarget)) {
      const fold = (name: string | null) => foldTargetFor(this.network.id, name ?? '');
      const elsewhere = findNoticeByMsgid(this.network.id, msgid);
      const peer = fold(target);
      const theirs =
        !!elsewhere &&
        (elsewhere.self
          ? !!elsewhere.sentTo && fold(elsewhere.sentTo.target) === peer
          : elsewhere.inServerBuffer && fold(elsewhere.nick) === peer);
      if (elsewhere && theirs) {
        shownIn = elsewhere.target;
        line = redactMessage({
          networkId: this.network.id,
          bufferId: elsewhere.bufferId,
          msgid,
          by,
          reason,
          time,
        });
      }
    }
    if (!line) return;
    this.publishEphemeral({
      type: 'message-redacted',
      target: shownIn,
      bufferId: line.bufferId,
      messageId: line.id,
      by,
      reason,
      self: line.self,
      time,
      text: line.text,
    });
    // The server-buffer mirror of a notice to a closed DM went with it.
    for (const mirror of line.mirrors) {
      this.publishEphemeral({
        type: 'message-redacted',
        target: this.serverTarget(),
        bufferId: mirror.bufferId,
        messageId: mirror.id,
        by,
        reason,
        self: line.self,
        time,
        text: line.text,
      });
    }
  }

  // `FAIL REDACT <code> <target> [<msgid> …] :<text>` — the network refused a
  // delete we sent. Said in the buffer the line is in, where the user asked,
  // rather than the server buffer nobody is looking at (#816's complaint).
  private onRedactFail(params: string[]): void {
    const code = params[1] ?? '';
    const named = params[2] ?? '';
    const text = params[params.length - 1] ?? '';
    const target =
      named && !named.startsWith('*') && named !== text
        ? isChannelTarget(named)
          ? named
          : this.canonicalDmTarget(named)
        : this.serverTarget();
    const why = code ? `${text} (${code})` : text;
    this.publish({
      type: 'error',
      target,
      text: `Couldn't delete the message: ${why}`,
      raw: { command: 'FAIL', params },
    });
  }

  // ── IRCv3 channel rename (draft/channel-rename, #858) ────────────────────
  /** Ask for draft/channel-rename on the next negotiation, if this connection
   *  may have it. Returns whether it is (now) wanted.
   *
   *  With the cap a rename arrives as one RENAME line; without it the server
   *  PARTs us from the old name and JOINs us to the new one, which works and
   *  splits the history in two. What decides is the engine: one below
   *  protocol minor 9 keeps the old name in the set it replays for a RENAME
   *  sent without a reason (ergo's form), so after the next deploy the app
   *  would be told it sits in a channel that no longer exists. Until the
   *  engine has said hello its minor is unknown, and the answer is no: it
   *  is asked again when the engine starts the dial (onEnginePhase), in time
   *  for the burst, and at each re-attach, where a CAP REQ on a socket held
   *  since before this release picks it up (requestUnnegotiatedCaps, #888). */
  private wantChannelRenameCap(): boolean {
    // irc-framework copies the list to its command handler when connect() is
    // called, and that copy is what it answers CAP LS from. A change made
    // after that (the engine's 'dialing' phase) has to be made there too.
    const handler = (
      this.client as unknown as {
        command_handler?: {
          request_extra_caps?: string[];
          requestExtraCaps?: (caps: string[]) => void;
        };
      }
    ).command_handler;
    const wanted = (this.client.request_extra_caps || []).includes(CHANNEL_RENAME_CAP);
    if (engineConfigured() && !EngineLink.shared().followsChannelRename()) {
      // Wanted through an engine that has since been replaced by an older
      // one: the next socket must not ask.
      if (wanted) {
        const without = (caps: string[] | undefined) =>
          (caps || []).filter((name) => name !== CHANNEL_RENAME_CAP);
        (this.client as unknown as { request_extra_caps: string[] }).request_extra_caps = without(
          this.client.request_extra_caps,
        );
        if (handler?.request_extra_caps) {
          handler.request_extra_caps = without(handler.request_extra_caps);
        }
      }
      return false;
    }
    if (wanted) return true;
    this.client.requestCap(CHANNEL_RENAME_CAP);
    handler?.requestExtraCaps?.([CHANNEL_RENAME_CAP]);
    return true;
  }

  /** `:who RENAME <old> <new> [:<reason>]`: a channel we are in changed its
   *  name and kept everything else. The buffer keeps its id and its history
   *  and takes the new name (db/renameBuffer, the primitive a DM nick-follow
   *  uses), the live state moves with it, and the channel gets a line saying
   *  so.
   *
   *  The reason is optional on the wire both ways: the spec has the server
   *  always send it, empty when there is none, and ergo leaves it off.
   *
   *  ⚠ "A channel we are in" is judged by the buffer, not only the live map.
   *  A rename that happened while no app was attached reaches a fresh process
   *  in the engine's backlog, AFTER the replay has joined it to the new name:
   *  the map has never heard of the old one, the registry holds it with all
   *  its history, and a second, empty row was just minted under the new name.
   *  That is renameBuffer's merge, and the row with the history survives.
   *
   *  ⚠ Known limit, same window: if the user also holds a CLOSED buffer under
   *  the new name (a channel of that name they once left), the replay's JOIN
   *  is taken for a channel they left and is PARTed before this line arrives
   *  to say otherwise (the join handler's restoring arm). The histories still
   *  merge; the user has to join again. Knowing better would take reading
   *  the backlog ahead of the replay. */
  private onRenameLine(msg: { prefix?: string; nick?: string; params?: string[] } | undefined) {
    const params = msg?.params ?? [];
    const from = params[0] ?? '';
    const to = params[1] ?? '';
    // A name holds no space and no comma; anything else in that place is not
    // a name, and acting on it would rename a real buffer to a sentence.
    if (!isChannelTarget(from) || !isChannelTarget(to) || /[\s,]/.test(to)) return;
    // A line the engine gives again, because a predecessor's ack was lost,
    // was acted on then: its row is under the catch-up mark (alreadyPersisted
    // reads the same). Acting twice is not harmless here. If the old name has
    // been taken again since, by a channel joined after the rename, the
    // second pass would merge that channel into this one for good.
    const t = this.engineTransport;
    if (
      this.catchingUp &&
      t?.socket &&
      t.deliveringSeq !== null &&
      t.deliveringSeq <= this.readCatchUpMark(t.socket)
    ) {
      return;
    }
    const reason = (params[2] ?? '').trim();
    const live = this.channelState(from);
    let result: ReturnType<typeof renameBuffer>;
    try {
      const row = getBuffer(this.network.user_id, this.network.id, from);
      // Neither a row nor a live entry: not ours (or this very line, given
      // again after the buffer already moved).
      if (!row && !live) return;
      result = row ? renameBuffer(this.network.user_id, this.network.id, from, to) : undefined;
    } catch (e) {
      console.warn('[rename] channel rename failed:', (e as Error)?.message || e);
      return;
    }
    // A FiSH key is the channel's and goes with it (#1607): it is the same
    // room and the same people, who all still hold the key.
    fishManager.rename(this.network.user_id, this.network.id, from, to);
    // Encryption is keyed by the channel's name on the wire (the e2e tables
    // are wire contexts, db/bufferKeyedTables), so under the new name there
    // is none until it is turned on again. Compared under the network's fold:
    // the row is spelled the way `/e2e on` was typed, the line the way the
    // server spells the channel.
    // Said only when it is true of the new name: a rename that changes case
    // alone keeps its config (the column ignores case), and a name that was
    // encrypted before still is.
    const encryptedAs = (name: string) => {
      const folded = foldTargetFor(this.network.id, name);
      return listE2eChannelConfigs(this.network.user_id, this.network.id).some(
        (cfg) => cfg.enabled && foldTargetFor(this.network.id, cfg.channel) === folded,
      );
    };
    const wasEncrypted = this.quietly(
      () =>
        encryptedAs(from) &&
        !getE2eChannelConfig(this.network.user_id, this.network.id, to)?.enabled &&
        !encryptedAs(to),
      false,
    );
    this.rekeyChannel(from, to);
    if (result?.renamed) {
      this.applyRuleScopeMoves(result.rulesMoved);
      // Closed everywhere: nothing for a client to rekey, and a frame would
      // put a row back in every sidebar (see renameDmForNickChange).
      if (result.open) this.announceBufferRenamed(result);
      // A merge absorbed the row already under the new name, and when that
      // row was the engine replay's it was the one clients held as joined,
      // with the members: they drop it, and keep the old buffer they were
      // told we had left. Say where things stand for the one that is left.
      const merged = this.channelState(to);
      if (result.open && result.merged && merged) {
        this.publish({ type: 'channel-joined', target: merged.name });
        this.publishNames(merged);
        this.publishTopic(merged);
        this.publishChannelModes(merged);
      }
    }
    const by = msg?.nick || (msg?.prefix ?? '').split('!')[0] || 'The server';
    this.publish({
      type: 'motd',
      target: to,
      text: `${by} renamed this channel from ${from} to ${to}${reason ? ` (${reason})` : ''}`,
    });
    if (wasEncrypted) {
      this.publish({
        type: 'error',
        target: to,
        text: `Encryption was on for ${from} and is off for ${to}. Type /e2e on to turn it back on.`,
      });
    }
  }

  /** Move the live state of a channel to its new name: the membership entry
   *  (topic, members and modes ride in it) and the maps keyed by the name.
   *  Leaving an entry behind is how a renamed channel keeps a stale
   *  can't-speak-here mark, or waits forever on a NAMES the old name was owed.
   *
   *  Not moved: what is keyed by the name as it went out on the wire and is
   *  answered under that name (pendingJoins, pendingParts, pendingJoinKeys, a
   *  mode-list fetch in flight). A line still waiting in the send queue for
   *  the old name is left to go: the server refuses it, and says so. */
  private rekeyChannel(from: string, to: string): void {
    const fold = (name: string) => foldTargetFor(this.network.id, name);
    const fromFolded = fold(from);
    const toFolded = fold(to);
    // By the name each entry holds, not by its key: the keys are a plain
    // lowercase of the name we joined under, which on an ascii network is
    // not the fold (`#Ärger` sits under `#ärger`). channelState's rule.
    let oldKey: string | undefined;
    let newTaken = false;
    for (const [key, entry] of this.channels) {
      const folded = fold(entry.name);
      if (folded === fromFolded) oldKey = key;
      else if (folded === toFolded) newTaken = true;
    }
    const ch = oldKey === undefined ? undefined : this.channels.get(oldKey);
    // An entry already under the new name means the engine's replay got here
    // first (see onRenameLine) and every live entry is one the engine says we
    // are in NOW. Then an entry under the old name is not this channel: it is
    // another, renamed to that name later in the same backlog, and it stays.
    if (ch && oldKey !== undefined && !newTaken) {
      this.channels.delete(oldKey);
      ch.name = to;
      this.channels.set(to.toLowerCase(), ch);
      this.joinedFoldedCache = null;
    }
    // A restore step still queued for it asks under the name it has now.
    this.restoreQueue = this.restoreQueue.map((name) => (fold(name) === fromFolded ? to : name));
    const moveIn = (set: Set<string>, a: string, b: string) => {
      if (a !== b && set.delete(a)) set.add(b);
    };
    const moveKey = <V>(map: Map<string, V>, a: string, b: string) => {
      const value = map.get(a);
      if (a === b || value === undefined) return;
      map.delete(a);
      map.set(b, value);
    };
    const fromLower = from.toLowerCase();
    const toLower = to.toLowerCase();
    moveIn(this.unsendableTargets, fromLower, toLower);
    moveKey(this.lastUserSendAt, fromLower, toLower);
    moveKey(this.e2eHintAt, fromLower, toLower);
    moveKey(this.restoreQuiet, fromLower, toLower);
    moveIn(this.namesHeard, fromFolded, toFolded);
    moveKey(this.pendingBackfill, fromFolded, toFolded);
    // A typing notification in flight is dropped, not moved: its record and
    // its timers hold the old name, and a `done` addressed there goes nowhere.
    // The channel stops showing us typing when its own timeout runs out.
    const typing = this.typingOut.get(fromFolded);
    if (typing) {
      if (typing.gapTimer) clearTimeout(typing.gapTimer);
      if (typing.forgetTimer) clearTimeout(typing.forgetTimer);
      this.typingOut.delete(fromFolded);
    }
  }

  /** Rule scopes followed a buffer to its new name (#719): drop the compiled
   *  sets that held the old one, and tell the user's clients their lists
   *  changed. Highlight rules announce themselves on invalidate; the ignore
   *  lists ride an event to wsHub, which owns that frame. */
  private applyRuleScopeMoves(moves: RuleScopeMoves): void {
    for (const networkId of moves.ignore) {
      ignoreRulesService.invalidate(this.network.user_id, networkId);
    }
    if (moves.highlight) highlightRulesService.invalidate(this.network.user_id);
    if (moves.ignore.length > 0) {
      this.publishEphemeral({
        type: 'ignore-lists-moved',
        target: this.serverTarget(),
        scopes: moves.ignore,
      });
    }
  }

  /** `FAIL RENAME <code> [<old> <new>] :<text>`: the server refused a rename
   *  we asked for. Said in the channel it was about when we are in it, the way
   *  a refused kick is (#434), and in the server buffer otherwise (a
   *  `/rename #other #new` from elsewhere, a FAIL that names no channel):
   *  only numerics are printed there on their own, so it would show nowhere. */
  private onRenameFail(params: string[]): void {
    if (!this.replyForUser()) return;
    const code = params[1] ?? '';
    const text = params.length > 2 ? params[params.length - 1] : '';
    const named = params.length > 3 ? params[2] : '';
    const to = params.length > 4 ? params[3] : '';
    const why = text ? (code ? `${text} (${code})` : text) : code || 'the server refused';
    const channel = named ? this.channelState(named) : undefined;
    this.publish({
      type: 'error',
      target: channel ? channel.name : this.serverTarget(),
      text: channel
        ? `Couldn't rename this channel${to ? ` to ${to}` : ''}: ${why}`
        : `Couldn't rename ${named || 'the channel'}${to ? ` to ${to}` : ''}: ${why}`,
      raw: { command: 'FAIL', params },
    });
  }

  serverTarget(): string {
    return `:server:${this.network.id}`;
  }

  // ── IRCv3 metadata (draft/metadata-2, #607) ──────────────────────────────
  // What the cap advertised, or null when the network doesn't have it on.
  metadataLimits(): MetadataLimits | null {
    const cap = this.client.network?.cap as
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
  private subscribeMetadata(): void {
    const limits = this.metadataLimits();
    if (!limits) return;
    const keys = this.metadataKeysToSub(limits, [...this.metadataExtraKeys.keys()]);
    for (const line of subLines(keys)) this.replies.send('lurker', line);
  }

  // Every channel's metadata and its members', and our own, after an engine
  // re-attach: this process holds nothing, and a repeated SUB on a socket that
  // already has the subscriptions is answered with nothing to sync. Lurker's
  // own queries, paced in the low lane behind what the user says.
  private syncMetadataAfterRestore(): void {
    if (!this.metadataLimits()) return;
    this.replies.send('lurker', 'METADATA * SYNC');
    // Each a sweep (#1246): the replies confirm the records this process
    // loaded from the cache, and drop the keys the members unset meanwhile.
    for (const ch of this.channels.values()) this.scheduleMetadataSync(ch.name, 0);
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
    if (fresh.length > 0 && limits && this.sawRegistered) {
      for (const line of subLines(fresh)) this.replies.send('lurker', line);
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
    if (gone.length > 0 && this.metadataLimits() && this.sawRegistered) {
      this.replies.send('lurker', `METADATA * UNSUB ${gone.join(' ')}`);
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
    return this.keepsUserMetadata(nick) || this.monitor.status(nick) !== undefined;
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
    return ownMetadataRefusal(this.state === 'connected', this.metadataLimits());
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
  private noteRawMetadata(line: string, asker: Asker): (() => void) | undefined {
    if (asker === 'lurker' || this.ownMetadataRefusal()) return undefined;
    const write = parseOwnMetadataWrite(line, (target) => this.isSelfNick(target));
    if (!write) return undefined;
    if (write !== 'clear') {
      this.ownMetadataPending.set(write.key, write.value);
      return undefined;
    }
    let asOf: Map<string, string | null> | undefined;
    try {
      asOf = listNetworkMetadata(this.network.id);
    } catch (e) {
      console.warn('[metadata] read failed:', (e as Error)?.message || e);
    }
    return () => {
      try {
        clearNetworkMetadata(this.network.user_id, this.network.id, asOf);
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
  private startOwnMetadataReconcile(resend = true): void {
    this.ownMetadataSettled = false;
    this.ownMetadataReconcileWanted = resend;
    let saved = 0;
    try {
      if (this.canSetOwnMetadata()) saved = listNetworkMetadata(this.network.id).size;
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
    this.replies.send('lurker', 'METADATA * LIST', undefined, {
      onEnd: () =>
        setImmediate(() => {
          if (epoch !== this.ownMetadataEpoch || this.disposed) return;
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
    if (this.state !== 'connected' || !this.canSetOwnMetadata()) return;
    let saved: Map<string, string | null>;
    try {
      saved = listNetworkMetadata(this.network.id);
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
        const now = listNetworkMetadata(this.network.id).get(key);
        return lineFor(now === undefined ? value : now);
      } catch {
        return lineFor(value);
      }
    };
    this.replies.send(asker, lineFor(value), build);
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
        if (this.disposed || this.state !== 'connected' || !this.canSetOwnMetadata()) return;
        let value: string | null | undefined;
        try {
          value = listNetworkMetadata(this.network.id).get(key);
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
    if (!batched && this.replyOwner !== 'unasked') this.ownMetadataPending.delete(change.key);
    if (batched || (command !== '761' && command !== '766' && command !== 'METADATA')) return;
    const owner = this.replyOwner;
    const answer = owner === 'user' || (owner !== null && typeof owner === 'object');
    const elsewhere =
      owner === 'unasked' &&
      this.ownMetadataSettled &&
      (this.client.network?.cap?.enabled ?? []).includes('batch');
    if (!answer && !elsewhere) return;
    const value = ownMetadataToSave(change.key, change.value);
    if (value === undefined) return;
    try {
      saveNetworkMetadata(this.network.user_id, this.network.id, change.key, value);
    } catch (e) {
      console.warn('[metadata] save failed:', (e as Error)?.message || e);
    }
  }

  // A metadata line from the server, whoever asked for it (see the raw handler).
  private onMetadataLine(command: string, params: string[], batched = false): void {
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
      (change.target === '*' || this.isSelfNick(change.target))
    ) {
      this.noteOwnMetadataLine(command, change, batched);
    }
    this.applyMetadata(change);
    // The user's own GET/LIST/SET/DEL, echoed where a /command's reply goes.
    // Everything else — a SUB's sync, a peer's change — lands in state only.
    if (this.replyOwner === 'user' && (command === '761' || command === '766')) {
      const target = change.target === '*' ? this.currentNick || '*' : change.target;
      this.publish({
        type: 'notice',
        target: this.serverTarget(),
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
  private onMetadataFail(params: string[]): void {
    const key = params[3]?.toLowerCase();
    const owner = this.replyOwner;
    if (owner === 'user' && key) this.ownMetadataPending.delete(key);
    if (
      (owner === 'lurker' || owner === 'user') &&
      (params[1] ?? '').toUpperCase() === 'RATE_LIMITED'
    ) {
      this.retryOwnMetadata(key, Number(params[4]));
    }
    if (!this.replyForUser()) return;
    const code = params[1] ?? '';
    const text = params[params.length - 1] ?? '';
    this.publish({
      type: 'error',
      target: this.serverTarget(),
      text: code ? `Metadata: ${text} (${code})` : `Metadata: ${text}`,
      raw: { command: 'FAIL', params },
    });
  }

  // A `METADATA <target> SYNC` after a wait: the server's 774 named it, or a
  // peer joined (syncPeerMetadata). One per target at a time; a peer join
  // landing on a pending one makes it one.
  private scheduleMetadataSync(target: string, retryAfterSec: number, peerJoin = false): void {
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
      if (this.disposed || this.state !== 'connected' || !this.metadataLimits()) return;
      const sync = entry?.peerJoin ? this.peerSyncs.get(key) : undefined;
      // A peer gone again before we asked: nothing to ask about.
      if (entry?.peerJoin && !this.keepsUserMetadata(target)) {
        if (sync) this.dropPeerSync(sync);
        return;
      }
      // A peer sync's line is made as it goes out: queued behind pacing, it
      // names the nick a rename meanwhile gave them.
      if (sync) {
        this.replies.send('lurker', `METADATA ${target} SYNC`, () => `METADATA ${sync.nick} SYNC`, {
          onEnd: (how) => this.endPeerSync(sync, how),
        });
        return;
      }
      // A `*ALL` or channel sync speaks for the members as the line goes out
      // (#1246): the server answers for who is there when it reads it.
      const sweep: MetadataSweep = { scope: new Set(), seen: new Map() };
      this.metadataSweeps.add(sweep);
      this.replies.send(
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
  private syncPeerMetadata(nick: string): void {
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
      this.client.emit('lurker metadata', { target: nick, key, value: null, owner: 'lurker' });
    }
    if (Object.keys(record).length === 0) this.userMetadata.delete(lower);
    this.noteMetadataDirty(lower);
    this.publishUserMetadata(nick, Object.keys(record).length ? record : null);
  }

  // A peer-join sync follows a rename (#1246): one still waiting is asked by
  // the new name; one on the wire answers under it.
  private rekeyPeerSync(oldNick: string, newNick: string): void {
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
      target === '*ALL' ? [...this.channels.values()] : [this.channelState(target)].filter(Boolean);
    for (const ch of channels) {
      for (const lower of ch!.members.keys()) if (!this.isSelfNick(lower)) scope.add(lower);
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
        this.client.emit('lurker metadata', { target: nick, key, value: null, owner: 'lurker' });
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
      const ch = this.channelState(change.target);
      if (!ch) return;
      if (!ch.metadata) ch.metadata = {};
      if ((ch.metadata[change.key] ?? null) === value) return;
      if (value === null) delete ch.metadata[change.key];
      else ch.metadata[change.key] = value;
      this.publishEphemeral({
        type: 'channel-metadata',
        target: ch.name,
        values: channelMetadataView(ch.metadata, avatarClientUrl),
      });
      this.noteOwnedMetadataChange(ch.name, change.key, value);
      return;
    }
    const nick = change.target === '*' ? this.currentNick : change.target;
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
    const owner = this.replyOwner;
    if (owner == null || owner === 'unasked') return;
    this.client.emit('lurker metadata', { target, key, value, owner });
  }

  // Aimed at the server pseudo-buffer like peer-presence, so a closed DM's
  // guard doesn't drop it; `nick` is the client's key. `values: null` forgets.
  private publishUserMetadata(nick: string, record: MetadataRecord | null): void {
    this.publishEphemeral({
      type: 'user-metadata',
      target: this.serverTarget(),
      nick,
      values: record ? userMetadataView(record, avatarClientUrl) : null,
    });
  }

  // A nick we share no channel with and don't watch gets no more updates.
  // Ourselves and tracked DM peers stay. Anyone else's record becomes their
  // last known profile (#1246): kept, so the lines they wrote keep their
  // avatar, and dated, so the snapshot can age it off the wire. One with no
  // line left to dress goes, and clients are told to forget it.
  private forgetUserMetadata(nick: string): void {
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
      return nickHasChatLines(this.network.id, nick);
    } catch (e) {
      console.warn('[metadata] line probe failed:', (e as Error)?.message || e);
      return true;
    }
  }

  // The nick is here (a JOIN, a NAMES, a watch): their departure, if one was
  // dated, is over. Presence itself is read from the maps; this is the date.
  // A record the snapshot had aged off the wire is sent now: the sync that
  // follows says nothing when nothing changed.
  private noteNickPresent(lower: string): void {
    if (!this.metadataAbsent.has(lower)) return;
    const shown = this.metadataInSnapshot(lower);
    this.metadataAbsent.delete(lower);
    this.noteMetadataDirty(lower);
    const record = this.userMetadata.get(lower);
    if (!shown && record) this.publishUserMetadata(this.nickSpelling(lower), record);
  }

  // The socket went: nobody is present now. The records stay as last known
  // (#1246); the next registration's SYNCs make those still there live again.
  private markAllMetadataAbsent(): void {
    const now = new Date().toISOString();
    for (const lower of this.userMetadata.keys()) {
      if (this.isSelfNick(lower)) continue;
      this.metadataUnconfirmed.add(lower);
      if (this.metadataAbsent.has(lower) || this.keepsUserMetadata(lower)) continue;
      this.metadataAbsent.set(lower, { nick: this.nickSpelling(lower), since: now });
      this.noteMetadataDirty(lower);
    }
  }

  // How the server last spelled a nick, for the row and the frames; the key
  // when it never did (a cache row written before the spelling was kept).
  private nickSpelling(lower: string): string {
    return this.metadataNicks.get(lower) ?? lower;
  }

  // Whether a nick's record rides the snapshot (#1246): a present nick's
  // always; a departed one's for METADATA_ABSENT_SNAPSHOT_DAYS after they
  // left. On disk it stays as long as they have a line (pruneAbsentMetadata).
  private metadataInSnapshot(lower: string): boolean {
    const absent = this.metadataAbsent.get(lower);
    if (!absent || this.keepsUserMetadata(lower)) return true;
    return Date.now() - Date.parse(absent.since) < METADATA_ABSENT_SNAPSHOT_DAYS * 86_400_000;
  }

  /**
   * Drop the departed nicks' records that have no line left to dress (#1246):
   * retention took the lines. Run after each retention pass (ircManager).
   */
  pruneAbsentMetadata(): void {
    if (this.disposed) return;
    this.flushMetadataCache();
    const present = [...this.userMetadata.keys()].filter((lower) => this.keepsUserMetadata(lower));
    let gone: Array<{ nick: string; nickLower: string }>;
    try {
      gone = pruneUserMetadataCache(this.network.id, present);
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
  private loadMetadataCache(): void {
    let rows: CachedUserMetadata[];
    try {
      pruneUserMetadataCache(this.network.id, []);
      rows = listUserMetadataCache(this.network.id);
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

  private noteMetadataDirty(lower: string): void {
    // A disposed connection's rows are the next one's (or nobody's): dispose
    // flushed what it had, and the 'close' that follows must not write again.
    if (this.disposed) return;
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
      writeUserMetadataCache(this.network.user_id, this.network.id, entries);
      this.metadataDirty.clear();
    } catch (e) {
      // Still dirty: the next change's timer, or the next flush, writes them.
      console.warn('[metadata] cache write failed:', (e as Error)?.message || e);
      if (!this.disposed) {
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
    if (this.isSelfNick(nick) || this.trackedPeers.has(nick.toLowerCase())) return true;
    return this.inSharedChannel(nick);
  }

  private inSharedChannel(nick: string): boolean {
    const lower = nick.toLowerCase();
    for (const ch of this.channels.values()) if (ch.members.has(lower)) return true;
    return false;
  }

  // After we leave a channel: everyone we only knew from there. Deleting the
  // current key while iterating a Map is defined behaviour.
  private sweepUserMetadata(): void {
    for (const lower of this.userMetadata.keys()) this.forgetUserMetadata(lower);
  }

  // Bail-out for transition writes: gate by tracked-peer set and self-nick.
  // Returns the eligible canonical nick (preserving the case as sent),
  // or null when the caller should no-op.
  eligiblePeer(nick: string | undefined | null): string | null {
    if (!nick) return null;
    const me = this.currentNick;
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
    this.publishEphemeral({
      type: 'peer-presence',
      target: this.serverTarget(),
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
      this.forgetAccepted(canonical);
      // Gone, and the account we heard of with them (#646).
      this.heardAccounts.delete(canonical.toLowerCase());
      this.syncPeerAccount(canonical);
    } else this.noteSeenOnline(canonical);
    const prev = getPeerPresence(this.network.id, canonical);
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
        const next = writePeerState(this.network.id, canonical, 'away', prev.stateAt, awayMessage);
        this.publishPeerPresence(canonical, next);
      }
      return;
    }
    const stateAt = new Date().toISOString();
    const message = state === 'away' ? awayMessage || null : null;
    const next = writePeerState(this.network.id, canonical, state, stateAt, message);
    // away/back arrive via away-notify (+extended-monitor), not the MONITOR
    // numerics, so the 'users online/offline' handlers never log them. Mirror
    // their 'Presence:' line here — already gated to tracked peers (eligiblePeer)
    // and to real transitions (the allowed check above), so a busy channel's
    // /away traffic stays out of the system log. (#310)
    if (state === 'away') {
      this.logNet(`Presence: ${canonical} away${message ? ` (${message})` : ''}`);
    } else if (state === 'back') {
      this.logNet(`Presence: ${canonical} back`);
    }
    // A genuine offline→online transition (not first-sight null→online, which
    // covers a freshly-added watch / the MONITOR seed) is the only one that
    // should drive a "came online" notification. Kept computed so the
    // favorites-based friend-online push can consume it without re-plumbing.
    const cameOnline = state === 'online' && prevState === 'offline';
    // A watched DM peer back online (#1269): the record we hold is their last
    // session's. Ask, and let the reply's end drop what they no longer set.
    if (cameOnline && !this.inSharedChannel(canonical)) this.syncPeerMetadata(canonical);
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
    if (this.disposed) return;
    for (const nick of this.trackedPeers.keys()) {
      this.markPeerEvent(nick, 'offline');
    }
    this.forgetPeerAccounts();
  }

  // Nobody's account outlives the socket that told us of it (#646): on a socket
  // close, and when the engine dials a new socket for one that died while our
  // link to it was down. Said outright, not through syncPeerAccount, so it
  // holds whatever the state and the member maps say at that moment.
  private forgetPeerAccounts(): void {
    this.heardAccounts.clear();
    for (const nick of this.toldPeerAccounts.keys()) {
      this.publishEphemeral({
        type: 'peer-account',
        target: this.serverTarget(),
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
    if (this.state !== 'connected') return null;
    const shared = this.channelAccountOf(lower);
    if (shared !== undefined) return shared;
    return this.heardAccounts.get(lower) ?? null;
  }

  // What the channels we share with `lower` say: an account, null for logged
  // out, undefined when none of them knows.
  private channelAccountOf(lower: string): string | null | undefined {
    for (const ch of this.channels.values()) {
      const account = ch.members.get(lower)?.account;
      if (account !== undefined) return account;
    }
    return undefined;
  }

  // Tell clients a tracked peer's account if it isn't what they were last told.
  // Cheap for anyone else: called on every part, quit and account change.
  private syncPeerAccount(nick: string): void {
    const lower = nick.toLowerCase();
    // What a shared channel says replaces what we heard before it, for good:
    // when they leave that channel, an older line of theirs must not speak for
    // an account the channel may since have seen them log out of.
    if (this.heardAccounts.has(lower) && this.channelAccountOf(lower) !== undefined) {
      this.heardAccounts.delete(lower);
    }
    const account = this.trackedPeers.has(lower) ? this.peerAccountOf(lower) : null;
    if ((this.toldPeerAccounts.get(lower) ?? null) === account) return;
    if (account === null) this.toldPeerAccounts.delete(lower);
    else this.toldPeerAccounts.set(lower, account);
    this.publishEphemeral({
      type: 'peer-account',
      target: this.serverTarget(),
      nick,
      account,
    });
  }

  // What a tracked peer's line to us, or a WHOIS of them, says of their
  // account. `absentMeansOut`: no account here is the server saying they are
  // logged out — true of a line under account-tag, never of a WHOIS, which
  // many networks answer without a 330 for anyone.
  private noteHeardAccount(nick: string, raw: unknown, absentMeansOut: boolean): void {
    const lower = nick.toLowerCase();
    if (!this.trackedPeers.has(lower)) return;
    const account = raw === undefined || raw === '' ? null : normalizeAccount(raw);
    if (typeof account === 'string') this.heardAccounts.set(lower, account);
    else if (absentMeansOut) this.heardAccounts.delete(lower);
    this.syncPeerAccount(nick);
  }

  // After we leave a channel, or a nick stops being tracked: whoever's account
  // we can no longer vouch for.
  private syncAllPeerAccounts(): void {
    const nicks = new Set([...this.trackedPeers.keys(), ...this.toldPeerAccounts.keys()]);
    for (const nick of nicks) this.syncPeerAccount(nick);
  }

  // Every tracked peer with a known account, for the snapshot.
  private peerAccountsView(): Record<string, string> {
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
    return this.regainNick ? [this.regainNick, ...nicks] : nicks;
  }

  // Whether Lurker itself watches `nick`: a tracked peer or the regain nick.
  private isOwnMonitorNick(nick: unknown): boolean {
    if (typeof nick !== 'string') return false;
    const lower = nick.toLowerCase();
    return this.trackedPeers.has(lower) || this.regainNick?.toLowerCase() === lower;
  }

  // Bring the network's MONITOR list in line with Lurker's nicks and those of
  // every attached bouncer client (see monitorList.ts). Sends nothing until
  // ISUPPORT confirms MONITOR, or while the socket is down; the seed catches up.
  syncMonitor(): MonitorSync | null {
    if (!this.useMonitor || this.state !== 'connected' || this.disposed) return null;
    return this.monitor.sync(this.ownMonitorNicks(), this.monitorLimit);
  }

  // Apply a raw MONITOR +, - or C (a connect command, or /quote) to the raw
  // sender's own list and sync, the way a bouncer client's MONITOR works. Sent
  // verbatim it would change the network's list behind MonitorList's back: a
  // MONITOR C would clear every watch while the list still counted them. L and S
  // go out as sent, and so does anything on a network known to lack MONITOR,
  // which answers 421. True if the line was handled here.
  private takeRawMonitor(line: string): boolean {
    if (!this.applyRawMonitor(line)) return false;
    this.syncMonitor();
    return true;
  }

  // takeRawMonitor's change to the raw sender's list, without the sync. False
  // if the line isn't a MONITOR +, - or C, or has to go out as sent.
  private applyRawMonitor(line: string): boolean {
    const m = /^MONITOR\s+([+\-C])(?:\s+:?(\S+))?\s*$/i.exec(line.trim());
    if (!m || (this.isupportComplete && !this.useMonitor)) return false;
    if (m[1].toUpperCase() === 'C') {
      this.rawMonitored.clear();
    } else {
      for (const target of (m[2] ?? '').split(',').filter(Boolean)) {
        const key = target.toLowerCase();
        if (m[1] === '-') this.rawMonitored.delete(key);
        else if (!this.rawMonitored.has(key)) this.rawMonitored.set(key, target);
      }
    }
    this.monitor.addHolder(this.rawMonitorHolder);
    return true;
  }

  // A raw MONITOR + failed for these nicks, for lack of room or because the
  // network refused them. Stop asking for them and say so, because the 734
  // itself stays out of the server buffer.
  private dropRawMonitors(nicks: string[], limit: number | string): void {
    for (const nick of nicks) this.rawMonitored.delete(nick.toLowerCase());
    this.publish({
      type: 'notice',
      target: this.serverTarget(),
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
    if (this.restoring) {
      const commands = this.network.connect_commands;
      if (typeof commands === 'string') {
        for (const line of commands.split(/\r?\n/)) this.applyRawMonitor(line);
      }
      try {
        this.withPriority('low', () => this.client.raw('MONITOR C'));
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
      this.publish({
        type: 'notice',
        target: this.serverTarget(),
        nick: 'lurker',
        notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
        text: `MONITOR limit (${result.limit}) reached; live presence skipped for ${overflow} nick${overflow === 1 ? '' : 's'}.`,
      });
    }
  }

  // A CASEMAPPING token seen on a raw 005 line (#707) — a declaration by
  // construction, never irc-framework's default (see the 'raw' handler). The
  // declared fold is a property of the network ROW, not the socket: stored
  // once, compared per token, and only a CHANGE does real work — a reconnect
  // that re-declares the stored value is one cached compare and out. No
  // latch, deliberately: the stored===declared compare is already idempotent,
  // and a latch would freeze the first token of a burst against a correction
  // on a later line. Unknown values store nothing: the network keeps the
  // legacy fold rather than adopting a rule we can't implement.
  //
  // On a change, db/refoldBuffers stores the mapping and rewrites the
  // registry in ONE transaction (a failed refold leaves the mapping unstored,
  // so the next 005 retries) — drifted folds rewrite silently, rows that now
  // fold together (`#foo[bar]`/`#foo{bar}` under rfc1459) merge, each merge
  // announced like a DM nick-collision. In-memory per-target maps
  // (unsendableTargets & co.) are keyed by the wire name, which a re-fold
  // doesn't change, so they're left alone.
  private adoptDeclaredCasemapping(rawValue: string): void {
    const declared = normalizeCasemapping(rawValue);
    if (!declared) return;
    try {
      const stored = networkCasemapping(this.network.id);
      if (stored === declared) return;
      // Synchronous by design (better-sqlite3), and bounded: each merge
      // moves one chunk of the absorbed row's history here and leaves the
      // rest to the background drain (#1307, db/bufferMergeDrain.ts). The
      // duration is logged so a slow one is visible rather than a mystery
      // stall; it does not cover the drain.
      const startedAt = Date.now();
      const merges = refoldNetworkBuffers(this.network.user_id, this.network.id, declared);
      this.logNet(
        `CASEMAPPING ${declared}${stored ? ` (was ${stored})` : ''}` +
          (merges.length
            ? `; merged ${merges.length} case-colliding buffer${merges.length === 1 ? '' : 's'}`
            : '') +
          ` (refold ${Date.now() - startedAt}ms)`,
      );
      // Before the merges below: a client folds the names in those frames by
      // the rule that made them one buffer.
      this.publishEphemeral({
        type: 'casemapping',
        target: this.serverTarget(),
        casemapping: declared,
      });
      for (const m of merges) {
        this.applyRuleScopeMoves(m.rulesMoved);
        // A closed survivor (both twins were closed) is never announced:
        // clients hold no state for closed buffers, so there is nothing to
        // correct — and a merged frame would make them materialize a sidebar
        // row for a conversation closed everywhere.
        if (m.survivorOpen) {
          this.announceBufferRenamed({
            from: m.absorbedTarget,
            to: m.survivorTarget,
            bufferId: m.survivorId,
            merged: true,
            mergedFromBufferId: m.absorbedId,
            draftChanged: m.draftChanged,
          });
        }
        // A merged DM must hand over its presence watch: the hydration seed
        // ran at 001 (before this 005) against pre-refold rows, so the
        // absorbed spelling holds a MONITOR slot for a registry row that no
        // longer exists — stranded until reconnect, consuming the shared cap.
        // The surviving spelling may never have been seeded at all (a closed
        // survivor absorbed an open twin). Tracked-implies-open: a closed
        // survivor gets no watch — the seed skips closed DMs, and a stray
        // watch here would strand a capped slot on a hidden conversation.
        // Both trackers refcount, so this is safe when the survivor was
        // already watched. Per-target maps (unsendableTargets & co.) are
        // left alone deliberately: they key by wire name, sends go out under
        // the surviving buffer's name from here on, and the dead spelling's
        // entries are inert residue until the socket closes.
        if (kindForTarget(m.absorbedTarget) === 'dm') {
          this.untrackDmPeer(m.absorbedTarget);
          if (m.survivorOpen) this.trackDmPeer(m.survivorTarget);
        }
      }
      // The folds themselves moved; any membership index built on the old
      // rule is stale.
      this.joinedFoldedCache = null;
    } catch (e) {
      console.warn('[casemapping] capture/refold failed:', (e as Error)?.message || e);
    }
  }

  /** The one builder for the buffer-renamed announcement, shared by the DM
   *  nick-follow and the casemapping refold so the frame shape cannot drift
   *  between its two producers. `to` is ALWAYS the surviving buffer's final
   *  name and `mergedFromBufferId` the absorbed row — clients identify the
   *  absorbed side by that id, never by which of from/to it sat under
   *  (docs §9.7: the two producers orient from/to differently). */
  private announceBufferRenamed(r: {
    from: string;
    to: string;
    bufferId: number;
    merged: boolean;
    mergedFromBufferId?: number;
    draftChanged: boolean;
  }): void {
    this.publishEphemeral({
      type: 'buffer-renamed',
      target: r.to,
      from: r.from,
      to: r.to,
      bufferId: r.bufferId,
      merged: r.merged,
      ...(r.mergedFromBufferId != null ? { mergedFromBufferId: r.mergedFromBufferId } : {}),
      draftChanged: r.draftChanged,
    });
  }

  // ---- presence watch list (shared MONITOR + peer_presence_state rails) ----
  // weechat/irssi parity (#695): the DM buffer follows the person through a
  // /nick. The rename itself is one registry UPDATE (db/renameBuffer);
  // in-memory per-target state and the MONITOR watch re-key alongside; the
  // announcement rides publishEphemeral to wsHub, which fans the
  // buffer-renamed frame (plus merge follow-ups) to every device. The
  // "is now known as" row is persisted AFTER the rename so it lands under
  // the buffer's new name — both clients already render type:'nick' rows,
  // so the DM shows the same line a shared channel does.
  //
  // Closed DMs rename too: their history should follow the person, and a
  // rename never reopens (state carries over; a merge takes the open state
  // if EITHER side was open — see renameBuffer).
  //
  // Deliberately unconditional (no setting): weechat and irssi both do this
  // without asking. irssi's user@host re-identification (renaming when the
  // peer RECONNECTS under a new nick, no NICK seen) is out of scope — see #695.
  private renameDmForNickChange(
    oldNick: string,
    newNick: string,
    userhost: string | null,
    time: unknown,
  ): void {
    let result: ReturnType<typeof renameBuffer>;
    try {
      const row = getBuffer(this.network.user_id, this.network.id, oldNick);
      if (!row || row.kind !== 'dm') return;
      result = renameBuffer(this.network.user_id, this.network.id, oldNick, newNick);
    } catch (e) {
      console.warn('[nick] DM rename failed:', (e as Error)?.message || e);
      return;
    }
    if (!result?.renamed) return;
    const oldLower = oldNick.toLowerCase();
    const newLower = newNick.toLowerCase();
    if (oldLower !== newLower) {
      // Per-target in-memory state follows the buffer. Each map is keyed by
      // the folded target; leaving an entry behind resurrects the exact bug
      // class renameChannel's comment catalogues (a stale can't-speak-here
      // flag, a leaked one-shot WHO suppression).
      //
      // ⚠ The outstanding-CTCP queue is NOT one of these, though it used to be
      // listed here. It keys on the nick as ADDRESSED, not on a buffer, and a
      // /ctcp can be issued from a channel with no DM at all — so it re-keys
      // from the 'nick' handler, which fires for every peer rename rather than
      // only the ones that rename a DM. See rekeyCtcpOutstanding.
      if (this.unsendableTargets.delete(oldLower)) this.unsendableTargets.add(newLower);
      const lastSend = this.lastUserSendAt.get(oldLower);
      if (lastSend !== undefined) {
        this.lastUserSendAt.delete(oldLower);
        this.lastUserSendAt.set(newLower, lastSend);
      }
      // lastNickIntent is deliberately NOT re-keyed, though it looks like it
      // belongs here. The maps above are keyed by the TARGET, which follows the
      // buffer through a rename; that one is keyed by the nick as we addressed
      // it on the wire, because that is the nick a 401 will name back at us.
      // Moving it to the new nick would break the lookup rather than fix it,
      // and the stale entry it leaves can only ever suppress a channel
      // attribution, which is the safe direction. It expires on its own window
      // and is cleared wholesale by resetSendState.
      const hint = this.e2eHintAt.get(oldLower);
      if (hint !== undefined) {
        this.e2eHintAt.delete(oldLower);
        this.e2eHintAt.set(newLower, hint);
      }
      // MONITOR follows the person: untrack first so the shared-watch
      // refcount can't strand the old nick, then watch the new one — the
      // renamed DM's presence dot stays live instead of going stale until
      // the next reconnect.
      this.untrackDmPeer(oldNick);
      this.trackDmPeer(newNick);
    }
    // Before the announcement: wsHub re-serves the DM's counts on it, and a
    // mute that followed the buffer has to be in the compiled set by then.
    this.applyRuleScopeMoves(result.rulesMoved);
    // A closed DM renames silently: clients hold no state for closed buffers,
    // so there is nothing to rekey — and a MERGED frame for one would make
    // them materialize a sidebar row for a conversation closed everywhere.
    if (result.open) this.announceBufferRenamed(result);
    // The DM's own "x is now known as y" line — same row shape the channel
    // loop above persists, no new renderer work anywhere.
    this.publish({
      type: 'nick',
      target: result.to,
      nick: oldNick,
      newNick,
      userhost,
      time,
    });
  }

  // trackDmPeer/untrackDmPeer are thin wrappers over the reference-counted
  // helpers below: the wire watch and the DB row are added on the first reason
  // and removed on the last.

  // In-memory only: record that `lower` is watched for `reason`, merging with
  // any existing entry. Does NOT touch the wire — hydration uses this and the
  // MONITOR seed sends the batched `MONITOR +` afterward.
  private addPeerReason(lower: string, reason: TrackReason): void {
    // Before the set: whether their record was on the wire is judged as
    // things were.
    this.noteNickPresent(lower);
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
    const me = this.currentNick;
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
    if (this.state === 'connected' && !this.inSharedChannel(nick)) this.syncPeerMetadata(nick);
    if (!this.useMonitor || this.state !== 'connected') return true;
    const listed = this.monitor.status(nick);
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
        this.publish({
          type: 'notice',
          target: this.serverTarget(),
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
    this.monitor.requestStatus();
    return true;
  }

  // Tear down the shared MONITOR watch + peer_presence_state row for a nick we
  // no longer watch for any reason. Safe on an untracked nick (clears a stale
  // row). The sync keeps the nick listed while a bouncer client still watches it.
  private teardownPeerWatch(nick: string): void {
    this.syncMonitor();
    try {
      deletePeerPresence(this.network.id, nick);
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
    for (const row of listPeerPresenceForNetwork(this.network.id)) {
      if (!row) continue;
      if (this.trackedPeers.has(row.nick.toLowerCase())) continue;
      try {
        deletePeerPresence(this.network.id, row.nick);
      } catch (e) {
        console.warn('[presence] orphan sweep failed:', (e as Error)?.message || e);
      }
    }
  }

  // An incoming DM (or DM activate) makes this nick a tracked DM peer; presence
  // then rides MONITOR. Returns true on a fresh add.
  trackDmPeer(nick: string | undefined | null): boolean {
    // `@#chan` is some of a channel, not someone to watch for.
    if (nick && this.statusTarget(nick)) return false;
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
    this.heardAccounts.delete(lower);
    this.syncPeerAccount(nick);
    this.teardownPeerWatch(nick);
    // Nothing watches them now; what we hold of their metadata only goes stale.
    this.forgetUserMetadata(nick);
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
      !hasConversationForTarget(this.network.id, nick) &&
      hasMessageForTarget(this.network.id, nick)
    ) {
      return;
    }
    this.trackDmPeer(nick);
  }

  // Update the away flag for `nick` across every channel they're in and
  // re-broadcast names for each affected channel so clients re-render the
  // nicklist. Silent if the nick isn't tracked anywhere.
  applyMemberAway(nick: string, away: boolean): void {
    const lower = nick.toLowerCase();
    const next = !!away;
    for (const ch of this.channels.values()) {
      const m = ch.members.get(lower);
      if (!m) continue;
      if (m.away === next) continue;
      m.away = next;
      this.publishNames(ch);
    }
  }

  /** Cancel the reconnect rejoin for a channel the server durably refuses, and
   *  say so where the user is already watching the refusal (#868).
   *
   *  Gated on the row ALREADY being an autojoin: a manual `/join #private` that
   *  gets a 473 persisted nothing in the first place (joinChannel writes on the
   *  echo, never the request), so there is no subscription to cancel and no
   *  reason to announce one. Only a row that claims we belong here — a real
   *  membership the ircd has now locked us out of, or a config-seeded default
   *  channel that has never managed its first join — reaches the write.
   *
   *  Deliberately does NOT touch the buffer's open/closed state or its history.
   *  The channel may well become joinable again; what stops is the retrying. */
  private stopAutojoining(name: string, tag: string): void {
    // The identification race, which is the same one 477 is excluded for.
    // Account-based channel access is the NORMAL way it is granted — +i with
    // an invex `+I $a:account`, +b with an exempt `+e $a:account` — and both
    // only start matching once the server considers us identified. Our
    // connect_commands (the NickServ IDENTIFY) and the autojoin batch both
    // fire on 'registered', in the same tick; the WAIT verb exists precisely
    // because services lag that. So a 473/474 arriving before RPL_LOGGEDIN
    // may just be "NickServ hasn't caught up", and acting on it would
    // unsubscribe someone from a channel they belong to.
    //
    // SASL completes before 001, so a SASL network is already identified by
    // the time the rejoin goes out and this costs it nothing. A network with
    // no credentials configured has nothing to wait for, so a rejection there
    // is as durable as it will ever be. The one deliberately conservative case
    // is a NickServ network whose server never sends 900: we simply never act,
    // which is the right way to be wrong.
    if (!this.identifiedToServices && this.awaitingIdentification()) {
      // Kept for the login instead, where an account is what lets us in (#917).
      // Not a wrong key, which no login mends.
      if (tag !== 'bad_channel_key') this.noteJoinRefusedBeforeLogin(name);
      return;
    }
    const canonical = canonicalChannelTarget(name, this.channels) ?? name;
    try {
      if (!isBufferAutojoin(this.network.user_id, this.network.id, canonical)) return;
      setBufferAutojoin(this.network.user_id, this.network.id, canonical, false);
    } catch (_) {
      return;
    }
    const why = PERMANENT_JOIN_REJECTION_REASONS[tag] ?? 'the server refused the join';
    // The retry has to name a key for +k: a bare `/join #x` repeats the JOIN
    // that just failed, with the same stored key or with none. Telling a user
    // to run the command that reproduces their failure is worse than saying
    // nothing.
    const retry = tag === 'bad_channel_key' ? `/join ${canonical} <key>` : `/join ${canonical}`;
    this.publish({
      type: 'notice',
      target: this.serverTarget(),
      nick: 'lurker',
      notable: false, // a status line, not unread-worthy — same as the nick-fallback notice
      text: `Stopped auto-joining ${canonical} because ${why}. Use ${retry} to try again.`,
    });
  }

  /** Whether this connection is configured to identify to services but hasn't
   *  been confirmed yet. SASL lands before 001; NickServ via connect_commands
   *  lands whenever it lands.
   *
   *  connect_commands is a general-purpose script (people put `JOIN #foo` and
   *  `MODE me +x` in it), so its mere presence says nothing — gating on that
   *  would disable this feature outright for anyone using it for ordinary
   *  things on a server that never sends 900. Look for identification
   *  vocabulary instead.
   *
   *  A heuristic, and deliberately a generous one: a false positive costs a
   *  channel that keeps retrying (the status quo), while a false negative
   *  un-subscribes someone mid-race. When in doubt, wait. */
  private awaitingIdentification(): boolean {
    // sasl_password, not just sasl_account: connect() attempts SASL whenever a
    // PASSWORD is set, falling back to the nick as the authcid — so keying only
    // on the account missed a password-only setup entirely. It matters because
    // identifiedToServices is set by RPL_LOGGEDIN (900) alone, and a server may
    // answer a successful SASL with 903 and no 900 at all; the gate is then the
    // only thing standing between an early 473 and a durable unsubscribe.
    if (this.network.sasl_account || this.network.sasl_password) return true;
    // A CertFP network identifies on the certificate, which means SASL EXTERNAL
    // leaves sasl_account empty — and a NickServ that recognises the fingerprint
    // passively needs no account field at all. Either way identification is
    // pending, and a +R channel's rejoin must wait for it. (#459)
    if (this.network.client_cert) return true;
    const commands = this.network.connect_commands;
    return !!commands && SERVICES_IDENTIFY_HINT.test(commands);
  }

  // Forget a channel the server has told us we are not on, outside the normal
  // PART echo: a forward (470) or a refused part (442). Drops it from the
  // joined set, corrects the buffers row, and announces the part so the
  // buffer stops rendering as joined.
  //
  // The DB write is deliberately NOT gated on the channel being in
  // this.channels — a stale autojoin row can outlive the in-memory entry (e.g.
  // across a restart, where the auto-JOIN was forwarded away), and that row is
  // what auto-rejoins on every reconnect. The two states are corrected
  // independently because they answer different questions: this.channels is
  // live membership, the row's autojoin drives the reconnect rejoin.
  //
  // `forget` (the 470 forward): a channel we were never in. With history the
  // buffer must survive (the user can read and now close it — the old
  // un-closable-#apple case); it just loses autojoin and any stored key.
  // Without history there is nothing to show, so any row (a configured
  // default channel the server now forwards) goes entirely. All three writes
  // are update-or-delete only — a 442 for a channel with no row conjures
  // nothing.
  private evictChannel(name: string, { forget = false }: { forget?: boolean } = {}): void {
    const canonical = canonicalChannelTarget(name, this.channels) ?? name;
    this.deleteChannel(name.toLowerCase());
    let favoritesChanged = false;
    let categoriesChanged = false;
    try {
      if (forget && !hasMessageForTarget(this.network.id, canonical)) {
        // Unfavorite BEFORE the hard delete: letting the FK cascade take the
        // favorite row would skip the renumber and leave every connected
        // client holding a ghost favorites entry for the dead buffer id. The
        // flag rides the channel-parted event so wsHub re-publishes the
        // authoritative list.
        favoritesChanged = unfavoriteBuffer(this.network.user_id, this.network.id, canonical);
        // A category row cascades cleanly, but clients still hold it (#1531).
        categoriesChanged = uncategorizeBuffer(this.network.user_id, this.network.id, canonical);
        deleteBuffer(this.network.user_id, this.network.id, canonical);
      } else {
        setBufferAutojoin(this.network.user_id, this.network.id, canonical, false);
        if (forget) {
          setBufferChannelKey(this.network.user_id, this.network.id, canonical, null);
        }
      }
    } catch (_) {
      /* ignore */
    }
    this.publish({
      type: 'channel-parted',
      target: canonical,
      ...(favoritesChanged ? { favoritesChanged: true } : {}),
      ...(categoriesChanged ? { categoriesChanged: true } : {}),
    });
  }

  /** Fold-aware live membership (#707): is `name` one of this connection's
   *  joined channels under the network's declared CASEMAPPING? The channels
   *  map is keyed by the legacy-lowercased WIRE name, so a raw
   *  `.has(x.toLowerCase())` probe has two failure modes on a declared
   *  network — it misses a fold-variant spelling (`#foo{bar}` asked, joined
   *  as `#foo[bar]`), and it over-folds Unicode (on an ascii network
   *  `#Ärger` must NOT read joined via its distinct case-twin `#ärger`).
   *  Folding BOTH sides with the network's rule is the one comparison that's
   *  right everywhere; on an undeclared network it reduces to exactly the
   *  old map probe. One fold + one Set probe per call — the folded index is
   *  rebuilt lazily after any channels-map mutation or a mapping change,
   *  because this backs per-buffer loops (snapshot shells, mark-all-read)
   *  where a per-call scan would be O(buffers × channels) on the same
   *  event-loop-sensitive path the snapshot-starvation fixes targeted. It is
   *  the single definition every consumer must use instead of the
   *  idiomatic-looking raw probe. */
  isChannelJoined(name: string): boolean {
    if (!this.joinedFoldedCache) {
      const set = new Set<string>();
      for (const ch of this.channels.values()) set.add(foldTargetFor(this.network.id, ch.name));
      this.joinedFoldedCache = set;
    }
    return this.joinedFoldedCache.has(foldTargetFor(this.network.id, name));
  }

  /** Whether we are in `name`, or about to be: membership plus the one state
   *  the channels map can't see, a JOIN we sent whose echo hasn't landed.
   *  Membership is echo-written, so between the request and its echo the map
   *  says "no" for a channel we are about to be in, and a command sent now
   *  reaches the server behind that JOIN.
   *
   *  This is the probe for a caller deciding whether to ACT on the network —
   *  whether a close owes a PART. Being wrong one way leaks a 442 to every
   *  attached client (#967); being wrong the other leaves the user in a
   *  channel they closed. isChannelJoined stays the probe for rendering what
   *  we know now.
   *
   *  ⚠ And a PART on the wire takes it back off. Membership is echo-written in
   *  both directions, so the map still says yes for a channel we have already
   *  parted — from an attached client, from another tab, or from this very
   *  close a moment ago. Acting on that is the second PART and the 442 all over
   *  again, which also makes a close of an already-closed buffer idempotent on
   *  the wire.
   *
   *  ⚠ `restoring` is deliberately NOT part of this. A restore's replayed
   *  self-JOIN already reconciles a channel whose row says autojoin=0 or
   *  closed by PARTing it ("this is that PART, late", in the join handler), so
   *  a caller that also parted would send it twice and the loser would draw
   *  the 442. The replay owns that window; nobody else writes into it. */
  mayBeJoined(name: string): boolean {
    const folded = foldTargetFor(this.network.id, name);
    if (this.pendingParts.has(folded)) return false;
    return this.isChannelJoined(name) || this.pendingJoins.has(folded);
  }

  /** Closing `name`'s buffer: if a JOIN for it is still unanswered, have its
   *  echo send the PART (see cancelledJoins) and return true. False means no
   *  JOIN is on its way and the caller's own PART is the one that's owed. */
  cancelPendingJoin(name: string, reason?: string): boolean {
    const folded = foldTargetFor(this.network.id, name);
    if (!this.pendingJoins.has(folded)) return false;
    this.cancelledJoins.set(folded, reason);
    return true;
  }

  /** A PART of ours for `name` is on the wire and unanswered. Until its echo
   *  the channel still delivers lines, which are no reason to reopen a buffer
   *  the user closed on the way out (wsHub's live filter). */
  isLeaving(name: string): boolean {
    return this.pendingParts.has(foldTargetFor(this.network.id, name));
  }

  /** The live ChannelState for `name`, resolved the same fold-aware way
   *  isChannelJoined resolves membership (#707). Callers that need the
   *  channel's CONTENTS (topic, members) rather than a yes/no must come
   *  through here rather than the idiomatic-looking
   *  `channels.get(name.toLowerCase())`, which has both of that probe's
   *  failure modes: it misses a fold-variant spelling of a channel we are in
   *  (`#foo{bar}` asked, joined as `#foo[bar]`), and it over-folds Unicode
   *  (`#Ärger` resolving to its distinct rfc1459 twin `#ärger`). Folding both
   *  sides is the comparison that's right everywhere, so this agrees with
   *  isChannelJoined by construction — same fold, same set — which a raw-probe
   *  fast path would silently break in exactly the over-folding case.
   *
   *  Deliberately a scan, not an index: it walks the JOINED channels (a
   *  handful) and backs one-shot lookups, not the per-buffer loops
   *  isChannelJoined's cached index exists for. */
  channelState(name: string): ChannelState | undefined {
    const folded = foldTargetFor(this.network.id, name);
    for (const ch of this.channels.values()) {
      if (foldTargetFor(this.network.id, ch.name) === folded) return ch;
    }
    return undefined;
  }

  // setChannel and deleteChannel exist so that we don't forget to null
  // joinedFoldedCache.
  private setChannel(key: string, ch: ChannelState): void {
    this.channels.set(key, ch);
    this.joinedFoldedCache = null;
  }

  private deleteChannel(key: string, partEcho = false): boolean {
    const folded = foldTargetFor(this.network.id, key);
    // The one place membership leaves the map, so the one place a part awaiting
    // its answer has been answered: the PART echo, a kick, a 442's eviction, the
    // engine's prune on re-attach. Unconditional — the mark must go even when
    // there was no entry to delete, or a PART for a channel we had already left
    // would leave one behind forever.
    const ownPart = this.pendingParts.delete(folded);
    // What the user sent that still waits for the channel would bounce now, so
    // it is taken back and said so (#1322; irssi purges a kicked channel's
    // queued lines the same way). Here, so that every way out is covered: a
    // kick, a 442's eviction, the re-attach prune of a channel lost while the
    // link was down, a PART someone else sent for us. ⚠ Not at the echo of a
    // PART of our own (`partEcho`: a kick that beats our PART to the server
    // is still a kick), nor with a JOIN of ours on its way: what was typed
    // before our PART went before it, and what waits behind it waits behind
    // that JOIN (`/cycle`, then a line; a rejoin right after a kick) and will
    // arrive.
    if (!(partEcho && ownPart) && !this.pendingJoins.has(folded)) {
      this.withdrawQueued('no longer in the channel', key);
    }
    // ⚠ Fold-aware, like isChannelJoined and channelState (#707). Every caller
    // hands this a raw `.toLowerCase()` of whatever the SERVER said, while the
    // map is keyed by the name we joined under — and those differ whenever an
    // ircd echoes a fold variant, `#foo{bar}` for a `#foo[bar]` we are in on an
    // rfc1459 network. An exact-key delete misses that entry, so membership
    // goes on claiming we are in a channel we have left for the life of the
    // connection: the next close sends a second PART, the server answers 442,
    // and that is #967 by another road. Exact hit first, so the ordinary case
    // stays one probe; the fallback scans the joined channels, a handful, for
    // the same reason channelState is deliberately a scan.
    let actual = key;
    if (!this.channels.has(key)) {
      for (const k of this.channels.keys()) {
        if (foldTargetFor(this.network.id, k) === folded) {
          actual = k;
          break;
        }
      }
    }
    const deleted = this.channels.delete(actual);
    if (deleted) {
      this.joinedFoldedCache = null;
      // Everyone we knew only from that room (#1246).
      this.sweepUserMetadata();
      // And a DM peer's account, where that room was our source (#646).
      this.syncAllPeerAccounts();
    }
    return deleted;
  }

  // The joined set belongs to one socket, so it dies with it (#908). Kept, a
  // channel whose rejoin the server refused — a 477 before services identify
  // us, a ban set while we were away — read as joined for the life of the
  // process: the snapshot said joined, nothing arrived, and a 477 for it was
  // taken for a speak rejection. Each one is announced parted so clients dim
  // it; a rejoin that lands lights it again through its echo.
  //
  // autojoin is deliberately untouched: a dropped socket is not the user
  // leaving, and that flag is what the reconnect's rejoin reads.
  private forgetJoinedChannels(): void {
    // A join key rides until its echo, and no echo comes for a JOIN sent on a
    // dead socket. Left behind, it would be taken by the next echo for that
    // name — a keyless /join on the new socket — and stored as the channel's
    // key. Cleared even with no channels joined: the join that never landed is
    // exactly the case with none.
    this.pendingJoinKeys.clear();
    this.pendingJoins.clear();
    this.pendingParts.clear();
    this.cancelledJoins.clear();
    if (this.channels.size === 0) return;
    const names = Array.from(this.channels.values(), (ch) => ch.name);
    this.channels.clear();
    this.joinedFoldedCache = null;
    for (const name of names) this.publish({ type: 'channel-parted', target: name });
    // Everyone we knew from those rooms left with them (#1246).
    this.markAllMetadataAbsent();
  }

  upsertChannel(name: string): ChannelState {
    const key = name.toLowerCase();
    let ch = this.channels.get(key);
    if (!ch) {
      ch = {
        name,
        topic: null,
        topicSetBy: null,
        topicSetAt: null,
        members: new Map(),
        modes: new Set(),
        modeParams: new Map(),
        metadata: {},
        createdAt: null,
      };
      this.setChannel(key, ch);
    }
    if (!ch.modes) ch.modes = new Set();
    return ch;
  }

  /** Mark a JOIN put on the wire, for every channel in a comma list.
   *
   *  A JOIN supersedes a PART still in flight for the same channel: rejoining is
   *  the whole point, and a stale part mark would have the next close send
   *  nothing and leave us in it.
   *
   *  ⚠ And superseding one is itself the reason to track this JOIN. While that
   *  PART is unanswered the map still says joined, so the membership test reads
   *  "already in it" and marks nothing — then the PART echo lands, membership
   *  goes false, and NOTHING says a JOIN is outstanding. A close in that gap
   *  sends no PART and the JOIN echo reopens the buffer it closed. A cycle has
   *  to be tracked even though we look like a member: we are about to stop
   *  being one, briefly.
   *
   *  ⚠ Only a channel whose outcome is UNKNOWN otherwise. A JOIN for one we are
   *  already in is answered by nothing — no echo, as ircManager.joinChannel says
   *  in the branch that sends it — so a mark would never be cleared, and after
   *  the user later parted, mayBeJoined would still say yes and the close would
   *  PART a channel we had left. That is #967 again, from the guard meant to
   *  prevent it. */
  private noteJoinSent(channelList: string): void {
    for (const one of channelList.split(',')) {
      if (!one) continue;
      const folded = foldTargetFor(this.network.id, one);
      const supersededPart = this.pendingParts.delete(folded);
      // Asking again takes back a close that cancelled the JOIN before this one.
      this.cancelledJoins.delete(folded);
      if (supersededPart || !this.isChannelJoined(one)) this.pendingJoins.add(folded);
    }
  }

  /** Mark a PART put on the wire, for every channel in a comma list. Leaving
   *  also ends any join we were still waiting on: a JOIN the server never
   *  answered leaves its mark behind (nothing else clears one), and the next
   *  close would read it as "maybe in there" and PART again. */
  private notePartSent(channelList: string): void {
    for (const one of channelList.split(',')) {
      if (!one) continue;
      const folded = foldTargetFor(this.network.id, one);
      this.pendingJoins.delete(folded);
      this.pendingParts.add(folded);
    }
  }

  /** The same marks for a JOIN or PART that reaches the socket as a raw line.
   *
   *  ⚠ `/quote PART #x` and `/raw JOIN #x` do not go through part() or join() —
   *  they are handed to raw() verbatim (wsHub's 'raw' verb) — so without this
   *  the marks are simply missing, and a close right after a raw PART sends the
   *  duplicate this all exists to stop. Read on the way out, like
   *  takeRawMonitor and noteOutgoingCommand beside it: raw() is the one path
   *  every slash command and member-menu action takes. */
  private noteRawMembership(line: string): void {
    // The verb, past an IRCv3 tag block or a `:prefix` the caller may have put
    // in front of it — a server strips both and acts on the verb all the same.
    const parsed = /^\s*(?:@\S+\s+)?(?::\S+\s+)?(JOIN|PART)\s+(\S+)/i.exec(line);
    if (!parsed) return;
    const targets = parsed[2];
    if (parsed[1].toUpperCase() === 'PART') return this.notePartSent(targets);
    // `JOIN 0` leaves every channel at once (RFC 2812 3.2.1) — it is a PART of
    // all of them, and it is what a bouncer client's `JOIN 0` relays to.
    if (targets === '0') {
      for (const ch of this.channels.values()) this.notePartSent(ch.name);
      // Including channels whose own JOIN is still in flight: those are not in
      // the map yet, so the loop above misses them, and the mark left behind
      // would have a close PART the very channel this command is abandoning.
      // Moved rather than dropped, so the answer still holds once their JOIN
      // echo lands and briefly makes them members.
      for (const folded of this.pendingJoins) this.pendingParts.add(folded);
      this.pendingJoins.clear();
      return;
    }
    this.noteJoinSent(targets);
  }

  /** Hold a join key until its echo (see pendingJoinKeys). */
  stashJoinKey(channel: string, key: string): void {
    this.pendingJoinKeys.set(channel.toLowerCase(), key);
  }

  /** Consume the stashed key for a landed (or forwarded-away) join. */
  takeStashedJoinKey(channel: string): string | undefined {
    const lower = channel.toLowerCase();
    const key = this.pendingJoinKeys.get(lower);
    this.pendingJoinKeys.delete(lower);
    return key;
  }

  publishChannelModes(ch: ChannelState): void {
    this.publish({
      type: 'channel-modes',
      target: ch.name,
      modes: [...ch.modes].join(''),
      modeParams: Object.fromEntries(ch.modeParams),
      createdAt: ch.createdAt,
    });
  }

  // The topic bar's state, without a history row: 332/331 and 333.
  private publishTopic(ch: ChannelState): void {
    this.publishEphemeral({
      type: 'channel-topic',
      target: ch.name,
      topic: ch.topic,
      setBy: ch.topicSetBy,
      setAt: ch.topicSetAt,
    });
  }

  /**
   * A channel's ban, exception, invite-exception or quiet list, fresh from the
   * server (see modeList.ts). Two asks for the same list while one is out share
   * it.
   */
  fetchModeList(channel: string, letter: string): Promise<ModeListResult> {
    // ⚠ Load-bearing, not tidiness: the router tracks `MODE <target> +b` only
    // for a channel target. Anything else goes out untracked, nothing ever
    // answers or aborts the collector, and the promise (and its map entry)
    // would never settle.
    if (!isChannelTarget(channel)) return Promise.resolve({ ok: false, error: 'not-a-channel' });
    if (!this.modeSpec().list.includes(letter)) {
      return Promise.resolve({ ok: false, error: 'not-a-list-mode' });
    }
    // Lists whose numerics the router doesn't know (InspIRCd's +g, +w, …) would
    // go out untracked and their replies would print as unasked.
    const numerics = listModeNumerics(letter);
    if (!numerics) return Promise.resolve({ ok: false, error: 'unsupported-list-mode' });
    if (this.state !== 'connected') return Promise.resolve({ ok: false, error: 'not-connected' });
    const name = this.channelState(channel)?.name ?? channel;
    const key = `${foldTargetFor(this.network.id, name)} ${letter}`;
    const inFlight = this.modeListFetches.get(key);
    if (inFlight) return inFlight;
    let resolve!: (result: ModeListResult) => void;
    const promise = new Promise<ModeListResult>((r) => (resolve = r));
    // In the map BEFORE the send: a query that can't go out is aborted
    // synchronously, and its settle must find (and remove) this entry.
    this.modeListFetches.set(key, promise);
    const collector = new ModeListCollector(numerics, (result) => {
      if (this.modeListFetches.get(key) === promise) this.modeListFetches.delete(key);
      resolve(result);
    });
    this.raw(`MODE ${name} +${letter}`, collector);
    return promise;
  }

  /** This network's channel-mode vocabulary, from its ISUPPORT (#727). */
  modeSpec(): ModeSpec {
    return parseModeSpec(this.client.network?.options);
  }

  // The spec as clients see it: null until the registration burst has ended.
  // Before then modeSpec() is the RFC defaults, or a half-read 005 (CHANMODES
  // seen, PREFIX not yet), and a client can't tell either from a network that
  // actually said so — /quiet would refuse on Libera for the first second.
  clientModeSpec(): ModeSpec | null {
    return this.isupportComplete ? this.modeSpec() : null;
  }

  // Tell clients when the spec changes: once when the registration burst ends,
  // then on any later 005. irc-framework fires 'server options' once per 005
  // line, so most calls change nothing.
  private publishModeSpecIfChanged(): void {
    const spec = this.clientModeSpec();
    if (!spec) return;
    const json = JSON.stringify(spec);
    if (json === this.publishedModeSpec) return;
    this.publishedModeSpec = json;
    this.publishEphemeral({ type: 'mode-spec', target: this.serverTarget(), modeSpec: spec });
  }

  // What clients may offer here, as they see it (#1101): adding a reaction,
  // taking one back, and replying with a tag. `canReact` keeps the meaning it
  // shipped with — both reaction directions — so a client that predates the
  // split never offers a take-back the network refuses; newer clients read
  // the three explicit answers. All false until the registration burst has
  // ended, for the same reason as clientModeSpec — the CLIENTTAGDENY that
  // could forbid them rides a 005 that follows the 001 which pushes the
  // connect snapshot.
  clientTagSupport(): {
    canReact: boolean;
    canAddReaction: boolean;
    canRemoveReaction: boolean;
    canReply: boolean;
    canRedact: boolean;
  } {
    const known = this.isupportComplete;
    const add = known && this.canSendReactions();
    const remove = add && this.supportsClientTag('draft/unreact');
    return {
      canReact: remove,
      canAddReaction: add,
      canRemoveReaction: remove,
      canReply: known && this.canSendReplies(),
      // Deleting a line (#1013): the network negotiated the cap. Whether a
      // given line may go is the network's answer, not ours (a FAIL).
      canRedact: known && this.supportsRedaction(),
    };
  }

  // Whether the network negotiated draft/message-redaction (#1013): it sends
  // us a REDACT when a line is deleted, and takes one from us.
  supportsRedaction(): boolean {
    return (this.client.network?.cap?.enabled || []).includes(REDACTION_CAP);
  }

  private publishReactSupportIfChanged(): void {
    if (!this.isupportComplete) return;
    const support = this.clientTagSupport();
    const json = JSON.stringify(support);
    if (json === this.publishedTagSupport) return;
    this.publishedTagSupport = json;
    this.publishEphemeral({ type: 'react-support', target: this.serverTarget(), ...support });
  }

  // List-type channel modes (CHANMODES group A) carry a mask param — bans,
  // ban/invite exceptions, and quiets on ircds that model them as a list — that
  // we don't surface in the status bar. We read the set from the server's
  // ISUPPORT CHANMODES so it's correct per-ircd, falling back to the RFC
  // defaults before 005 has been parsed (a server that legitimately declares
  // an empty group A keeps its empty set rather than the default).
  // This is the same categorisation weechat/irssi/gamja use. Parameter modes
  // like +k/+l are NOT list modes, so they still land in the (+...) display.
  // Member-prefix modes (o/v/h, plus q/a where an ircd uses them as prefixes)
  // are filtered earlier by prefixModes(), so they never reach this set.
  private listModes(): Set<string> {
    return new Set(this.modeSpec().list);
  }

  // Member-prefix (membership) modes, from the server's ISUPPORT PREFIX token —
  // the same 005 origin listModes() reads CHANMODES from, so the two agree
  // per-ircd. irc-framework parses `PREFIX=(ov)@+` into {symbol, mode} pairs
  // (registration.js), and leaves the RAW STRING in place when the token is
  // malformed — which parseModeSpec treats as absent (shared/channelModes.ts).
  //
  // This used to be a hardcoded q/a/o/h/v set, which disagreed with solanum:
  // there +q is a quiet LIST mode, not an owner prefix, so a live
  // `MODE #chan +q <mask>` was routed into the member-prefix branch and dropped
  // before listModes() was ever consulted — making listModes effectively dead
  // code for `q`. It only ever LOOKED right because quiet masks (!/@/*) never
  // match a member nick; a bare-nick quiet on a joined member would have minted
  // a phantom owner badge.
  //
  // A server that declares an empty PREFIX genuinely has no membership modes,
  // so an empty array is honoured rather than falling back (same intent as
  // listModes). The fallback covers pre-005 and malformed tokens only.
  private prefixModes(): Set<string> {
    return new Set(this.modeSpec().prefix.map((p) => p.mode));
  }

  publishLag(): void {
    this.publish({
      type: 'lag',
      target: this.serverTarget(),
      lagMs: this.lagMs,
    });
  }

  // How many lines wait in the outbound queue (#1149), as the status bar's
  // "N waiting". Published on change, coalesced per tick by the queue, which
  // reports empty only once it has stayed empty 2 s (EMPTY_HOLD_MS).
  publishSendQueue(waiting: number): void {
    this.sendQueueWaiting = waiting;
    this.publish({
      type: 'send-queue',
      target: this.serverTarget(),
      waiting,
    });
  }

  // The network row was edited while this connection lives (ircManager
  // .networkChanged). Most fields apply on the next connect, since they shape
  // the dial or the registration; flood protection (#1193) applies here and
  // now: the queue reads it per line, and a wait scheduled under the old rule
  // is reconsidered, so a backlog goes at once when protection is turned off.
  // The user's own line to NickServ carried a password (#1412): kept until the
  // network says whether it worked. `where` is the buffer they typed it in when
  // the client said, else the one their line went to.
  private noteLoginAttempt(login: ServicesLogin | null, where?: string): void {
    if (!login) return;
    this.loginAttempt = { ...login, where: where || this.serverTarget(), at: Date.now() };
  }

  // A NICK of the user's went out. One for the nick we already hold draws no
  // answer, and still says which nick they want: the fallback they have
  // decided to stay on. Any other waits for the network to grant it.
  private noteNickAsked(nick: string | null, typed: boolean): void {
    if (!nick) return;
    // Only typed here: an attached IRC client naming the nick it was just told
    // it has is not a choice.
    if (nick !== this.currentNick || !typed) {
      this.nickAsked.add(foldTargetFor(this.network.id, nick));
      return;
    }
    if (this.regainNick) {
      this.regainNick = null;
      this.pendingRegainSetup = false;
      this.syncMonitor();
    }
    this.saveNick(nick);
  }

  // The nick we now have is one the user asked for: keep it.
  private keepAskedNick(nick: string): void {
    if (this.nickAsked.delete(foldTargetFor(this.network.id, nick))) this.saveNick(nick);
  }

  // `nick` is the network's nick from here on, so the next connect asks for it
  // too (#1418). Judged against the row: `this.network` is the copy this
  // connection was built with, and the settings may have changed since.
  private saveNick(nick: string): void {
    const { id, user_id: userId } = this.network;
    try {
      const saved = getNetwork(id, userId);
      if (!saved || saved.nick === nick) return;
      const fields: { nick: string; sasl_account?: string } = { nick };
      // A login with no account of its own logs in as the nick. It was the old
      // nick's password, so name that account before the nick moves on.
      if (saved.sasl_password && !saved.sasl_account) fields.sasl_account = saved.nick;
      if (!updateNetwork(id, userId, fields)) return;
      Object.assign(this.network, fields);
    } catch (e) {
      console.warn(`[network ${id}] nick not saved:`, (e as Error)?.message || e);
      return;
    }
    this.onNetworkSaved();
  }

  // A login belongs to its socket: neither a password the network never
  // confirmed nor an offer outlives it.
  private forgetLogin(): void {
    this.nickAsked.clear();
    this.loginAttempt = null;
    this.loginOffer = null;
    this.loggedInOnSocket = false;
    // The next socket identifies for itself. Left set, a rejoin refused before
    // its login would be taken for durable, and not kept for a retry (#917).
    this.identifiedToServices = false;
    this.registeredByMode = false;
    this.joinsAwaitingLogin.clear();
    this.loginRejoined.clear();
  }

  // An autojoin channel refused while we wait to be identified: keep it for
  // the login (#917). Only a channel we are not in and are meant to be: a 477
  // also refuses a line to a channel we are in, and a /join typed by hand for
  // somewhere new is the user's to retry.
  //
  // Whether or not the network's settings say a login is coming: a password
  // sent as PASS, or typed to NickServ by hand, logs in as well, and a channel
  // kept for a login that never comes costs nothing.
  private noteJoinRefusedBeforeLogin(name: string): void {
    if (this.identifiedToServices || this.registeredByMode) return;
    if (!isChannelTarget(name) || this.isChannelJoined(name)) return;
    const folded = foldTargetFor(this.network.id, name);
    if (this.loginRejoined.has(folded)) return;
    try {
      if (!isBufferAutojoin(this.network.user_id, this.network.id, name)) return;
    } catch (_) {
      return;
    }
    this.joinsAwaitingLogin.set(folded, name);
  }

  // The network says we are logged in: join what it refused before that.
  private rejoinAfterLogin(): void {
    if (this.joinsAwaitingLogin.size === 0) return;
    let keys: Map<string, string | null>;
    try {
      keys = new Map(
        listAutojoinChannels(this.network.id).map((b) => [
          foldTargetFor(this.network.id, b.target),
          b.key,
        ]),
      );
    } catch (_) {
      // Kept for the next word that we are logged in.
      return;
    }
    const waiting = this.joinsAwaitingLogin;
    this.joinsAwaitingLogin = new Map();
    const rejoin: Array<{ name: string; key: string | null }> = [];
    for (const [folded, name] of waiting) {
      // Joined since, or being joined, by hand or by an invite; or no longer
      // wanted.
      if (this.mayBeJoined(name) || !keys.has(folded)) continue;
      this.loginRejoined.add(folded);
      rejoin.push({ name, key: keys.get(folded) ?? null });
    }
    if (rejoin.length === 0) return;
    // In as few lines as the reconnect's rejoin sends: one JOIN a channel
    // floods a network that counts lines.
    for (const op of planChannelRejoins(rejoin)) this.join(op.channels, op.keys, 'high');
    this.publish({
      type: 'notice',
      target: this.serverTarget(),
      nick: 'lurker',
      notable: false,
      text: `Logged in: joining ${rejoin.map((c) => c.name).join(', ')} again.`,
    });
  }

  // The network's word that we are logged in: a 900, or an ACCOUNT of our own.
  // A network may send both; the second finds no attempt left.
  private loginConfirmed(account: string): void {
    // The gate stopAutojoining waits on: account-based channel access
    // (+I/+e $a:) only starts matching once the server considers us
    // identified, so a join rejection before this point says nothing durable.
    this.identifiedToServices = true;
    // What +R/+M channels were waiting on (#283).
    this.unsendableTargets.clear();
    const already = this.loggedInOnSocket;
    this.loggedInOnSocket = true;
    this.rejoinAfterLogin();
    this.offerLoginSave(account, already);
  }

  // A login confirmed after a password given by hand: offer to keep it. Over a saved
  // one too when that one is stale: it differs, and it had not logged this
  // socket in (`already`), so this is not a second account's. Never on a
  // network that logs in by certificate, where a saved password would switch
  // the mechanism to PLAIN. Read from the row: `this.network` is the copy this
  // connection was built with, and the settings may have changed since.
  private offerLoginSave(account: string, already: boolean): void {
    const attempt = this.loginAttempt;
    this.loginAttempt = null;
    if (!attempt) return;
    // An IDENTIFY is answered at once. One this old was refused, and the login
    // came some other way: not with its password. A REGISTER may wait on an
    // email.
    if (!attempt.registering && Date.now() - attempt.at > LOGIN_ANSWER_MS) return;
    // The saved login is SASL's. On a network without it the password would
    // be saved and never used.
    if (!this.client.network.cap.available?.has('sasl')) return;
    const saved = getNetwork(this.network.id, this.network.user_id);
    if (!saved || saved.client_cert) return;
    const as = account || attempt.account || this.currentNick;
    if (!as) return;
    const replaces = !!saved.sasl_password;
    if (replaces) {
      const savedAs = saved.sasl_account || saved.nick;
      const fold = (name: string) => foldTargetFor(this.network.id, name);
      const same = saved.sasl_password === attempt.password && fold(savedAs) === fold(as);
      if (already || same) return;
    }
    this.loginOffer = { account: as, password: attempt.password };
    this.sayAboutLogin(
      attempt.where,
      replaces
        ? `Logged in as ${as}. Type /save to replace the password saved for this network.`
        : `Logged in as ${as}. Type /save to log in automatically from now on.`,
    );
  }

  // A line of Lurker's about the login, in `where` if that buffer is there and
  // open (a notice does not reopen a closed one), else in the server buffer.
  private sayAboutLogin(where: string | undefined, text: string): void {
    const { id, user_id: userId } = this.network;
    const open = !!where && getBufferState(userId, id, where) === 'open';
    this.publish({
      type: 'notice',
      target: open ? where : this.serverTarget(),
      nick: 'lurker',
      notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
      text,
    });
  }

  // `/save`, typed in `where`: write the offered login to the network. On this
  // connection's copy too, which is the one its own reconnects read. False
  // when nothing was on offer, said in passing and not kept.
  saveLoginOffer(where?: string): boolean {
    const offer = this.loginOffer;
    const fields = offer && { sasl_account: offer.account, sasl_password: offer.password };
    if (!fields || !updateNetwork(this.network.id, this.network.user_id, fields)) {
      const { id, user_id: userId } = this.network;
      // Only into a buffer that is there and open: the client makes a buffer
      // for any target it is sent a line for.
      const open = !!where && getBufferState(userId, id, where) === 'open';
      this.publishEphemeral({
        type: 'error',
        target: open ? where : this.serverTarget(),
        text: 'Nothing to save. /save follows a login to NickServ.',
      });
      return false;
    }
    this.loginOffer = null;
    Object.assign(this.network, fields);
    this.sayAboutLogin(where, `Saved. Lurker will log in as ${fields.sasl_account} on connect.`);
    return true;
  }

  networkEdited(network: Network): void {
    if (network.flood_protection === this.network.flood_protection) return;
    this.network.flood_protection = network.flood_protection;
    this.sendPacer.redrain();
  }

  // Periodic PING with a `lurker-lag-<sent>` token. PONG echoes the token back
  // so the matching pong handler can compute roundtrip even when the server
  // is also ponging unrelated PINGs we didn't send. Cleared on disconnect.
  startLagPinger(): void {
    this.stopLagPinger();
    const sendOne = () => {
      if (this.disposed || this.state !== 'connected') return;
      // If a previous ping hasn't been answered after 30s, declare lag stale
      // so the client stops showing an old number.
      if (this.lagPendingToken && Date.now() - this.lagPendingSentAt > 30_000) {
        this.lagMs = null;
        this.publishLag();
        this.lagPendingToken = null;
      }
      const token = `lurker-lag-${Date.now()}`;
      this.lagPendingToken = token;
      this.lagPendingSentAt = Date.now();
      try {
        this.client.ping(token);
      } catch (_) {
        /* ignore */
      }
    };
    sendOne();
    this.lagPingTimer = setInterval(sendOne, 30_000);
  }

  stopLagPinger(): void {
    if (this.lagPingTimer) {
      clearInterval(this.lagPingTimer);
      this.lagPingTimer = null;
    }
    this.lagPendingToken = null;
    this.lagPendingSentAt = 0;
  }

  connect(): void {
    // A deliberate (re)connect: cancel any pending backoff and clear the flags
    // that would suppress a future auto-reconnect. This runs for both the initial
    // connect and each backoff-driven retry, so a socket that opens starts from a
    // clean slate; the attempt counter is NOT reset here (only a successful
    // 'registered' resets it) so backoff keeps growing across failed retries.
    this.clearReconnectTimer();
    this.intentionalDisconnect = false;
    this.terminalDisconnect = null;
    this.pendingSaslFailure = null;
    this.pendingServerBan = null;
    const { sasl_password, sasl_account, nick } = this.network;
    const account = sasl_password
      ? { account: sasl_account || nick, password: sasl_password }
      : undefined;
    // CertFP (#459). The certificate is presented whenever one is attached: a
    // network may recognise it passively (NickServ identifies you on the spot),
    // which works alongside a SASL password rather than instead of it. The
    // MECHANISM is what the password decides — PLAIN when there is one,
    // EXTERNAL when the certificate is the only credential there is. EXTERNAL
    // carries no account name: the fingerprint is the identity, and the network
    // maps it to whichever account it was registered on.
    // ⚠ Checked BEFORE the certificate one only because the order has to be
    // stable; both refuse the same way. A proxy that cannot be used stops the
    // dial — see proxyBlockedReason.
    const blocked = this.proxyBlockedReason() ?? this.clientCertBlockedReason();
    if (blocked) {
      // Never dial past this. Connecting without the certificate is not a
      // degraded version of what the user asked for, it is a different
      // identity: they arrive as an unrecognised stranger, +R channels refuse
      // them, and under EXTERNAL the registration fails with a SASL error that
      // points at the wrong thing entirely.
      const text = `Not connecting: ${blocked}.`;
      this.publish({ type: 'error', target: this.serverTarget(), text });
      // 'error': nothing retries, so it marks the system buffer unread (#1036).
      this.logNet(`Connect blocked: ${blocked}`, 'error');
      this.setState('disconnected', { error: text });
      // Nothing here will retry — no socket opened, so no 'close' to schedule
      // one from — and every one of these reasons is fixed by editing the
      // network. Ask to be dropped, or the manager's map keeps a connection
      // that no longer matches the row: startNetwork is a documented no-op when
      // one already exists, so /connect would answer ok having done nothing,
      // forever, even after the certificate is removed. Same reasoning as
      // gateReconnect's delete (#616).
      this.onNeedsRebuild?.();
      return;
    }
    const clientCert = this.clientCertificate();
    const saslMechanism = clientCert && !sasl_password ? ('EXTERNAL' as const) : undefined;
    // In engine mode the notice waits for the engine to say it is dialing — a
    // CONNECT it answers with ATTACH connects nothing (see onEnginePhase).
    if (!engineConfigured()) this.announceConnecting();
    this.wantChannelRenameCap();
    this.resetRestoreState();
    this.identSent = this.network.username || nick;
    this.client.connect({
      host: this.network.host,
      port: this.network.port,
      tls: !!this.network.tls,
      rejectUnauthorized: this.network.trusted_certificates !== 0,
      nick,
      username: this.network.username || nick,
      gecos: this.network.realname || nick,
      password: this.network.server_password || undefined,
      account,
      client_certificate: clientCert,
      sasl_mechanism: saslMechanism,
      // Lurker owns the reconnect policy (scheduleReconnectIfWarranted), so
      // irc-framework's built-in is disabled outright. Its heuristic only retries
      // a connection that was healthy for >5s and died cleanly, ~3 times — which
      // never retries an initial-connect failure or a registration timeout and
      // gives up on a sustained outage. (Note its default is auto_reconnect:true /
      // max_retries:3; passing 0 for max_retries is a no-op — `options.x || 3`
      // coerces 0 back to 3 — which is the bug this replaces.) With this off,
      // every socket death funnels to our 'close' handler, which decides.
      auto_reconnect: false,
      // Give up on a silent server after 5 minutes, as irssi (lag.c) and WeeChat
      // (lag_reconnect) do, not irc-framework's 2 (#1146). It counts from the
      // last line read, starting once the socket connects, so it also bounds a
      // server that never finishes registering: 5 minutes, as irssi's
      // server_connect_timeout. The lag pinger's PONGs keep it fresh
      // (startLagPinger). The dial and TLS handshake are bounded by the socket's
      // idle timeout, ping_interval + ping_timeout, 5.5 minutes, which comes off
      // once the socket is up ('socket connected' above). The socket has no TCP
      // keepalive, so this is also what notices a link that died without a
      // word. At the timeout it PINGs and waits 30 s more before it gives up,
      // so an event-loop stall can't close a healthy link (#1074,
      // stallAwarePingTimeout.ts). Same connect()-dict rule as enable_chghost
      // below.
      ping_timeout: ircPingTiming.timeoutS,
      ping_interval: ircPingTiming.intervalS,
      // Disable irc-framework's built-in CTCP VERSION auto-reply so our own
      // handler owns VERSION (#263). Like enable_chghost below, this MUST ride
      // the connect() dict — connect() overwrites client.options, so a
      // constructor value is lost and `version` falls back to the truthy default
      // 'node.js irc-framework'. See client.js:202 + _applyDefaultOptions.
      version: false,
      // Request the `chghost` cap so SASL-cloaked vhost changes (Libera et al.)
      // arrive as CHGHOST events instead of silently. Must go through connect()
      // — irc-framework overwrites client.options with this dict, so passing
      // it to the constructor doesn't survive. See client.js:202.
      enable_chghost: true,
      // Request echo-message (#450): the server reflects our own sends back
      // with their msgid + @time, and the message handler adopts that echo as
      // the persisted self row (see echoActive). Same connect()-dict rule as
      // enable_chghost. Harmless where unsupported — irc-framework only CAP
      // REQs caps the server advertises, and the send path keeps the
      // optimistic publish until the cap is actually ACKed.
      enable_echomessage: true,
      // Source-bind outbound IRC when LURKER_OUTGOING_ADDR is set, so the
      // network's RFC 1413 callback lands on the built-in identd rather than the
      // host's (outgoingAddr → irc-framework outgoing_addr → socket localAddress).
      outgoing_addr: outgoingAddr(),
      // Route this network's socket through its proxy (#303). Spread BEFORE
      // engineConnectOptions on purpose: in engine mode the dial happens in
      // another process, so the engine's transport must win — it carries the
      // proxy in its CONNECT frame instead (see engineConnectOptions).
      ...this.proxyConnectOptions(),
      ...this.engineConnectOptions(),
    });
  }

  /** Why this network's proxy cannot be used, or null when there isn't one and
   *  nothing is wrong.
   *
   *  ⚠⚠ EVERY answer here is a refusal to dial, never a fallback to a direct
   *  connection. A proxy is not a preference that degrades gracefully: dialling
   *  direct hands the ircd — and everyone running /whois on it — the address
   *  the user was specifically trying not to expose, with no signal that
   *  anything went wrong, and the connection WORKS, which is the worst possible
   *  outcome. Same shape as clientCertBlockedReason, and for a stronger reason.
   *
   *  Re-validated on every connect rather than trusted from the write path,
   *  because the routes are not the only writer: archive import inserts the
   *  proxy columns verbatim (exportSchema drives its column list), so a
   *  hand-edited archive can plant an unusable proxy that never passed a
   *  route. */
  private proxyBlockedReason(): string | null {
    const proxy = networkProxy(this.network);
    if (!proxy) return null;
    if (isProxyProblem(proxy)) {
      return `this network's proxy is unusable (${proxy.error})`;
    }
    // The instance lockdown applies on the connect path too, not only on write
    // — an admin who closes the instance must close the connections it already
    // has, the same way isNetworkHostAllowed is re-checked here. Judged for
    // this network's owner: an account held to a host list is locked down too.
    if (!mayUseProxy(this.network.user_id)) {
      return 'this server does not allow connecting through a proxy of your own';
    }
    // ⚠⚠ Engine mode dials in ANOTHER process. An engine below protocol minor 5
    // has no field to carry the proxy in and would ignore it silently — so the
    // app would report a proxied network while the engine opened a direct
    // socket carrying the user's real address. Worse than the certificate case
    // at minor 2, which at least fails visibly. Only refuse once the engine has
    // actually said hello; before that its minor is unknown, and the transport
    // makes the same check again at frame-build time.
    const link = EngineLink.shared();
    if (engineConfigured() && link.engineMinor !== null && !link.supportsProxy()) {
      return 'the IRC engine this deployment connects through cannot route a connection via a proxy — update the engine, or remove the proxy';
    }
    return null;
  }

  /** This network's usable proxy, or undefined. Only ever reached once
   *  proxyBlockedReason() has passed, so anything here is valid and allowed. */
  private proxyConfig(): ProxyConfig | undefined {
    const proxy = networkProxy(this.network);
    return proxy && !isProxyProblem(proxy) ? proxy : undefined;
  }

  /** DCC cannot be used on a proxied network (#303).
   *
   *  ⚠⚠ DCC bypasses the tunnel completely and in both directions: a receive
   *  dials the peer straight out (`dccReceiver.ts` is a bare `net.connect`),
   *  and an offer advertises an address the peer must be able to reach. So on a
   *  proxied network the first file transfer is the user's real address, out,
   *  with no warning — while every IRC line they send is still going through
   *  the proxy.
   *
   *  Refusing is the honest v1. Routing DCC properly needs passive DCC and
   *  belongs to the DCC milestone, not here. Cheap today: DCC is off by default
   *  and needs both a cell-wide switch and a per-user capability, so the
   *  intersection is small — which is exactly why to close it before someone
   *  ships an fserve on top of it. */
  private dccBlockedByProxy(): boolean {
    return !!this.proxyConfig();
  }

  /** Why an attached CertFP pair cannot be presented on this connect, or null
   *  when there is nothing attached or nothing wrong. Checked before dialing:
   *  every case here would otherwise become a connection that looks fine and
   *  authenticates as nobody.
   *
   *  The PEMs are re-validated on each connect rather than trusted from the
   *  write path, because the routes are not the only writer — archive import
   *  inserts both columns verbatim (exportSchema drives its column list), so a
   *  hand-edited or truncated archive can plant half a pair or an unparseable
   *  key. An unparseable key reaching tls.connect throws SYNCHRONOUSLY out of
   *  client.connect(), and on a backoff retry that is an uncaught exception in
   *  a shared process. */
  private clientCertBlockedReason(): string | null {
    const { client_cert, client_key } = this.network;
    if (!client_cert && !client_key) return null;
    if (!client_cert || !client_key) {
      return 'this network has half a client certificate — a certificate and its key are only usable together';
    }
    const pair = validateClientCertPair(client_cert, client_key);
    if (isClientCertProblem(pair)) {
      return `this network's client certificate is unusable (${pair.error})`;
    }
    if (!this.network.tls) {
      return 'a client certificate can only be presented over TLS — enable TLS for this network, or remove the certificate';
    }
    const link = EngineLink.shared();
    if (engineConfigured() && link.engineMinor !== null && !link.supportsClientCert()) {
      // Engine mode dials in ANOTHER process. An engine below protocol minor 2
      // has no field to carry the certificate in and would ignore it silently,
      // so the app would ask for SASL EXTERNAL over a socket that presented
      // nothing. Only refuse once the engine has actually said hello — before
      // that its minor is unknown, and the transport makes the same check again
      // at frame-build time, where readiness is guaranteed.
      return 'the IRC engine this deployment connects through cannot present a client certificate — update the engine, or remove the certificate';
    }
    return null;
  }

  /** The attached CertFP pair in irc-framework's shape, or undefined. Only ever
   *  reached once clientCertBlockedReason() has passed, so both halves are
   *  present and parse. */
  private clientCertificate(): { certificate: string; private_key: string } | undefined {
    const { client_cert, client_key } = this.network;
    if (!client_cert || !client_key) return undefined;
    return { certificate: client_cert, private_key: client_key };
  }

  private announceConnecting(): void {
    this.ownQuitAnnounced = false;
    const proto = this.network.tls ? ' (TLS)' : '';
    const connectingNotice: IrcEvent = {
      type: 'notice',
      target: this.serverTarget(),
      nick: 'lurker',
      notable: false, // #470: status line — not counted as unread (see MessageInput.notable)
      text: `Connecting to ${this.network.host}:${this.network.port}${proto}…`,
    };
    // On an auto-reconnect attempt (reconnectAttempt has advanced past 0), don't
    // persist this per-attempt status line — a long outage would otherwise write
    // one row per retry forever (see scheduleReconnectIfWarranted). The initial
    // and manual connects (attempt 0) still persist their one "Connecting…" line.
    if (this.reconnectAttempt > 0) this.publishEphemeral(connectingNotice);
    else this.publish(connectingNotice);
  }

  /** Route this network through its proxy (#303).
   *
   *  `proxy` goes out in BOTH modes — in engine mode the transport puts it on
   *  the CONNECT frame and the engine dials through it. Only the transport
   *  override is direct-mode-only: in engine mode this process opens no socket
   *  at all, and engineConnectOptions (spread after this one) sets its own. */
  private proxyConnectOptions(): Partial<ConnectOptions> {
    const proxy = this.proxyConfig();
    if (!proxy) return {};
    if (engineConfigured()) return { proxy };
    return { transport: ProxyTransport as unknown as ConnectOptions['transport'], proxy };
  }

  // Engine mode: route this Client through the engine-backed transport. The id
  // is what the engine knows the socket by across app restarts; the ident rides
  // along because identd is answered where the socket is, and the ident comes
  // from the account (#643), which the engine never sees.
  private engineConnectOptions(): Partial<ConnectOptions> {
    if (!engineConfigured()) return {};
    const account = findUserById(this.network.user_id);
    return {
      transport: EngineTransport,
      engineConnId: engineConnectionId(this.network.user_id, this.network.id),
      // Kept for the line budget too, as the direct socket's identd answer is:
      // the network shows it in place of `~username` (#1043).
      engineIdent: (this.identdIdent = deriveIdent({
        nodeMode: isNodeMode(),
        accountUsername: account?.username || '',
        accountIdent: account?.ident || null,
      })),
      engineHooks: {
        onTransport: (t) => {
          this.engineTransport = t as EngineTransport;
        },
        onPhase: (phase, info) => this.onEnginePhase(phase as EnginePhase, info as EnginePhaseInfo),
      },
    };
  }

  private onEnginePhase(phase: EnginePhase, info: EnginePhaseInfo): void {
    switch (phase) {
      case 'dialing':
        // The engine is opening a socket, so it has said hello and its minor
        // is known, which connect() could not count on. Still ahead of the
        // server's CAP LS, which is when irc-framework reads the list, so the
        // cap is asked for in the registration burst and is in every replay
        // of it. Asked for after registration instead, it would come back
        // only behind the replayed 001 on each re-attach, and an attached IRC
        // client would be told the network lost it and found it again.
        this.wantChannelRenameCap();
        this.resetRestoreState();
        this.forgetLogin();
        // A fresh socket: no stored seq is about it.
        this.pruneCatchUpMarks(null);
        this.storedUnderSeq = null;
        this.chathistory.reset();
        // A new socket's accept list starts empty, and 'socket close' never
        // saw the old one go.
        this.resetAcceptState();
        // A new socket: what waited was meant for the one that died.
        this.sendPacer.drop();
        this.clearTyping();
        // A new socket. Anything we still think we are in belonged to one that
        // died while our link to the engine was down, so 'socket close' never
        // saw it go.
        this.forgetJoinedChannels();
        this.forgetPeerAccounts();
        this.announceConnecting();
        break;
      case 'attached': {
        this.resetRestoreState();
        this.restoring = true;
        this.catchingUp = true;
        this.catchUpMaxId = maxMessageId();
        this.pruneCatchUpMarks(info.socket ?? null);
        this.storedUnderSeq = null;
        this.restoreUnattended = !!info.unattended;
        // The engine's channel set is the truth about the socket. Anything we
        // still think we are in but the engine doesn't (kicked or parted while
        // this process was cut off) is gone — and must not get NAMES/TOPIC
        // requests whose replies would resurrect it.
        const live = new Set((info.channels ?? []).map((c) => c.toLowerCase()));
        for (const [key, ch] of this.channels) {
          if (live.has(key)) continue;
          this.deleteChannel(key);
          this.publish({ type: 'channel-parted', target: ch.name });
        }
        const away = info.detachedForMs
          ? ` (app was away ${Math.round(info.detachedForMs / 1000)}s)`
          : '';
        const how = info.unattended ? ' — it registered on its own while no app was attached' : '';
        this.logNet(
          `Re-attached to the engine-held connection as ${info.nick ?? '?'}${away}${how}`,
        );
        this.reattachLog = reattachStarted(
          this.network.id,
          info.detachedForMs ?? 0,
          info.replay ?? 0,
        );
        break;
      }
      case 'restored': {
        this.restoring = false;
        // Lines held across the link drop go now that the transport has
        // stopped swallowing registration commands.
        this.sendPacer.resume();
        // A synthesised JOIN gets none of what a real one is volunteered — no
        // 353/366, no 332, and the join handler's MODE is skipped on a restore —
        // so ask, one channel at a time, each waiting for the last one's
        // replies (drainRestoreQueue), keeping each channel's replies out of
        // the server buffer until they arrive. Across connections each step
        // also takes a turn at the process-wide cap (see drainRestoreQueue).
        // Our umodes were set after the burst ended (the post-MOTD `MODE nick
        // +i`), so they are not in the replay either; one line, asked at once
        // — it is the per-channel replies the cap bounds, not this.
        this.restoreQuiet.set('*', {
          until: Date.now() + reconnectEnvInt('LURKER_RESTORE_QUIET_MS', RESTORE_QUIET_MS),
          mode: true,
          topic: false,
        });
        this.requestOwnModes(() => this.refreshRestoreQuiet('*', false));
        // The network's away state, sent again. This socket missed any change
        // made while the link was down, or while no process was attached, and
        // nothing here knows what it was last told. The 305/306 is Lurker's.
        this.sendAwayState();
        this.wantChannelRenameCap();
        this.requestUnnegotiatedCaps();
        // The held socket kept its metadata subscriptions, so the SUB the
        // replayed 001 drew adds nothing and ergo answers it with no 774
        // (only NEW keys are synced). Ask for everything outright (#607).
        this.syncMetadataAfterRestore();
        this.restoreQueue = [...this.channels.values()].map((ch) => ch.name);
        // Every queued channel is marked quiet now: the LAST process may have
        // let go with a step in flight, and that step's replies sit in the
        // engine backlog, delivered right after this phase — the size gate on
        // the WHO and the server-buffer filter must read them as the restore's.
        // Nothing in this process asked for them, so the reply router can't
        // tell. The replies to this process's own steps are Lurker's, which
        // both read without a mark (replyRouter.ts).
        for (const name of this.restoreQueue) {
          this.restoreQuiet.set(name.toLowerCase(), {
            until: Date.now() + reconnectEnvInt('LURKER_RESTORE_QUIET_MS', RESTORE_QUIET_MS),
            mode: true,
            topic: true,
          });
        }
        this.drainRestoreQueue();
        // A socket the engine registered on its own never had its
        // post-registration steps: the connect commands run now, and the
        // manager's rejoin (onceRestored, at `live`) covers the autojoin list.
        if (this.restoreUnattended) {
          this.replayUserModes();
          this.runConnectCommands();
        }
        break;
      }
      case 'gap': {
        const g = info.gap;
        if (!g) break;
        this.backlogGap = { at: g.at, maxId: this.catchUpMaxId ?? 0, firstKeptAt: null };
        const dropped = g.lastDroppedSeq - g.firstDroppedSeq + 1;
        if (this.reattachLog) reattachGap(this.reattachLog, dropped);
        this.publish({
          type: 'notice',
          target: this.serverTarget(),
          nick: 'lurker',
          notable: false, // status line, like the reconnect notices
          text: `Lurker was away longer than the engine's buffer covers — ${dropped} line${dropped === 1 ? '' : 's'} received before ${new Date(g.at).toISOString()} could not be kept.`,
        });
        break;
      }
      case 'live':
        this.catchingUp = false;
        this.catchUpMaxId = null;
        if (this.reattachLog) reattachLive(this.reattachLog, info.backlog ?? 0);
        this.reattachLog = null;
        // Only now is the picture complete: the replay said which channels the
        // socket is in, and the backlog said why (a KICK from one of them is a
        // backlog line, and it is what lowers that channel's autojoin).
        for (const cb of this.restoredCallbacks.splice(0)) {
          try {
            cb();
          } catch (e) {
            console.warn('[engine] restored callback failed:', (e as Error)?.message || e);
          }
        }
        this.storeSentRows();
        // The one hole the engine's buffer leaves (#1283): the lines it
        // dropped are what the network's history has. Every channel we are
        // in may have a gap ending now; the backfill asks for each.
        this.fillBacklogGap();
        // A walk the link drop interrupted goes on.
        this.chathistory.resume();
        break;
    }
  }

  // Run once the current restore has finished — replay AND backlog — or at
  // once if none is in progress. The manager's rejoin pass hangs off this.
  onceRestored(cb: () => void): void {
    if (this.restoring || this.catchingUp) this.restoredCallbacks.push(cb);
    else cb();
  }

  private resetRestoreState(): void {
    this.restoring = false;
    this.catchingUp = false;
    this.catchUpMaxId = null;
    if (this.reattachLog) reattachAbandoned(this.reattachLog);
    this.reattachLog = null;
    this.backlogGap = null;
    this.restoreUnattended = false;
    this.restoredCallbacks = [];
    this.restoreQueue = [];
    this.endRestoreStep();
    this.restoreQuiet.clear();
    this.namesHeard.clear();
    this.storeSentRows();
  }

  // The step is over — answered, timed out, or abandoned (resetRestoreState
  // on close / connect / dial / attach). Its turn at the cap goes back with
  // it, whether it was held or still queued.
  private endRestoreStep(): void {
    if (this.restoreTimer) {
      clearTimeout(this.restoreTimer);
      this.restoreTimer = null;
    }
    this.restoreStep = null;
    const slot = this.restoreSlot;
    this.restoreSlot = null;
    slot?.release();
  }

  // True while this connection has not heard NAMES for the channel since it
  // last connected or attached (#863). After an engine re-attach every channel
  // starts that way: the replay's JOINs rebuild it with ourselves and whatever
  // has landed since, and the members arrive with the restore's own NAMES, one
  // channel at a time — or with a real 353/366 replayed from the engine's
  // backlog, which counts the moment it lands. Read from that one fact rather
  // than from the restore queue's position: a channel waiting its turn at the
  // restoreGate cap is in neither the queue nor the in-flight step, and a
  // step the deadline ended without a reply has still not heard anything. The
  // bouncer's attach burst holds such a channel's NAMES back until it has.
  membersPending(name: string): boolean {
    return !this.namesHeard.has(foldTargetFor(this.network.id, name));
  }

  // The one `names` publish — a full nicklist replace — flagged while the
  // channel's NAMES is still unheard: a mode on ourselves, our own away flip
  // or a WHO backfill can republish the incomplete list in that window, and a
  // client keeping the real list must not take it for the truth. The userlist
  // handler records the NAMES before it publishes, so that one is never
  // flagged.
  private publishNames(ch: ChannelState): void {
    this.publish(this.namesEvent(ch));
  }

  private namesEvent(ch: ChannelState): IrcEvent {
    return {
      type: 'names',
      target: ch.name,
      members: Array.from(ch.members.values()).map(memberSnapshot),
      ...(this.membersPending(ch.name) ? { membersPending: true } : {}),
    };
  }

  // The `names` event for one channel, for the hub to hand a single socket when
  // it first hydrates that buffer (lurker#1292): the connect snapshot no longer
  // carries any channel's members. Undefined for a channel we are not in — a
  // parted or unknown target has no list, and the client keeps whatever it
  // holds. Same shape and the same real `membersPending` as the fan-out.
  namesEventFor(target: string): IrcEvent | undefined {
    const ch = this.channelState(target);
    return ch ? this.namesEvent(ch) : undefined;
  }

  // One channel in flight. The next channel's three requests go out when this
  // one's replies are all in — NAMES → 366, TOPIC → 331/332, MODE → 324 — or
  // when the step deadline passes. Closed-loop rather than a fixed interval
  // because the interval was a guess at one ircd's flood budget, and wrong:
  // solanum (Libera) lets a registered client past its grace period send 5
  // lines and then 2 per second, and kills at 20 unprocessed — so 4 lines per
  // channel every 400 ms was "Excess Flood" by the seventh channel on every
  // restart. Gated on replies, the server's queue never holds more than four
  // lines of ours on any ircd — these three plus the WHO the NAMES reply
  // triggers ('userlist'), which waits behind any WHO already on the wire
  // (replyRouter.ts) — and a server that throttles simply sets the pace. The
  // WHO is deliberately NOT part of the gate: a 315 that does not come holds
  // the WHO queue for the router's whole timeout, and a step waiting on it
  // would turn that one lost reply into a wait for every channel after it.
  //
  // Across connections each step is also a turn at the process-wide cap
  // (restoreGate, #842). A re-attach brings every held connection back in the
  // same tick — on purpose, the attach registers nothing on the ircd — and
  // with nothing spreading the refreshes out, N first replies (member rebuild
  // + WS fan-out, all synchronous) land together: the [event-loop] stall a
  // busy instance sees after a restart. Each step is its own reservation at
  // the back of the gate's FIFO, so a connection with more channels than there
  // are free slots queues its next step behind everyone already waiting —
  // round-robin, every session's first member list early, rather than one
  // connection's whole walk at a time. Under the cap the step goes out
  // synchronously, so a small instance sees no change. The turn ends with the
  // step's replies, so the WHO those trigger is outside the cap too — one in
  // flight per connection (the router's WHO queue), size-gated, but across
  // connections as parallel as before.
  private drainRestoreQueue(): void {
    this.endRestoreStep();
    // Skip what we are no longer in (a backlog KICK may have arrived in
    // between). isChannelJoined, not a raw toLowerCase probe — membership folds
    // through the network's CASEMAPPING (this file's #707 rule).
    let name = this.restoreQueue.shift();
    while (name !== undefined && !this.isChannelJoined(name)) {
      name = this.restoreQueue.shift();
    }
    if (name === undefined) return;
    const channel = name;
    const slot = restoreGate.reserve(() => `net ${this.network.id} ${channel}`);
    this.restoreSlot = slot;
    slot.start(() => this.sendRestoreStep(channel));
  }

  // The step itself, once it has its turn. Membership is checked again here:
  // a backlog KICK may have landed while the turn was queued, and a request
  // for a channel we are no longer in would resurrect it with the replies.
  // A throw anywhere in here moves on to the next channel rather than ending
  // the walk: the gate would drop the slot and log, but nothing else would
  // ever call back for this connection — no reply can retire a step that was
  // never set, and no deadline was armed.
  private sendRestoreStep(name: string): void {
    if (!this.isChannelJoined(name)) {
      this.drainRestoreQueue();
      return;
    }
    try {
      // Keyed by the network's own fold: the replies echo the channel as the
      // server spells it, which on an rfc1459 network is not a toLowerCase
      // away.
      const step = {
        key: foldTargetFor(this.network.id, name),
        owed: new Set<RestoreReply>(['names', 'topic', 'mode']),
      };
      this.restoreStep = step;
      // The step's clock starts when its last request has gone (#1149): behind
      // a backlog that is later than now, and a deadline counted from here
      // would move the walk on with nothing asked. The quiet window moves with
      // it, so the replies still print as the restore's and not as history.
      // Until then the step holds its slot for at most RESTORE_STEP_SLOT_CAP_MS;
      // past that the shared slot goes back and the step stays, waiting for
      // its own requests to go before the walk asks the next channel. Nothing
      // to give back once they have gone: the deadline timer has the step then.
      const moveOn = () => {
        this.restoreTimer = null;
        if (!this.disposed && this.state === 'connected') this.drainRestoreQueue();
      };
      this.restoreTimer = setTimeout(
        () => {
          this.restoreTimer = null;
          if (this.restoreStep !== step) return;
          const slot = this.restoreSlot;
          this.restoreSlot = null;
          slot?.release();
        },
        Math.max(1, reconnectEnvInt('LURKER_RESTORE_STEP_SLOT_CAP_MS', RESTORE_STEP_SLOT_CAP_MS)),
      );
      let owed = 3;
      const sent = () => {
        if (--owed > 0) return;
        this.refreshRestoreQuiet(name.toLowerCase(), true);
        if (this.restoreStep !== step) return;
        if (this.restoreTimer) clearTimeout(this.restoreTimer);
        this.restoreTimer = setTimeout(
          moveOn,
          Math.max(1, reconnectEnvInt('LURKER_RESTORE_STEP_DEADLINE_MS', RESTORE_STEP_DEADLINE_MS)),
        );
      };
      this.rawQuiet('NAMES', name, sent);
      this.rawQuiet('TOPIC', name, sent);
      this.rawQuiet('MODE', name, sent);
    } catch (err) {
      console.warn(
        `[irc] restore: step for ${name} on network ${this.network.id} threw; skipping it:`,
        (err as Error)?.message || err,
      );
      this.drainRestoreQueue();
    }
  }

  // A restore request has just gone out: its replies are quiet for the window
  // from now, not from when the restore began.
  private refreshRestoreQuiet(key: string, topic: boolean): void {
    if (!this.restoreQuiet.has(key)) return;
    this.restoreQuiet.set(key, {
      until: Date.now() + reconnectEnvInt('LURKER_RESTORE_QUIET_MS', RESTORE_QUIET_MS),
      mode: true,
      topic,
    });
  }

  // A line of a profile's WHOIS that irc-framework has no field for, as its
  // text without the two nicks it opens with. Bounded: a WHOIS that never ends
  // leaves its lines here until the socket closes.
  private noteWhoisOther(params: string[]): void {
    const nick = params[1];
    const text = params.slice(2).join(' ').trim();
    if (!nick || !text) return;
    if (this.whoisOther.size >= 50) this.whoisOther.clear();
    const key = foldTargetFor(this.network.id, nick);
    const lines = this.whoisOther.get(key) ?? [];
    if (lines.length < 50) lines.push(text);
    this.whoisOther.set(key, lines);
  }

  // A server line naming the in-flight step's channel: retire the reply it is,
  // and when nothing is owed, move on. 403/442 mean the channel will answer
  // nothing at all.
  private noteRestoreReply(numeric: string, channel: unknown): void {
    const step = this.restoreStep;
    if (!step || typeof channel !== 'string') return;
    if (foldTargetFor(this.network.id, channel) !== step.key) return;
    if (numeric === '403' || numeric === '442') {
      step.owed.clear();
    } else {
      const reply = RESTORE_REPLY_OF[numeric];
      if (!reply) return;
      step.owed.delete(reply);
    }
    if (step.owed.size === 0 && !this.disposed && this.state === 'connected') {
      this.drainRestoreQueue();
    }
  }

  // Caps this app wants that the socket it just re-attached to never
  // negotiated. The engine holds sockets across deploys, so a cap added in a
  // release only reaches a held socket when the user next really reconnects —
  // weeks, on a connection whose whole point is that it doesn't drop. A CAP REQ
  // after registration is legal under CAP 302: the server answers ACK or NAK
  // and no CAP END is owed. The ACK arrives as an ordinary line, and the engine
  // records it so the NEXT re-attach replays it too (#888).
  //
  // Only the caps this app asked for through requestCap(): irc-framework's own
  // want list is internal to its CAP handler, and it cannot drift under a held
  // socket anyway — bumping irc-framework moves the engine image, and an engine
  // recreate is a fresh dial with a fresh negotiation.
  private requestUnnegotiatedCaps(): void {
    const cap = this.client.network?.cap;
    if (!cap) return;
    const enabled = new Set(cap.enabled || []);
    // Only what the server advertised and has not already refused. Both halves
    // matter: a cap the server never listed is a NAK at best, and one it NAKed
    // stays advertised-but-not-enabled for the life of the socket — so without
    // the refusal set this would re-send the identical REQ on every re-attach,
    // which on a socket whose whole point is that it never drops is every
    // deploy and every link blip, forever.
    const missing = (this.client.request_extra_caps || []).filter(
      (name) => cap.available?.has(name) && !enabled.has(name) && !this.capsRefused.has(name),
    );
    if (missing.length === 0) return;
    // One REQ per cap, not one batch: a REQ is all-or-nothing, so a server that
    // would grant `batch` and refuse `draft/multiline` NAKs both — and the NAK
    // names both, which would put a perfectly grantable cap in the refusal set
    // for good. There are only ever a handful.
    for (const name of missing) {
      try {
        this.client.raw(`CAP REQ :${name}`);
      } catch (_) {
        /* ignore */
      }
    }
  }

  // A restore's own request. Its reply is Lurker's, so it reaches neither the
  // server buffer nor a bouncer client (replyRouter.ts).
  // Unpaced (sendPacer.ts): the walk is paced by the server's replies, one
  // channel at a time, and making its lines wait on the send queue's clock as
  // well made every step wait 6 s while holding its turn at the process-wide
  // cap — 221 s for a 42-connection cell to see its topics again.
  private rawQuiet(command: string, arg: string, onSent?: () => void): void {
    this.replies.send('lurker', `${command} ${arg}`, undefined, { onSent, unpaced: true });
  }

  // The restore's `MODE <nick>`, asking about the nick we have when it goes: a
  // NICK goes ahead of it (sendPacer.ts, the high lane), and one built with
  // the old nick would ask about someone else and get a 502.
  private requestOwnModes(onSent?: () => void): void {
    // Unpaced like the walk (rawQuiet): one line, answered by one 221, and the
    // first thing in the low lane at `restored` — waiting on the clock here
    // would hold every step behind it.
    this.replies.send('lurker', `MODE ${this.currentNick}`, () => `MODE ${this.currentNick}`, {
      onSent,
      unpaced: true,
    });
  }

  // The away-sync WHO, as irc-framework's who() sends it: WHOX where the network
  // has it, with a token irc-framework parses the reply by (it drops a 354 whose
  // token it didn't hand out). The token is taken when the WHO goes out, not
  // when it's queued, so a client's WHOX carrying the same number can't use it
  // up first. Not who() itself: its queue moves on at any WHO's end, a client's
  // included, and stops for good at one that never comes.
  // On a restore, unpaced like the walk's own lines (rawQuiet): the router
  // sends one WHO at a time, the next after the last one's 315, so the server
  // paces these too — and a WHO waiting on the clock in the low lane sat ahead
  // of the next channel's NAMES/TOPIC/MODE, so the walk waited 2 s a step on
  // it all the same. ⚠ Only there: a fresh connect's JOINs are let out by the
  // clock, and a WHO they draw that the clock didn't count would put Lurker's
  // count under the server's for the whole autojoin — a drift the unsafe way.
  private sendAwaySyncWho(channel: string, inRestore: boolean): void {
    this.replies.send(
      'lurker',
      `WHO ${channel}`,
      () =>
        this.client.network.supports('whox')
          ? `WHO ${channel} %tcuhsnfdaor,${this.client.whox_token.next()}`
          : `WHO ${channel}`,
      { unpaced: inRestore },
    );
  }

  // Whether the server line being handled is the user's to see: a reply to
  // their own query, or a line nobody asked for. Not a reply to Lurker's own
  // query, to a bouncer client's, or to one nobody here is waiting on (#931).
  // True outside a line's handlers, where nothing says otherwise.
  private replyForUser(): boolean {
    const owner = this.replyOwner;
    return owner === null || owner === 'user' || owner === 'unasked';
  }

  // Is this numeric the reply to a request the restore made for this channel
  // (or, for 221, for us)? If so it is not history. Each reply retires its
  // half of the entry, so a user's own /topic or /mode a moment later renders.
  private isRestoreQuiet(numeric: string, channel: unknown): boolean {
    if (typeof channel !== 'string' || this.restoreQuiet.size === 0) return false;
    const key = channel.toLowerCase();
    const entry = this.restoreQuiet.get(key);
    if (!entry) return false;
    if (Date.now() >= entry.until) {
      this.restoreQuiet.delete(key);
      return false;
    }
    const isMode = numeric === '324' || numeric === '329' || numeric === '221';
    const isTopic = numeric === '331' || numeric === '332' || numeric === '333';
    if (isMode && entry.mode) {
      // 324 is followed by 329 on most servers; 221 stands alone.
      if (numeric === '329' || numeric === '221') entry.mode = false;
      return true;
    }
    if (isTopic && entry.topic) {
      // 332 is followed by 333; 331 stands alone.
      if (numeric === '331' || numeric === '333') entry.topic = false;
      return true;
    }
    if (!entry.mode && !entry.topic) this.restoreQuiet.delete(key);
    return false;
  }

  // Whether this line is already stored.
  // - By msgid, always. A server can send a message twice with the same msgid
  //   and server-time: that's a match on msgid, buffer, kind, sender and text.
  //   In the catch-up window the msgid counts anywhere on the network. The next
  //   process after an engine hand-over is given lines the last one stored, and
  //   a later line in that backlog can have moved the row: a NICK renames the
  //   DM buffer, and our own NICK routes a notice elsewhere.
  // - Without a msgid, only in the catch-up window: the same buffer, kind,
  //   sender and text within a few seconds. Outside it that would drop real
  //   lines, such as a pasted block of repeated lines stamped in the same
  //   millisecond.
  // Both are guesses, and in the catch-up window the engine's own numbering
  // settles most lines before either is asked (the mark, #1068).
  private alreadyPersisted(event: IrcEvent, time: string): boolean {
    const target = event.target as string;
    const type = event.type;
    if (!target || !type) return false;
    // Exact, first (#1068): the engine numbers what it delivers, and a line
    // at or below the mark had its row written, by whichever process wrote
    // it. Read per line, not once at `attached`: a predecessor that outlived
    // its claim can still be finishing a batch — and raising the mark — while
    // this backlog arrives (storeUnderMark reads it once more, under the
    // lock). Above the mark the probes below get their say. Only while the
    // backlog is being delivered: a live line's seq is above any mark, and
    // outside the engine there is no seq.
    if (this.catchingUp) {
      const t = this.engineTransport;
      if (
        t?.socket &&
        t.deliveringSeq !== null &&
        t.deliveringSeq <= this.readCatchUpMark(t.socket)
      )
        return true;
    }
    const nick = (event.nick as string | undefined) ?? null;
    const text = (event.text as string | undefined) ?? null;
    // A replayed line (#1283): what the network kept may be in the buffer
    // already — it arrived live before the drop, or an earlier replay stored
    // it. Judged like a catch-up line: by msgid where the network tags, else
    // the bounded tail probe. A replay nobody asked for (ZNC's playback at
    // attach) repeats what was stored BEFORE this socket, so its originals
    // sit below `replayMaxId` and its own rows above. A window Lurker asked
    // for overlaps rows this socket stored — the line that beat the request,
    // the page before, the kept tail after a hole — so there the probe reads
    // the whole tail.
    if (event.replay) {
      // A notice to or from a nick is not always in the buffer this copy
      // resolves to (chat.notice_buffer, #1174): its row can be their
      // buffer's or the server buffer's, and which can have changed since.
      const between = this.noticeBetween(event);
      if (typeof event.msgid === 'string' && event.msgid !== '') {
        return (
          hasSameMessageWithMsgid(this.network.id, target, event.msgid, type, nick, text) ||
          // A private line that names a channel is in that channel or in the
          // sender's buffer, by whether we were in the channel (#1614).
          (typeof event.replayAlso === 'string' &&
            hasSameMessageWithMsgid(
              this.network.id,
              event.replayAlso,
              event.msgid,
              type,
              nick,
              text,
            )) ||
          (between !== null &&
            hasSameNoticeAnywhere(this.network.id, event.msgid, nick, between.text))
        );
      }
      // An event row (storeReplayedEvent) is stamped with the server's time
      // on the live line and in the page alike, so only the same time is the
      // same event: a nick that parted and came back within the seconds the
      // probe allows a line is two joins, not one twice. A line's time can
      // differ between the two (ZNC stamps a playback itself).
      const conversation = type === 'message' || type === 'action' || type === 'notice';
      const probe = {
        maxId: event.replayAsked ? undefined : (this.replayMaxId ?? undefined),
        ...(conversation ? {} : { toleranceMs: 0 }),
      };
      if (hasRecentMessageLike(this.network.id, target, type, nick, text, time, probe)) return true;
      // The other buffer a private line that names a channel can be in (#1614).
      if (
        typeof event.replayAlso === 'string' &&
        hasRecentMessageLike(this.network.id, event.replayAlso, type, nick, text, time, probe)
      ) {
        return true;
      }
      if (between === null) return false;
      const like = (home: string) =>
        hasRecentMessageLike(this.network.id, home, type, nick, between.text, time, probe);
      // In the server buffer theirs reads as sent; ours reads `→ bob: hi`, and
      // is known by the line as sent, kept with it, however bob is spelled.
      return (
        like(this.canonicalDmTarget(between.peer)) ||
        (event.self
          ? hasRecentOwnNoticeKept(
              this.network.id,
              this.serverTarget(),
              between.peer,
              between.text,
              time,
              probe,
            )
          : like(this.serverTarget()))
      );
    }
    if (typeof event.msgid === 'string' && event.msgid !== '') {
      if (this.catchingUp) return hasMessageWithMsgid(this.network.id, event.msgid);
      return hasSameMessageWithMsgid(this.network.id, target, event.msgid, type, nick, text);
    }
    return (
      this.catchingUp &&
      hasRecentMessageLike(this.network.id, target, type, nick, text, time, {
        maxId: this.catchUpMaxId ?? undefined,
      })
    );
  }

  // The mark, or 0 when there is none — or when the read fails: the mark is
  // a shortcut past the probes, not a thing a line may be lost over.
  private readCatchUpMark(socket: string): number {
    try {
      return getEngineMark(this.network.id, socket) ?? 0;
    } catch (e) {
      console.warn(
        `[engine] network ${this.network.id}: catch-up mark not read:`,
        (e as Error)?.message || e,
      );
      return 0;
    }
  }

  // Likewise the prune at a dial or attach: a row left behind costs nothing
  // but a row, and the frame it runs in must not fail over it.
  private pruneCatchUpMarks(keep: string | null): void {
    try {
      pruneEngineMarks(this.network.id, keep);
    } catch (e) {
      console.warn(
        `[engine] network ${this.network.id}: catch-up marks not pruned:`,
        (e as Error)?.message || e,
      );
    }
  }

  // Insert a message row — with the catch-up mark when the line came numbered
  // from an engine that names its socket (storeUnderMark), plain otherwise.
  // Null only in the former case: the line was stored by a predecessor. A
  // batch's lines all arrive under the seq of the line that closed it; once
  // this process has stored one row under a seq, the rest of that batch are
  // its own and go in beside the mark (db/engineMarks.ts).
  private storeUnderCatchUpMark<T>(insert: () => T): T | null {
    const t = this.engineTransport;
    if (t?.socket && t.deliveringSeq !== null) {
      const seq = t.deliveringSeq;
      const ours = this.storedUnderSeq?.socket === t.socket && this.storedUnderSeq.seq === seq;
      const row = storeUnderMark(this.network.id, t.socket, seq, insert, ours);
      if (row !== null && !ours) this.storedUnderSeq = { socket: t.socket, seq };
      return row;
    }
    return insert();
  }

  // Engine mode shutdown: leave the IRC socket in the engine for the next app
  // process and end only our side. QUIT is deliberately NOT sent.
  detach(): void {
    this.intentionalDisconnect = true;
    this.clearReconnectTimer();
    // What waits in the queue dies with this process, not with the socket the
    // engine keeps: told now (a "not sent" row, a DCC offer's cleanup), since
    // the 'close' this detach brings keeps the queue for a re-attach that
    // never comes (#1149). Not flushed: the engine would write it all at
    // once, which is the flood the queue exists to prevent.
    this.sendPacer.drop();
    this.clearTyping();
    // The rows are this process's to write; the 'close' this brings marks
    // nobody present, and its write-behind may not get to run.
    this.flushMetadataCache();
    const t = this.engineTransport;
    if (t && t.isConnected()) t.detach();
    else this.setState('disconnected', {}, { log: DETACHED_LOG });
  }

  // Engine mode: does the engine currently report holding this connection? True
  // means a CONNECT will be an attach, not a dial.
  private engineHoldsUs(): boolean {
    if (!engineConfigured()) return false;
    return EngineLink.shared().holds(engineConnectionId(this.network.user_id, this.network.id));
  }

  // After an engine-link loss. Wait for the link to say what it holds: held →
  // CONNECT now, which the engine answers with ATTACH (not a dial, so not
  // throttled). Not held — the engine itself restarted and the session really is
  // gone — → this is a real reconnect and takes the ordinary ladder: backoff,
  // the per-host stagger (#236), the policy gate (#616), and its persisted
  // "Reconnecting…" row. A link that never comes back ends up there too.
  private reattachSoon(): void {
    if (this.disposed || this.intentionalDisconnect || this.reconnectTimer != null) return;
    const link = EngineLink.shared();
    const id = engineConnectionId(this.network.user_id, this.network.id);
    void link.whenReady(ENGINE_REATTACH_WAIT_MS).then((r) => {
      if (this.disposed || this.intentionalDisconnect || this.reconnectTimer != null) return;
      if (r === 'ready' && link.holds(id)) this.connect();
      else this.scheduleReconnectIfWarranted();
    });
  }

  /** `priority` is `high` for a JOIN that is Lurker's own doing (the autojoin),
   *  which then goes ahead of whatever chat waits (sendPacer.ts). */
  join(channel: string, key?: string, priority?: SendPriority): void {
    // Only a string is a valid channel key. Guard against a non-string sneaking
    // in from an untrusted ws/HTTP join payload — irc-framework's raw serialiser
    // calls .match() on the last arg, so a numeric key throws a TypeError that,
    // with no global uncaught handler (see wsHub sendSnapshot backstop), would
    // drop the whole (shared, on hosted) process.
    // One JOIN can carry many channels: the reconnect rejoin batches them
    // (planChannelRejoins packs `#a,#b,#c` up to the line limit), and an echo
    // names one. Marking the blob would leave an entry no echo ever clears and
    // no lookup ever matches — the guard inert on exactly the path where a
    // close races a join most often.
    //
    // ⚠ Only a channel whose outcome is UNKNOWN is marked. A JOIN for one we
    // are already in is answered by nothing — no echo, as ircManager.joinChannel
    // says in the branch that sends it — so a mark would never be cleared, and
    // after the user later parted, mayBeJoined would still say yes and the
    // close would PART a channel we had left. That is #967 again, from the
    // guard meant to prevent it. We are in it, so membership already answers.
    this.noteJoinSent(channel);
    this.withPriority(priority, () =>
      this.client.join(channel, typeof key === 'string' ? key : undefined),
    );
  }

  // Lines irc-framework writes during `fn` wait in `priority`'s lane.
  private withPriority(priority: SendPriority | undefined, fn: () => void): void {
    const was = this.writePriority;
    this.writePriority = priority;
    try {
      fn();
    } finally {
      this.writePriority = was;
    }
  }
  part(channel: string, reason?: string): void {
    this.notePartSent(channel);
    this.client.part(channel, reason);
  }
  // One line each: the send path has already split the text to this network's
  // line budget (sayChunks/actionChunks, #1043), so irc-framework's own fixed
  // 350-byte split must not cut it again — that moved the boundaries the
  // sender chose, an attached bouncer client's among them (#1041), and its
  // lines and their echoes no longer matched.
  // `tags`: client-only tags for this line — a reply's (replyTags).
  // `hooks.onSent` runs when the line has gone; `hooks.onDropped` when it never
  // will: lost with its socket (#1149), or taken back from the queue (#1322),
  // which alone comes with a reason.
  // `shown`: what the user's row says, when it is not what goes on the wire
  // (a line encrypted with FiSH, #1607). The same on action() and notice().
  say(
    target: string,
    text: string,
    tags?: Record<string, string> | null,
    hooks?: SendHooks,
    shown: string = text,
  ): void {
    if (isDmTargetName(target)) this.trackDmPeer(target);
    this.writeUserLine('PRIVMSG', target, text, tags, 'privmsg', shown, hooks, true);
  }
  action(
    target: string,
    text: string,
    tags?: Record<string, string> | null,
    hooks?: SendHooks,
    shown: string = text,
  ): void {
    if (isDmTargetName(target)) this.trackDmPeer(target);
    this.writeUserLine('PRIVMSG', target, `\x01ACTION ${text}\x01`, tags, 'action', shown, hooks);
  }
  notice(
    target: string,
    text: string,
    hooks?: SendHooks,
    // Where its row goes, decided once: the caller's own row uses the same.
    moved: MovedNotice | null = this.ownNoticeElsewhere(target, text),
    shown: string = text,
  ): void {
    // Unlike say/action we don't trackDmPeer here: outgoing NOTICEs mirror the
    // inbound rule (NOTICEs don't establish a tracked DM peer), so notice-ing a
    // service or bot doesn't spin up presence tracking for it.
    // Its row may be the server buffer's (#1174): a wait shown where the row
    // will be, with the row's text, is the one the echo ends.
    this.writeUserLine('NOTICE', target, text, null, 'notice', shown, hooks, false, moved);
  }

  // One line of the user's. When it goes the send is noted (so a rejection
  // numeric is attributed by the wire's clock) and its row published; when it
  // is dropped instead, that is said where it was going. While it waits it
  // shows as pending (holdSend).
  // `shown`: the text as the user's row carries it (a /me without its CTCP).
  private writeUserLine(
    command: string,
    target: string,
    wire: string,
    tags: Record<string, string> | null | undefined,
    kind: PendingSend['kind'],
    shown: string,
    hooks?: SendHooks,
    armDcc = false,
    // Its row, when that is the server buffer's and not `target`'s.
    moved?: MovedNotice | null,
  ): void {
    this.typingOver(target, false);
    const held = this.holdSend(
      moved?.target ?? target,
      kind,
      moved?.text ?? shown,
      hooks?.row,
      moved?.sentTo,
    );
    const said = moved?.text ?? (kind === 'action' ? `/me ${shown}` : shown);
    this.writeLine(command, target, wire, tags, {
      // What the user sent, to where: it can be taken back while it waits.
      target,
      onSent: () => {
        this.noteUserSend(target, true, moved?.target);
        if (kind === 'privmsg')
          this.noteLoginAttempt(servicesLoginFromMessage(target, shown), target);
        // An `xdcc send` arms its request once the bot has been asked (#1149):
        // a PRIVMSG's, as before the queue; a NOTICE or a /me never asked one.
        // Never let a DB hiccup in arming break the user's actual message.
        if (armDcc) {
          try {
            this.maybeArmDcc(target, shown);
          } catch {
            /* arming is best-effort */
          }
        }
        // The sender's hook first (the bouncer keys its echo there, ahead of
        // the row); the wait ends whatever it does.
        try {
          hooks?.onSent?.();
        } finally {
          held.sent();
        }
      },
      onDropped: (why) => {
        held.dropped();
        this.reportNotSent(moved?.target ?? target, said, why);
        hooks?.onDropped?.(why);
      },
    });
    held.wrote();
  }

  // A message of the user's on its way into the send queue (#1326). `wrote()`
  // is called once it has been handed over: still unsent then, it is waiting,
  // and every device is told so (`send-pending`) and shows it dimmed. `sent()`
  // publishes its row (`row`, where no echo will) and ends the wait;
  // `dropped()` only ends it. A message that goes at once is never announced.
  //
  // With no `row` the server's echo is the row, and it is a round trip away:
  // the wait is ended as that echo is published (settlePendingEcho), so the
  // line never blinks out and back in, or after PENDING_ECHO_WAIT_MS.
  //
  // ⚠ The frames go to the server buffer and name the message's buffer
  // inside: the hub drops what is addressed to a closed buffer, and an end
  // dropped there would leave the row dimmed on every device.
  private holdSend(
    target: string,
    kind: PendingSend['kind'],
    text: string,
    row?: () => void,
    // The line as sent, where the row is not it (a notice kept in the server
    // buffer): what its echo is known by.
    sentTo?: { target: string; text: string },
  ): { wrote(): void; sent(): void; dropped(): void } {
    // Waiting where its row will be: `@#chan`'s is the channel's.
    target = this.statusTarget(target)?.channel ?? target;
    let state: 'writing' | 'waiting' | 'over' = 'writing';
    let id = '';
    const end = (sent: boolean) => {
      if (state === 'over') return;
      const waited = state === 'waiting';
      state = 'over';
      if (sent && row) {
        // The row, then the end of the wait, in that order, once the row can
        // be stored (rowsToStore).
        this.rowsToStore.push(() => {
          try {
            row();
          } finally {
            if (waited) this.endPending(id, true);
          }
        });
        this.storeSentRows();
      } else if (waited) {
        if (sent && !this.disposed) this.awaitPendingEcho(id);
        else this.endPending(id, sent);
      }
    };
    return {
      wrote: () => {
        if (state !== 'writing' || this.disposed) return;
        state = 'waiting';
        id = `${Date.now().toString(36)}-${++this.pendingSendSeq}`;
        const pending: PendingSend = { id, target, kind, text, at: new Date().toISOString() };
        this.pendingSends.set(id, pending);
        if (sentTo) this.pendingSentTo.set(id, sentTo);
        this.publish({ type: 'send-pending', target: this.serverTarget(), pending });
      },
      sent: () => end(true),
      dropped: () => end(false),
    };
  }

  // The rows of messages that have gone, in order. Stored at once, except
  // during a re-attach: publish() stores nothing while one replays, so they
  // wait for it to end, or to be abandoned (resetRestoreState). ⚠ Not
  // onceRestored: an abandoned re-attach discards those callbacks, and the
  // message has reached the channel either way.
  private storeSentRows(): void {
    if (this.restoring || this.catchingUp) return;
    while (this.rowsToStore.length) {
      const store = this.rowsToStore.shift()!;
      try {
        store();
      } catch (err) {
        console.warn("[irc] a sent message's row could not be stored:", err);
      }
    }
  }

  private endPending(id: string, sent: boolean): void {
    const timer = this.pendingEchoTimers.get(id);
    if (timer) clearTimeout(timer);
    this.pendingEchoTimers.delete(id);
    this.pendingSentTo.delete(id);
    if (!this.pendingSends.delete(id)) return;
    this.publish({
      type: 'send-pending-done',
      target: this.serverTarget(),
      pendingId: id,
      sent,
    });
  }

  private awaitPendingEcho(id: string): void {
    const timer = setTimeout(() => this.endPending(id, true), PENDING_ECHO_WAIT_MS);
    timer.unref?.();
    this.pendingEchoTimers.set(id, timer);
  }

  // A row of our own was published: the echo the oldest sent message with
  // that text, to that buffer, was waiting for. By text, so an echo of some
  // other line (one that never waited, a raw PRIVMSG) ends nobody's wait; a
  // server that rewrote the text leaves it to the timer.
  private settlePendingEcho(event: IrcEvent): void {
    const kind = event.type === 'message' ? 'privmsg' : event.type;
    const target = typeof event.target === 'string' ? event.target : '';
    // A notice is known by the line as sent, on both sides: its pending row
    // and its echo's can each be the server buffer's or the nick's, and not
    // the same one if the buffer was opened or closed in between (#1174).
    const echoSentTo = event.sentTo as { target: string; text: string } | undefined;
    const sentFolded = foldTargetFor(this.network.id, echoSentTo?.target ?? target);
    const sentText = echoSentTo?.text ?? event.text;
    for (const id of this.pendingEchoTimers.keys()) {
      const pending = this.pendingSends.get(id);
      if (!pending || pending.kind !== kind) continue;
      const sent = this.pendingSentTo.get(id) ?? pending;
      if (sent.text !== sentText) continue;
      if (foldTargetFor(this.network.id, sent.target) !== sentFolded) continue;
      this.endPending(id, true);
      return;
    }
  }

  // An E2E message, encrypted when its turn comes (#1149): the chunks carry a
  // timestamp the receiver reads against a window, so a message queued behind
  // a backlog is stamped when it goes, not when it was typed. One item, one
  // msgid: the REKEYs a lazy rotation queues inside encryptOutgoing go out
  // first, in this item's place, and the chunks follow, each paced. The
  // ciphertext is noted as each chunk goes, so the message handler can
  // recognise its echo; the send is noted with the last. E2E turned off while
  // it waited is a "not sent", never a plaintext fallback.
  // `row` publishes the sender's plaintext row, when the last chunk goes.
  sayEncrypted(target: string, text: string, hooks?: LineHooks, row?: () => void): void {
    const uid = this.network.user_id;
    const nid = this.network.id;
    const ctx = contextKey(target, '');
    this.typingOver(target, false);
    const held = this.holdSend(target, 'privmsg', text, row);
    // Said once: by the encrypt step, or by the drop.
    let reported = false;
    // `why`: none for a socket lost, which the sender's hook is not given a
    // reason for either.
    const notSent = (why?: string) => {
      if (reported) return;
      reported = true;
      held.dropped();
      this.publish({
        type: 'error',
        target,
        text: `not sent (${why ?? 'connection dropped'}): ${text}`,
      });
      hooks?.dropped?.(text, why);
    };
    this.sendPacer.write(
      () => {
        if (this.disposed) return null;
        // Off by the time it goes: nothing is prepared, no key made, no REKEY
        // queued for a channel the user has turned E2E off on.
        if (e2eManager.checkOutgoing(uid, nid, ctx, text).kind === 'disabled') {
          notSent('encryption is off');
          return null;
        }
        // The key first: a pending rotation makes a new one and queues its
        // REKEYs, which go ahead, each to the nick its peer has when it goes.
        // The chunks are made only once the REKEYs have, so their timestamp
        // is read inside the receiver's window however many there were.
        if (!e2eManager.prepareOutgoing(uid, nid, ctx)) {
          notSent('encryption failed: internal error');
          return null;
        }
        const encrypt = () => {
          if (this.disposed) return null;
          const outcome = e2eManager.encryptOutgoing(uid, nid, ctx, text);
          if (outcome.kind !== 'encrypted') {
            notSent(
              outcome.kind === 'error'
                ? `encryption failed: ${outcome.reason}`
                : 'encryption is off',
            );
            return null;
          }
          e2eDbg(() => `outbound ${target}: encrypted (${outcome.lines.length} line(s))`);
          const last = outcome.lines.length - 1;
          // Nothing to send is nothing to wait for.
          if (last < 0) held.dropped();
          return outcome.lines.map((line, i) => ({
            text: this.wireLine('PRIVMSG', target, line),
            onSent: () => {
              this.noteSentCiphertext(line);
              if (i === last) {
                this.noteUserSend(target);
                try {
                  hooks?.sent?.(text);
                } finally {
                  held.sent();
                }
              }
            },
          }));
        };
        const rekeys: Line[] = this.e2eRekeyLines().map((r) => ({
          text: r.build,
          onDropped: r.onDropped,
        }));
        return [...rekeys, encrypt];
      },
      { target, onDropped: (why) => notSent(why) },
    );
    held.wrote();
  }

  // Whether the server says it never disconnects a client for flooding
  // (#1320), from the tokens of one 005 line. Ergo advertises a bare
  // `SAFERATE`, soju the vendored `soju.im/SAFERATE` its spec names; Halloy
  // and soju stop pacing on either. Such a server delays what it reads
  // instead (fakelag), so the queue has less to protect: see `paced` where
  // the queue is made. A token counts however it is written (`SAFERATE=` is
  // the same token), `-SAFERATE` takes it back, and the set empties with the
  // socket: only what this server said is ever read.
  //
  // ⚠ A re-attach replays the registration burst as the engine recorded it,
  // without any 005 the server sent later (a rehash). Once this process has
  // heard the socket's 005s live, what it holds is the newer account and the
  // replay is not read: a token taken back would return with it. A process
  // that starts onto a held socket has only the replay to go by, and misses
  // a later change until the next one (the engine keeps no such record).
  private noteSafeRate(params: readonly unknown[]): void {
    if (this.restoring) {
      if (this.safeRateHeardLive) return;
    } else {
      this.safeRateHeardLive = true;
    }
    const was = this.safeRate;
    // The first parameter is our nick; the trailing text is no token's name.
    for (const param of params.slice(1)) {
      if (typeof param !== 'string') continue;
      const name = param.split('=', 1)[0].toUpperCase();
      const token = name.startsWith('-') ? name.slice(1) : name;
      if (token !== 'SAFERATE' && token !== 'SOJU.IM/SAFERATE') continue;
      if (name.startsWith('-')) this.safeRateTokens.delete(token);
      else this.safeRateTokens.add(token);
    }
    if (this.safeRate !== was) this.sendPacer.redrain();
  }

  private get safeRate(): boolean {
    return this.safeRateTokens.size > 0;
  }

  // A line the user was told went out, and then went with its socket (#1149).
  // Said where the line was going, as a 404 is, with the text so it can be
  // sent again. Nothing when the connection is being disposed: there is no one
  // left to tell, and the apps' own not-connected affordance covers the rest.
  // `why` is the reason when it was taken back instead (withdrawQueued).
  private reportNotSent(target: string, text: string, why = 'connection dropped'): void {
    if (this.disposed) return;
    // Where its row would have been: `@#chan`'s is the channel's.
    target = this.statusTarget(target)?.channel ?? target;
    // Once a re-attach is over: publish() stores nothing while one replays,
    // and a channel pruned by it (lost while the link was down) takes its
    // waiting messages with it right then.
    this.onceRestored(() => {
      if (!this.disposed)
        this.publish({ type: 'error', target, text: `not sent (${why}): ${text}` });
    });
  }

  // Take back what the user sent that still waits in the send queue (#1322):
  // all of it (`/flushq`), or what was for one channel. Each message is
  // marked not sent where it was going, with `why`; Lurker's own lines stay,
  // and so does a message whose first lines have gone (SendPacer.withdraw).
  // Returns how many messages were taken.
  // ⚠ A line to `@#chan` is for #chan too: every channel a target can be read
  // as naming is checked (channelReadings). The whole line goes, for whoever
  // else it named.
  private withdrawQueued(why: string, channel?: string): number {
    if (channel === undefined) return this.sendPacer.withdraw(() => true, why);
    const fold = (name: string) => foldTargetFor(this.network.id, name);
    const folded = fold(channel);
    // A recipient list (`#c,#d`) is for each of them.
    return this.sendPacer.withdraw(
      (t) => t.split(',').some((one) => channelReadings(one).some((r) => fold(r) === folded)),
      why,
    );
  }

  /** `/flushq`: drop the user's messages still waiting to be sent. */
  flushSendQueue(): number {
    return this.withdrawQueued('send queue cleared');
  }

  // One PRIVMSG/NOTICE line, written where irc-framework's sendMessage writes
  // each block it splits, minus the split.
  //
  // ⚠ Stripped of CR/LF/NUL first, as raw() strips its lines: irc-framework
  // writes a line verbatim and appends its own CRLF, so a newline inside the
  // text would end this command and start another. splitSay cuts on newlines,
  // but a /me body is never pre-split — `waves\r\nQUIT` would have gone out as
  // a QUIT (#1044 review; the untagged /me was open to it before, through
  // client.action).
  private writeLine(
    command: string,
    target: string,
    text: string,
    tags: Record<string, string> | null | undefined,
    opts?: WriteOptions,
  ): void {
    this.sendPacer.write(this.wireLine(command, target, text, tags), opts);
  }

  private wireLine(
    command: string,
    target: string,
    text: string,
    tags?: Record<string, string> | null,
  ): string {
    const tagged = tags && Object.keys(tags).length ? `@${IRC.MessageTags.encode(tags)} ` : '';
    // eslint-disable-next-line no-control-regex
    return `${tagged}${command} ${target} :${text}`.replace(/[\u000d\u000a\u0000]/g, '');
  }

  // --- Line budget (#1043) ---------------------------------------------------

  // Either half may come alone (a 396 carries only the host).
  private learnSelf(user: string | undefined, host: string | undefined): void {
    if (user) {
      this.selfUser = user;
      this.client.user.username = user;
    }
    if (host) {
      this.selfHost = host;
      this.client.user.host = host;
    }
    if (user || host) this.publishLineBudgetIfChanged();
  }

  /** Bytes of the user@host the network puts in front of our lines: each half
   *  the real one once something has shown it, else the longest it could be —
   *  our ident with a `~` (or identd's answer, if longer), and a host of the
   *  network's HOSTLEN. */
  userhostBytes(): number {
    const user =
      this.selfUser != null
        ? Buffer.byteLength(this.selfUser)
        : Math.max(
            // The ident we registered with (connect() sends the same), before
            // the network adds its `~`…
            Buffer.byteLength(`~${this.identSent ?? (this.network.username || this.network.nick)}`),
            // …or the one identd answered, which replaces it.
            Buffer.byteLength(this.identdIdent ?? ''),
          );
    return (
      user + 1 + (this.selfHost != null ? Buffer.byteLength(this.selfHost) : this.longestHost())
    );
  }

  // The longest host this network says it gives: its HOSTLEN, else 63.
  // ⚠ Counted, never padded out: HOSTLEN is the network's to say, and a string
  // built to its length is an allocation a server chooses. supports() hands
  // back a token's value — a string — or `true` for a bare token, which is no
  // length at all (Number(true) would be a 1-byte host). And capped at
  // MAX_HOSTLEN: past any real host, a bigger number only shreds a paste into
  // more lines, each overflowing anyway.
  private longestHost(): number {
    const advertised = this.client.network?.supports('HOSTLEN');
    const hostlen = typeof advertised === 'string' ? Number(advertised) : NaN;
    return Number.isInteger(hostlen) && hostlen > 0
      ? Math.min(hostlen, MAX_HOSTLEN)
      : DEFAULT_HOSTLEN;
  }

  /** Bytes of text one PRIVMSG/NOTICE to `target` can carry here. */
  textBudget(command: 'PRIVMSG' | 'NOTICE', target: string, action = false): number {
    return textBudget({
      nick: this.currentNick || this.network.nick,
      userhostBytes: this.userhostBytes(),
      command,
      target,
      action,
    });
  }

  /** The wire lines a PRIVMSG/NOTICE body to `target` goes out as. The send
   *  path writes these and the bouncer keys its echoes by them, so the two
   *  always cut a message in the same place. */
  sayChunks(command: 'PRIVMSG' | 'NOTICE', target: string, text: string): string[] {
    return splitSay(text, this.textBudget(command, target));
  }
  /** As sayChunks, for a /me body. */
  actionChunks(target: string, text: string): string[] {
    return splitAction(text, this.textBudget('PRIVMSG', target, true));
  }

  // Tell clients when the user@host bytes change, so the composer's split
  // estimate measures by the same budget the send path splits by.
  private publishLineBudgetIfChanged(): void {
    const userhostBytes = this.userhostBytes();
    if (userhostBytes === this.publishedUserhostBytes) return;
    this.publishedUserhostBytes = userhostBytes;
    this.publishEphemeral({ type: 'line-budget', target: this.serverTarget(), userhostBytes });
  }

  // --- CTCP (#263) -----------------------------------------------------------

  // Map key for an outstanding outbound CTCP request, so its reply routes back
  // to the buffer it was issued from.
  private ctcpKey(nick: string, type: string): string {
    return `${nick.toLowerCase()} ${type.toUpperCase()}`;
  }

  private isSelfNick(nick: string | undefined): boolean {
    return !!nick && !!this.currentNick && nick.toLowerCase() === this.currentNick.toLowerCase();
  }

  // A stable per-peer key for rate limiting inbound CTCP: the sender's
  // ident@host when known, else the nick (lowercased). Mirrors how the E2E path
  // keys peers, so a nick-churning flooder still maps to bounded state.
  // One line per backoff window per peer. The limiter's backoff is five minutes,
  // so re-warning on every dropped offer would just move the flood into the
  // user's buffer.
  private warnDccFlood(nick: string, event: Record<string, unknown>): void {
    const key = this.ctcpPeerKey(event);
    const now = Date.now();
    const last = this.dccFloodWarnedAt.get(key);
    if (last !== undefined && now - last < DCC_FLOOD_WARN_GAP_MS) return;
    this.dccFloodWarnedAt.set(key, now);
    this.routeCtcpStatus(
      event,
      `Ignoring further DCC requests from ${nick} for a few minutes — too many arrived at once.`,
    );
  }

  private ctcpPeerKey(event: Record<string, unknown>): string {
    const ident = (event.ident as string) || '';
    const host = (event.hostname as string) || '';
    const nick = (event.nick as string) || '';
    return (ident && host ? `${ident}@${host}` : nick).toLowerCase();
  }

  // The user's CTCP auto-reply preferences (settings registry, per-user). Read
  // fresh per inbound request — they're rare + rate-limited, so a /set takes
  // effect immediately with no cache to invalidate. A missing key resolves to
  // the registry default (all on), so out of the box behavior is unchanged.
  private ctcpReplyConfig(): CtcpReplyConfig {
    // One settings read for the whole cluster (not one per key) — this runs on
    // every inbound probe.
    const s = effectiveSettings(this.network.user_id, [
      'ctcp.replies',
      'ctcp.version',
      'ctcp.time',
      'ctcp.source',
      'ctcp.clientinfo',
    ]);
    const tmpl = (key: string): string => (typeof s[key] === 'string' ? (s[key] as string) : '');
    return {
      enabled: s['ctcp.replies'] !== false,
      version: tmpl('ctcp.version'),
      time: tmpl('ctcp.time'),
      source: tmpl('ctcp.source'),
      clientinfo: tmpl('ctcp.clientinfo'),
    };
  }

  // Live values for the `${...}` placeholders a CTCP reply template can use.
  private ctcpTemplateVars(config: CtcpReplyConfig): Record<string, string> {
    return {
      name: APP_NAME,
      version: APP_VERSION,
      source: CTCP_SOURCE,
      clientinfo: enabledCtcpTypes(config).join(' '),
      time: formatCtcpTime(new Date()),
      nick: this.currentNick,
    };
  }

  private pruneCtcpOutstanding(now: number): void {
    for (const [k, queue] of this.ctcpOutstanding) {
      const live = queue.filter((e) => now - e.sentAt <= CTCP_OUTSTANDING_TTL_MS);
      if (live.length === 0) this.ctcpOutstanding.delete(k);
      else if (live.length !== queue.length) this.ctcpOutstanding.set(k, live);
    }
    // Backstop: evict the OLDEST keys (Map preserves insertion order) rather than
    // flushing everything, so a burst past the cap doesn't lose ALL routing.
    while (this.ctcpOutstanding.size > CTCP_OUTSTANDING_MAX_KEYS) {
      const oldest = this.ctcpOutstanding.keys().next().value;
      if (oldest === undefined) break;
      this.ctcpOutstanding.delete(oldest);
    }
  }

  // A CTCP status line (request probe, reply, or outbound echo). Transient
  // status like /help output — never persisted (NON_PERSISTED_TYPES).
  surfaceCtcp(target: string, text: string): void {
    this.publishEphemeral({ type: 'ctcp', level: 'info', target, text });
  }

  // Where an outcome for a /ctcp issued in `issuingTarget` can actually be
  // shown. The buffer may have been closed since the request went out, and
  // wsHub drops an ephemeral event aimed at a closed buffer — so the exchange
  // would end in silence rather than in the server buffer.
  private ctcpIssuingBuffer(issuingTarget: string): string {
    return isBufferClosed(this.network.user_id, this.network.id, issuingTarget)
      ? this.serverTarget()
      : issuingTarget;
  }

  // The buffer a FAILED /ctcp to `nick` belongs in — the one it was issued from,
  // the same place its echo and its reply go (#821). Returns null when no
  // request to that nick is outstanding, which is what keeps this off every
  // unrelated 401.
  //
  // ⚠ CONSUMES the entry, on the "one command, one bounce" discipline
  // takeCommandIntent had to learn in #815: a spent CTCP left lying around is
  // exactly the shape that lies in wait and claims a later unrelated failure.
  //
  // ⚠ ctcpOutstanding is keyed by nick AND type, but a 401 names only the nick,
  // so this scans every type for that nick and takes the OLDEST outstanding
  // request. Each CTCP is its own PRIVMSG and draws its own numeric back, so
  // oldest-first pairs a burst of failures with the requests in the order they
  // were sent — the same FIFO discipline handleInboundCtcpReply uses per type.
  // Follow a renamed peer, so a request we sent to their old nick still matches
  // the reply that comes back from the new one — and so a failure naming them
  // still finds the buffer it was issued from.
  //
  // ⚠ Keys are `<nick-lc> <TYPE>`, not the bare nick. The re-key this replaces
  // read `ctcpOutstanding.get(oldNick)`, a key that cannot exist, so the queue
  // never followed a rename at all. A rename ONTO a nick we already have
  // requests out to merges rather than clobbers, re-sorted by move sequence so
  // the FIFO pairing both consumers rely on still holds.
  rekeyCtcpOutstanding(oldNick: string, newNick: string): void {
    const oldLower = oldNick.toLowerCase();
    const newLower = newNick.toLowerCase();
    if (oldLower === newLower) return;
    // Collected before mutating: the loop below both deletes and inserts keys,
    // and a Map iterator walks entries added mid-iteration.
    const moving: string[] = [];
    for (const key of this.ctcpOutstanding.keys()) {
      if (key.slice(0, key.lastIndexOf(' ')) === oldLower) moving.push(key);
    }
    for (const key of moving) {
      const queue = this.ctcpOutstanding.get(key);
      if (!queue) continue;
      const moved = this.ctcpKey(newLower, key.slice(key.lastIndexOf(' ') + 1));
      this.ctcpOutstanding.delete(key);
      const existing = this.ctcpOutstanding.get(moved);
      const merged = existing ? [...existing, ...queue] : queue;
      merged.sort((a, b) => a.seq - b.seq);
      this.ctcpOutstanding.set(moved, merged);
    }
  }

  //
  // `newerMoveSeq` is the move sequence of a non-send move on this nick (a
  // /whois), which the lastUserSendAt gate above is blind to. A request
  // sequenced before it is no longer the user's last move, so it must not claim
  // this numeric — see the 401 bucket. Per-entry rather than a blanket refusal:
  // with two requests outstanding and the whois between them, the NEWER one is
  // still the answer, whether or not they share a type.
  //
  // Null from the send-rejection path on purpose: a 531/404/477 answers a
  // SEND, and the only sends lastNickIntent knows are /raw PRIVMSG lines.
  // Weighing a /whois there would skip a refused /ctcp into the recentUserSend
  // bucket beneath it, which conjures a DM for the failure — the #817 anti-goal.
  //
  // Known and unchanged: takeCommandIntent consumes the whois with the FIRST
  // numeric, so when the server answers both commands (bob is gone and the
  // whois lands inside the PRIVMSG's round trip) the rule swaps them — the
  // request's own 401 falls through, and the whois's is presented as the
  // request's. Both lines show; the buffers are transposed.
  takeCtcpIssuer(nick: string, newerMoveSeq: number | null = null): string | null {
    const now = Date.now();
    this.pruneCtcpOutstanding(now);
    const lower = nick.toLowerCase();
    // ⚠ Claim only while the CTCP is still the user's LAST move on this target
    // — the #434 rule, and for the same reason it had to be learned there: a
    // nick's failure numeric is ambiguous the moment you do two things with the
    // nick. sendCtcpRequest records a NON-conversational send, and say / action /
    // notice / multiline overwrite that with a conversational one, so this reads
    // "the last thing sent here was a probe, not a message". Without it a real
    // /msg to a nick who quit mid-probe would have its 401 pulled into the CTCP's
    // buffer as transient status, losing the persisted row #817 puts in the query
    // — and a plain message refused in a channel we'd CTCP'd would lose the
    // inline error #283 puts there.
    const lastSend = this.lastUserSendAt.get(lower);
    if (!lastSend || lastSend.conversational) return null;
    // ⚠ And only inside the SEND window, not the 60s reply TTL. A reply may
    // legitimately be slow; a refusal comes back on the same round trip, so a
    // numeric arriving a minute later is not this request's answer. The entry
    // lives longer than the claim on purpose: a peer that silently ignores an
    // unsupported type leaves one sitting there, and it must stop being able to
    // catch an unrelated failure long before it stops being able to catch a reply.
    if (now - lastSend.at > SEND_REJECTION_ATTRIBUTION_MS) return null;
    let bestKey: string | null = null;
    let bestIndex = -1;
    let bestSeq = Infinity;
    for (const [key, queue] of this.ctcpOutstanding) {
      // Keys are `<nick-lc> <TYPE>`; sendCtcpRequest guarantees the type is a
      // single token, so the last space splits them unambiguously.
      if (key.slice(0, key.lastIndexOf(' ')) !== lower) continue;
      // Each queue is oldest-first. Its candidate is the first entry still
      // inside the send window and not outranked. The ones before it stay put:
      // past the window or outranked, each can still catch its own late reply,
      // which handleInboundCtcpReply pairs from the head.
      const i = queue.findIndex(
        (e) =>
          now - e.sentAt <= SEND_REJECTION_ATTRIBUTION_MS &&
          (newerMoveSeq == null || e.seq > newerMoveSeq),
      );
      const candidate = i === -1 ? undefined : queue[i];
      if (candidate && candidate.seq < bestSeq) {
        bestSeq = candidate.seq;
        bestKey = key;
        bestIndex = i;
      }
    }
    if (!bestKey) return null;
    const queue = this.ctcpOutstanding.get(bestKey);
    const entry = queue?.splice(bestIndex, 1)[0];
    if (queue && queue.length === 0) this.ctcpOutstanding.delete(bestKey);
    return entry ? this.ctcpIssuingBuffer(entry.issuingTarget) : null;
  }

  // Route an INCOMING CTCP status line (a probe, or an unsolicited reply) per
  // the user's ctcp.msgbuffer setting — WeeChat's irc.msgbuffer.ctcp:
  //   server  → this network's server buffer (default)
  //   system  → the durable app-wide system buffer (persists, like other logs)
  //   private → the DM with the sender, or the channel for a channel CTCP
  // (A reply to a /ctcp the USER sent is routed to its issuing buffer by the
  // caller, not here — this governs unsolicited CTCP only.)
  private routeCtcpStatus(event: Record<string, unknown>, text: string): void {
    const mode = effectiveSetting(this.network.user_id, 'ctcp.msgbuffer');
    if (mode === 'system') {
      this.logNet(text);
      return;
    }
    if (mode === 'private') {
      const evTarget = (event.target as string) || '';
      if (isChannelContext(evTarget)) {
        this.surfaceCtcp(evTarget, text);
        return;
      }
      const nick = (event.nick as string) || '';
      this.surfaceCtcp(nick || this.serverTarget(), text);
      return;
    }
    this.surfaceCtcp(this.serverTarget(), text); // 'server' (default)
  }

  // Auto-answer an inbound CTCP request (VERSION/PING/TIME/CLIENTINFO/SOURCE)
  // and show the user they were probed. Self-echoes ignored; rate-limited
  // per-peer so a flood from one nick can't spew NOTICEs, spam the buffer, or
  // starve replies to other peers.
  handleInboundCtcpRequest(event: Record<string, unknown>): void {
    if (this.disposed) return;
    const nick = event.nick as string | undefined;
    // Our own outbound CTCP echoed back by an echo-message server — not a probe.
    if (!nick || this.isSelfNick(nick)) return;
    const { type, args } = parseCtcp(String(event.message ?? ''));
    // Parse + validate BEFORE the rate-limit check so a malformed/empty CTCP
    // can't burn a peer's budget and suppress its legitimate probes.
    if (!type) return;
    // Who answers a type Lurker can answer was decided in the raw listener,
    // before any bouncer client's relay passed the request on. A batched
    // request's decision waited for irc-framework to run its line at the
    // batch's end. Only a request that came through no raw line is decided
    // here, so the peer's allowance goes once.
    const answerer = isAnswerableCtcp(type)
      ? (this.ctcpAnswerer ??
        this.takeBatchedCtcpAnswerer(event) ??
        this.ctcpAnswererFor(type, event))
      : null;
    if (answerer === 'nobody') return;
    // DCC rides CTCP but is never an auto-reply type. When DCC is enabled for
    // this user, hand the offer to the download manager instead of the generic
    // probe path; when disabled, fall through so it surfaces as an ordinary
    // unsupported CTCP ("requested CTCP DCC (no reply)"), unchanged from today.
    //
    // ⚠⚠ Ahead of the shared incoming-CTCP limiter, and with a bucket of its
    // own. That limiter exists to stop us ANSWERING a VERSION/PING storm, and
    // its budget is 3 per minute per peer followed by a five-minute silent
    // backoff — fine for noise nobody asked for, ruinous for a DCC offer, which
    // is a user-facing action the peer will naturally retry while getting their
    // own client configured. Sharing the bucket meant a fourth `/dcc chat` in a
    // minute vanished with no trace on either side, which is exactly how it
    // presented in QA.
    const dcc = type === 'DCC' ? parseDcc(args) : null;
    // Someone whose DMs the user hides can't offer them anything: no offer row,
    // no line in their DM (which would open one), no toast. irssi drops DCC
    // requests from an ignored nick the same way (ignore_check at MSGLEVEL_DCC).
    // Unsolicited only — an answer to something we started, or a bot's SEND
    // for a pack the user asked it for, is something the user asked for.
    if (
      dcc &&
      this.dccSenderIgnored(nick, event) &&
      !this.answersOurDcc(nick, dcc) &&
      !(
        dcc.kind === 'send' &&
        findArmedRequest(this.network.user_id, this.network.id, nick) !== undefined
      )
    ) {
      return;
    }
    if (dcc && this.dccRequestAllowed(nick, dcc)) {
      // Say why, rather than letting it fall through to the generic
      // "requested CTCP DCC (no reply)". Only reached when DCC is otherwise
      // enabled for this user, so nobody who never had DCC sees a new line.
      if (this.dccBlockedByProxy()) {
        this.publish({
          type: 'error',
          target: this.serverTarget(),
          text: `Ignored a DCC offer from ${nick}: DCC does not go through this network's proxy, and accepting it would connect directly from this server.`,
        });
        return;
      }
      // Still bounded — a DCC offer flood is a real nuisance vector — but on its
      // own key, and NEVER silently: a dropped offer the user can't see is
      // indistinguishable from a broken feature. Not an answer to something we
      // started (a RESUME, a passive reply, an ACCEPT): those are handshakes
      // the user asked for, and a few sends to one peer would use up the bucket.
      if (
        !this.answersOurDcc(nick, dcc) &&
        !this.ctcpLimiter.allowIncoming(`dcc:${this.ctcpPeerKey(event)}`)
      ) {
        this.warnDccFlood(nick, event);
        return;
      }
      // DCC handling (parse + DB writes + socket setup) must never throw out of
      // the CTCP event path and disrupt the connection.
      try {
        this.handleInboundDccRequest(nick, dcc, event);
      } catch (e) {
        // ⚠ Swallowed so a malformed offer can't kill the connection, but say
        // SOMETHING — a bare catch here made a bug in the DCC path look
        // identical to the offer never arriving.
        this.routeCtcpStatus(
          event,
          `Couldn't handle a DCC request from ${nick}: ${(e as Error)?.message || e}`,
        );
      }
      return;
    }
    // Nothing for a sender the user ignores, a type Lurker has no answer for
    // included: no line saying they asked (#430). An answerable one was turned
    // away where its answerer was chosen. After DCC, which has its own rule.
    if (this.ctcpSenderIgnored(nick, event)) return;
    if (answerer === null && !this.ctcpLimiter.allowIncoming(this.ctcpPeerKey(event))) return;
    if (answerer === 'clients') {
      this.routeCtcpStatus(event, formatCtcpForwardedLine(nick, type));
      return;
    }
    const config = this.ctcpReplyConfig();
    const reply = buildCtcpReply(type, args, config, this.ctcpTemplateVars(config));
    if (reply !== null) this.client.ctcpResponse(nick, type, reply);
    this.routeCtcpStatus(event, formatCtcpRequestLine(nick, type, reply));
  }

  // Who answers a server line's CTCP request, for the raw listener: null for a
  // line that isn't a request Lurker could answer, and for our own.
  private ctcpAnswererForLine(msg: {
    nick?: string;
    ident?: string;
    hostname?: string;
    params?: string[];
  }): CtcpAnswerer | null {
    const ctcp = ctcpInText(String(msg.params?.[1] ?? ''));
    if (!ctcp || !msg.nick || this.isSelfNick(msg.nick)) return null;
    return this.ctcpAnswererFor(ctcp.type, msg);
  }

  // Whether a server line is a CTCP request from a sender the user ignores
  // (ctcpFromIgnored). Not an ACTION, which is a message, nor DCC, which has
  // its own rule (dccSenderIgnored).
  private ctcpLineFromIgnored(msg: { nick?: string; params?: string[] }): boolean {
    const ctcp = ctcpInText(String(msg.params?.[1] ?? ''));
    if (!ctcp?.type || !msg.nick || this.isSelfNick(msg.nick)) return false;
    const type = ctcp.type.toUpperCase();
    if (type === 'ACTION' || type === 'DCC') return false;
    return this.ctcpSenderIgnored(msg.nick, msg);
  }

  // Who answers a CTCP request of `type` from this peer (#932), or null for a
  // type Lurker has no answer for. One side answers, as in ZNC
  // (IRCSock.cpp:550):
  // - nobody, for a peer the user ignores (#430), which also keeps the request
  //   from the attached clients, who would answer it;
  // - nobody, once the peer is over its limit;
  // - Lurker, once the user changed that type's reply or turned replies off;
  // - the IRC clients attached through the bouncer, while one counts as the
  //   user on this network;
  // - Lurker, otherwise.
  // Each call takes one of the peer's allowance.
  private ctcpAnswererFor(type: string, peer: Record<string, unknown>): CtcpAnswerer | null {
    if (!isAnswerableCtcp(type)) return null;
    // Before the allowance: requests nobody answered must not leave the peer
    // in backoff for when the rule comes off.
    if (typeof peer.nick === 'string' && this.ctcpSenderIgnored(peer.nick, peer)) {
      return 'nobody';
    }
    if (!this.ctcpLimiter.allowIncoming(this.ctcpPeerKey(peer))) return 'nobody';
    const userId = this.network.user_id;
    if (ctcpAnsweredBySettings(type, changedSettings(userId, CTCP_ANSWER_SETTINGS))) {
      return 'lurker';
    }
    return attachedIrcClients(userId, this.network.id) > 0 ? 'clients' : 'lurker';
  }

  // The raw listener's decision for a CTCP request inside a batch, which
  // irc-framework runs only when the batch ends (batchedCtcpAnswerers).
  private takeBatchedCtcpAnswerer(event: Record<string, unknown>): CtcpAnswerer | null {
    const ref = (event.tags as Record<string, string> | undefined)?.batch;
    const queue = ref ? this.batchedCtcpAnswerers.get(ref) : undefined;
    if (!ref || !queue) return null;
    const answerer = queue.shift() ?? null;
    if (queue.length === 0) this.batchedCtcpAnswerers.delete(ref);
    return answerer;
  }

  // Arm-on-trigger (#270): when the user sends an `XDCC SEND #n` to a bot (a DM
  // target), record a `requested` row so the bot's eventual DCC SEND offer is
  // matched + auto-accepted (findArmedRequest). The row survives a slow bot queue
  // — it just waits. A trigger typed in a channel doesn't arm (you message the
  // bot directly). Gated like every DCC entry point.
  //
  // The row joins that bot's XDCC queue (#1085) as the request that is out, so
  // the queue waits for it before asking for its next pack. A pack already
  // waiting in the queue is that row, sent early, rather than a second one.
  private maybeArmDcc(target: string, text: string): void {
    if (this.disposed || !isDmTargetName(target)) return;
    // Anchored at the start (after optional whitespace) so an `xdcc send #n`
    // mentioned mid-sentence in ordinary conversation doesn't arm an auto-accept.
    const m = /^\s*xdcc\s+(?:send|get)\s+#?(\d+)/i.exec(text);
    if (!m) return;
    if (!dccReceiveEnabledForUser(this.network.user_id) || this.dccBlockedByProxy()) return;
    // ⚠ NOT a channel test (#724): `#` here is the XDCC PACK-NUMBER sigil.
    const pack = Number(m[1]);
    if (!Number.isSafeInteger(pack)) return;
    const queued = removeXdccPacks(this.network.user_id, this.network.id, target, [pack]);
    // Already out (a resend of the same request): that one stays armed.
    if (queued.out.length > 0) return;
    if (queued.deleted.length > 0) this.publishDccCleared(queued.deleted);
    const id = insertDccTransfer(this.network.user_id, {
      network_id: this.network.id,
      peer_nick: target,
      filename: xdccPlaceholderName(pack), // placeholder until the real offer arrives
      advertised_size: 0,
      state: 'requested',
      trigger_text: text,
      pack,
    });
    this.armXdccTimer({ id, peer_nick: target, bot_acked_at: null });
    this.publishDcc(id);
  }

  // --- The XDCC queue (#1085) ------------------------------------------------
  //
  // One queue per bot on this network, every bot's at once. The pump asks a bot
  // for its next pack only once nothing of that bot's is out, so a bot holding
  // you in its own queue is never asked for more. A request the bot never
  // answers is a failure after XDCC_NO_REPLY_MS; a refusal is one at once; any
  // other answer holds the auto-accept for as long as the bot takes, up to
  // XDCC_ACKED_TTL_MS. A pack that fails is retried once, at the back of the
  // queue; the retry resumes its partial. A pack interrupted by us (a
  // Reconnect, a Disconnect) goes back to the front instead, its try unspent.

  /** Queue packs from `bot`, then ask for whatever can go now. Returns the
   *  rows queued (none when every pack was already waiting or out). */
  queueXdcc(bot: string, packs: readonly number[]): number[] {
    const ids = enqueueXdccPacks(this.network.user_id, this.network.id, bot, packs);
    const queued: number[] = [];
    for (const id of ids) {
      const row = getDccTransfer(this.network.user_id, id);
      if (row?.pack != null) queued.push(row.pack);
      if (row) this.publishDccRow(row);
    }
    if (queued.length > 0) this.dccLine(bot, `XDCC: queued ${describePacks(queued)} from ${bot}`);
    this.pumpXdccQueue();
    return ids;
  }

  /** Take packs out of `bot`'s queue, or the whole queue. A pack already out
   *  is cancelled, which tells the bot. Returns how many went. */
  unqueueXdcc(bot: string, packs: readonly number[] | null): number {
    const { deleted, out } = removeXdccPacks(this.network.user_id, this.network.id, bot, packs);
    if (deleted.length > 0) this.publishDccCleared(deleted);
    for (const row of out) this.cancelDcc(row.id);
    const n = deleted.length + out.length;
    if (n > 0) {
      this.dccLine(
        bot,
        packs === null
          ? `XDCC: emptied the queue for ${bot}`
          : `XDCC: removed ${describePacks(packs)} from the queue for ${bot}`,
      );
    }
    return n;
  }

  /** Queue a pack that ended without its file again, at the front, for its
   *  own try (Retry). A stalled one (interrupted mid-resume) ends first. */
  retryXdcc(row: DccTransferRow): number | null {
    if (row.state === 'stalled') {
      this.xdccSettled.add(row.id);
      updateDccTransferState(row.id, 'failed', row.error || 'interrupted');
      this.publishDcc(row.id);
    }
    const id = requeueXdccPack(row, { front: true, attempt: 2 });
    if (id != null) {
      this.publishDcc(id);
      this.pumpXdccQueue();
    }
    return id;
  }

  // For each bot with nothing out, send its next queued pack, and keep a clock
  // on every request out (one may predate this connection object: a restart
  // under the engine keeps the IRC socket, and the bot, mid-request). Only
  // while connected: what is queued waits for the connection.
  pumpXdccQueue(): void {
    if (this.disposed || this.state !== 'connected') return;
    if (!dccReceiveEnabledForUser(this.network.user_id) || this.dccBlockedByProxy()) return;
    this.armXdccTimers();
    for (const row of nextXdccRequests(this.network.user_id, this.network.id)) {
      if (row.pack == null) continue;
      markXdccRequested(row.id);
      this.sendXdccRequest(row.peer_nick, row.trigger_text || xdccTrigger(row.pack), () =>
        this.armXdccTimer({ ...row, bot_acked_at: null }),
      );
      this.publishDcc(row.id);
    }
  }

  // A clock on every request out that has none (one can predate this
  // connection object).
  private armXdccTimers(): void {
    for (const row of listXdccQueue(this.network.user_id, this.network.id)) {
      if (row.state === 'requested' && !this.xdccWaiting.has(row.id)) this.armXdccTimer(row);
    }
  }

  // The request goes out as the user's own line in the bot's DM, as if typed:
  // the same write, and the same local copy unless echo-message brings the
  // network's. Not through say(), which would arm it a second time.
  // `onSent` starts the request's clock (#1149): behind a backlog the bot has
  // not been asked yet.
  private sendXdccRequest(bot: string, text: string, onSent?: () => void): void {
    this.trackDmPeer(bot);
    // No `target`: a request taken back would leave its transfer marked
    // requested with no clock running (the clock starts at onSent), and hold
    // the bot's queue. /flushq leaves these.
    // Its row as any message's: the echo's, or ours once the request has gone.
    const held = this.holdSend(
      bot,
      'privmsg',
      text,
      this.echoActive()
        ? undefined
        : () =>
            this.publish({
              type: 'message',
              target: bot,
              nick: this.currentNick,
              text,
              kind: 'privmsg',
              self: true,
            }),
    );
    this.writeLine('PRIVMSG', bot, text, null, {
      onSent: () => {
        this.noteUserSend(bot);
        try {
          onSent?.();
        } finally {
          held.sent();
        }
      },
      onDropped: () => {
        held.dropped();
        this.reportNotSent(bot, text);
      },
    });
    held.wrote();
  }

  // The clock on a request out: XDCC_NO_REPLY_MS for the bot to answer at all,
  // then, once it has, XDCC_ACKED_TTL_MS from its answer for its offer. Either
  // running out fails the request, which frees the queue and ends the arm.
  private armXdccTimer(row: Pick<DccTransferRow, 'id' | 'peer_nick' | 'bot_acked_at'>): void {
    this.stopWaitingForXdccBot(row.id);
    const acked = !!row.bot_acked_at;
    const wait = acked
      ? Math.max(0, Date.parse(row.bot_acked_at!) + XDCC_ACKED_TTL_MS - Date.now())
      : XDCC_NO_REPLY_MS;
    const bot = row.peer_nick;
    const timer = setTimeout(() => {
      this.xdccWaiting.delete(row.id);
      const now = getDccTransfer(this.network.user_id, row.id);
      if (!now || now.state !== 'requested' || !!now.bot_acked_at !== acked) return;
      // Not connected (our link to the engine is down, while the IRC socket
      // and whatever the bot said wait there): that isn't the bot's silence.
      // Start the clock again.
      if (this.state !== 'connected' && !this.disposed) {
        this.armXdccTimer({ ...now, bot_acked_at: null });
        return;
      }
      updateDccTransferState(
        row.id,
        'failed',
        acked
          ? `no offer from ${bot} in ${XDCC_ACKED_TTL_MS / 3_600_000} hours`
          : `no response from ${bot}`,
      );
      this.publishDcc(row.id);
    }, wait);
    timer.unref?.();
    this.xdccWaiting.set(row.id, { bot, timer, acked });
  }

  private stopWaitingForXdccBot(transferId: number): void {
    const w = this.xdccWaiting.get(transferId);
    if (!w) return;
    clearTimeout(w.timer);
    this.xdccWaiting.delete(transferId);
  }

  // Someone messaged us in private. If it is a bot whose answer we're waiting
  // for, this is it: a refusal fails the request now; anything else means the
  // bot has it, which holds the auto-accept while its own queue takes.
  private noteXdccBotSpoke(nick: string, text: string): void {
    const waiting: number[] = [];
    const answered: number[] = [];
    for (const [id, w] of this.xdccWaiting) {
      if (!this.sameDccPeer(w.bot, nick)) continue;
      (w.acked ? answered : waiting).push(id);
    }
    if (waiting.length + answered.length === 0) return;
    if (isXdccRefusal(text)) {
      // A refusal can come after the bot took the request (its queue let it
      // go, or it is leaving), so answered requests count here too; the oldest
      // sent goes, whatever order the clocks were set in.
      waiting.push(...answered);
      const sentAt = (id: number) => {
        const r = getDccTransfer(this.network.user_id, id);
        return `${r?.requested_at ?? r?.created_at ?? ''}|${String(id).padStart(12, '0')}`;
      };
      waiting.sort((x, y) => sentAt(x).localeCompare(sentAt(y)));
      // A bot answers in the order it was asked, so it is the oldest request
      // still waiting that it refused (a typed one can be out beside the
      // queue's). The bot said no: no automatic retry; Retry is the user's.
      waiting.splice(1);
      // Matching control characters is the point: a bot's colours and bolds.
      const reason = text
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f]/g, '')
        .trim()
        .slice(0, 200);
      for (const id of waiting) {
        this.stopWaitingForXdccBot(id);
        this.xdccNoRetry.add(id);
        updateDccTransferState(id, 'failed', `${nick}: ${reason}`);
        this.publishDcc(id);
      }
      return;
    }
    if (waiting.length === 0) return;
    // By the rows waiting, which sameDccPeer matched under the network's
    // casemapping: `{bot}` answering a request to `[Bot]` is the same bot.
    for (const id of ackXdccRequests(this.network.user_id, waiting)) {
      const row = getDccTransfer(this.network.user_id, id);
      if (row) this.armXdccTimer(row);
      this.publishDcc(id);
    }
  }

  // The IRC socket closed. A request still out goes back to the queue, at the
  // front, for the reconnect: the bot dropped it when we left.
  private requeueXdccOnDisconnect(): void {
    for (const id of this.xdccWaiting.keys()) this.stopWaitingForXdccBot(id);
    for (const id of requeueXdccRequests(this.network.user_id, this.network.id)) {
      this.publishDcc(id);
    }
  }

  // We're ending the queue's connection ourselves (a dispose, which Reconnect
  // runs through, or a Disconnect): everything of the queue's that ends from
  // here on goes back to the front with its try unspent (settleXdcc). A
  // request out goes back now; a pack waiting on the bot's resume ACCEPT is
  // ended here rather than left stalled.
  private interruptXdcc(): void {
    // Our clocks stop either way: this connection is going.
    for (const id of this.xdccWaiting.keys()) this.stopWaitingForXdccBot(id);
    // A detach or takeover: the engine kept the IRC socket for another process,
    // which owns these rows now. Leave them be.
    if (this.engineSocketAlive) return;
    this.xdccInterrupted = true;
    for (const id of requeueXdccRequests(this.network.user_id, this.network.id)) {
      this.publishDcc(id);
    }
    for (const [key, pending] of this.dccPendingResume) {
      const row = getDccTransfer(this.network.user_id, pending.transferId);
      if (row?.pack == null) continue;
      if (pending.timer) clearTimeout(pending.timer);
      this.dccPendingResume.delete(key);
      markDccFailed(pending.transferId, pending.startOffset, 'interrupted by a reconnect');
      this.publishDcc(pending.transferId);
    }
  }

  // A queued pack's row reached an end. A failure is retried once, at the
  // back of its bot's queue; an interruption of ours goes back to the front.
  // Then the next pack can go.
  private settleXdcc(row: DccTransferRow): void {
    if (DCC_ACTIVE_STATES.has(row.state) || row.state === 'pending_approval') return;
    const retryable = !this.xdccNoRetry.delete(row.id);
    if (row.pack == null || row.direction !== 'recv' || row.network_id == null) return;
    if (this.xdccSettled.has(row.id)) return;
    this.xdccSettled.add(row.id);
    // Only a burst of publishes of one row needs remembering; keep the last
    // few hundred.
    if (this.xdccSettled.size > 500) {
      this.xdccSettled.delete(this.xdccSettled.values().next().value!);
    }
    this.stopWaitingForXdccBot(row.id);
    if (this.xdccInterrupted && (row.state === 'failed' || row.state === 'cancelled')) {
      const back = requeueXdccPack(row, { front: true, attempt: row.attempt });
      if (back != null) this.publishDcc(back);
      return;
    }
    if (row.state === 'failed' && row.attempt < 2 && retryable) {
      const retry = requeueXdccPack(row, { front: false, attempt: 2 });
      if (retry != null) {
        this.publishDcc(retry);
        this.dccLine(
          row.peer_nick,
          `XDCC: #${row.pack} failed (${row.error || 'unknown error'}), so it goes to the end of the queue for one more try`,
        );
      }
    }
    if (!xdccQueueOpen(this.network.user_id, this.network.id, row.peer_nick)) {
      this.dccLine(row.peer_nick, `XDCC: nothing left in the queue for ${row.peer_nick}`);
    }
    setImmediate(() => this.pumpXdcc());
  }

  // A stored DCC status line in the peer's DM (#1085): what happened to a
  // transfer, kept with the conversation it belongs to. A line for a stranger
  // opens a DM with them, the way their PM would.
  //
  // ⚠ Never throws. It runs from socket and file callbacks, and a receive can
  // outlive its network (a Disconnect unmaps the connection, then the network
  // is deleted): the write then has no network to land in, and a throw there
  // would take the process down.
  private dccLine(nick: string, text: string): void {
    try {
      this.publish({ type: 'dcc', target: nick, nick, text });
    } catch (e) {
      console.warn('[dcc] status line not kept:', (e as Error)?.message || e);
    }
  }

  private publishDccCleared(ids: number[]): void {
    if (this.disposed || ids.length === 0) return;
    this.onUserFrame({ kind: 'dcc-transfers-cleared', ids });
  }

  // Route an inbound DCC SEND offer (#270): if it matches a request the user
  // armed, auto-accept and start the download; otherwise record it as
  // `pending_approval` for the (phase 2) Accept/Reject UI. Non-SEND subtypes
  // (CHAT/ACCEPT/RESUME) and malformed bodies surface the generic probe line so
  // the user still sees something arrived. Rate-limited upstream by the shared
  // CTCP per-peer limiter.
  private handleInboundDccRequest(
    nick: string,
    parsed: DccParse,
    event: Record<string, unknown>,
  ): void {
    if (parsed.kind === 'accept') {
      this.handleDccAccept(nick, parsed);
      return;
    }
    if (parsed.kind === 'chat') {
      this.handleInboundDccChat(nick, parsed, event);
      return;
    }
    if (parsed.kind === 'resume') {
      const offer = this.dccSendOfferForResume(nick, parsed);
      if (offer) this.handleDccResume(offer, parsed);
      else this.routeCtcpStatus(event, formatCtcpRequestLine(nick, 'DCC', null));
      return;
    }
    if (parsed.kind !== 'send') {
      this.routeCtcpStatus(event, formatCtcpRequestLine(nick, 'DCC', null));
      return;
    }
    const offer = parsed;
    if (offer.token !== null) {
      // ⚠⚠ Our own passive offer echoed back by echo-message: port 0, a token
      // we minted, and addressed to the peer we offered it to rather than to
      // us. Without this it would be recorded as an offer from ourselves. The
      // target, not the token alone: a token is 6 bits, so another peer's own
      // passive offer can carry one of ours.
      if (offer.passive && this.isOurPassiveDccSendEcho(offer.token, String(event.target ?? ''))) {
        return;
      }
      // The receiver answering our passive offer with where to connect.
      const ours = offer.passive ? undefined : this.passiveDccSendFor(nick, offer.token);
      if (ours) {
        // ⚠ The answer must be the same kind of DCC as the offer (#1157). A
        // plain SEND back to an SSEND means the peer's client doesn't do TLS
        // (or something between rewrote the offer), and a file the user asked
        // to send securely is not sent in the clear; the reverse would be a
        // listener expecting a handshake our sender never starts.
        if (offer.secure !== ours.secure) {
          const theirs = offer.secure ? 'a secure DCC SSEND' : 'a plain DCC SEND';
          const reason = `${nick} answered ${ours.secure ? 'the secure offer' : 'the offer'} with ${theirs}`;
          this.endDccSendOffer(ours, 'failed', reason);
          this.dccLine(ours.nick, `DCC: not sending "${ours.name}" — ${reason}`);
          return;
        }
        this.dialDccSend(ours, offer.host, offer.port);
        return;
      }
      const late = offer.passive ? undefined : this.lateDccSendReply(nick, offer.token);
      if (late) {
        this.dccLine(
          nick,
          `DCC: ${nick} answered the offer of "${late.name}" after it ended — send it again`,
        );
        return;
      }
    }
    const armed = findArmedRequest(this.network.user_id, this.network.id, nick);
    if (armed) {
      this.acceptDccOffer(armed.id, nick, offer);
      return;
    }
    // Unsolicited: nothing auto-lands. Record for the Accept/Reject UI, keeping
    // the offer's host/port so the user can accept (dial it) later.
    const id = insertDccTransfer(this.network.user_id, {
      network_id: this.network.id,
      peer_nick: nick,
      filename: offer.filename,
      advertised_size: offer.size,
      state: 'pending_approval',
      passive: offer.passive,
      token: offer.token,
      secure: offer.secure,
      peer_host: offer.host,
      peer_port: offer.port,
    });
    const unanswerable = offer.passive && !dccActiveListenAvailable();
    // In the sender's DM, kept (#1085): an offer from a stranger opens a DM with
    // them, as their PM would, and the line is still there when you come back.
    this.dccLine(
      nick,
      `DCC: ${formatDccOfferLine(nick, offer)}` +
        (unanswerable ? ', but this server has no listening port to take it on' : ''),
    );
    this.publishDcc(id);
  }

  // Accept an armed offer and stream it to disk via the receive engine. Active:
  // we dial the sender. Passive (#1145): the sender can't listen, so we do, and
  // answer with where to connect (listenForPassiveDcc).
  // DB progress writes + status lines are throttled so neither the single SQLite
  // connection nor the buffer gets hammered on a fast/large transfer.
  private acceptDccOffer(transferId: number, nick: string, offer: DccSend): void {
    // The parser refuses these now; a row recorded before it did can remain.
    if (offer.passive && offer.token === null) {
      this.refuseDccOffer(transferId, 'passive offer carries no token');
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: can't take "${offer.filename}" from ${nick}: the offer is malformed`,
      );
      return;
    }
    if (offer.passive && !dccActiveListenAvailable()) {
      this.refuseDccOffer(transferId, 'this server has no listening port configured');
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: can't take "${offer.filename}" from ${nick}: they can't listen, and this server has ` +
          'no public address and listening port range configured ' +
          '(LURKER_DCC_EXTERNAL_HOST, LURKER_DCC_LISTEN_PORT_MIN/_MAX)',
      );
      return;
    }
    // SSRF guard: the host is attacker-controlled and the cell dials it directly,
    // so refuse loopback/link-local/private/reserved addresses (a self-hoster can
    // opt back in for a LAN bot via LURKER_DCC_ALLOW_PRIVATE_HOSTS). A passive
    // offer's address is a placeholder nobody dials.
    if (!offer.passive && !dccAllowPrivateHosts() && isBlockedDccHost(offer.host)) {
      this.refuseDccOffer(transferId, `blocked address ${offer.host}`);
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: refusing "${offer.filename}" — sender address ${offer.host} is private/reserved`,
      );
      return;
    }
    // Require a real advertised size (so the receiver can bound the write) and
    // honor an operator per-file cap.
    if (offer.size <= 0) {
      this.refuseDccOffer(transferId, 'offer has no advertised size');
      this.publishDcc(transferId);
      this.dccLine(nick, `DCC: refusing "${offer.filename}" — no advertised file size`);
      return;
    }
    const cap = dccMaxFileBytes();
    if (cap > 0 && offer.size > cap) {
      this.refuseDccOffer(transferId, `exceeds ${formatBytes(cap)} limit`);
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: refusing "${offer.filename}" (${formatBytes(offer.size)}) — over the ${formatBytes(cap)} limit`,
      );
      return;
    }
    // Resume only continues OUR OWN tracked incomplete transfer of this file (a
    // prior failed/stalled/receiving row whose partial is still on disk and
    // shorter than the offer) — never an arbitrary same-named leftover, which
    // could otherwise get this bot's bytes appended onto an unrelated prefix.
    // A 'receiving' row nothing holds is a resume still waiting on the bot's
    // ACCEPT, which a new offer takes over; one a receiver or a passive listen
    // holds is being written right now, and is left alone (#1127).
    let destPath: string;
    let startOffset = 0;
    const username = findUserById(this.network.user_id)?.username || 'user';
    const found = findResumableTransfer(this.network.user_id, this.network.id, offer.filename);
    const prior =
      found && (this.dccReceivers.has(found.id) || this.dccPassiveListens.has(found.id))
        ? undefined
        : found;
    const partialSize =
      prior?.destination_path && fs.existsSync(prior.destination_path)
        ? fs.statSync(prior.destination_path).size
        : 0;
    if (prior?.destination_path && partialSize > 0 && partialSize < offer.size) {
      destPath = prior.destination_path;
      startOffset = partialSize;
    } else {
      try {
        destPath = resolveDccDestination(username, offer.filename, (p) =>
          dccPathClaimed(this.network.user_id, p),
        );
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        this.refuseDccOffer(transferId, reason);
        this.publishDcc(transferId);
        this.dccLine(nick, `DCC: cannot start "${offer.filename}" — ${reason}`);
        return;
      }
    }
    // Disk check is on the REMAINING bytes (a resume only fetches size - partial);
    // the receiver also caps writes at the advertised size, so it's the ceiling.
    if (!hasFreeSpaceFor(path.dirname(destPath), offer.size - startOffset)) {
      this.refuseDccOffer(transferId, 'insufficient disk space');
      this.publishDcc(transferId);
      this.dccLine(
        nick,
        `DCC: refusing "${offer.filename}" (${formatBytes(offer.size)}) — not enough free disk space`,
      );
      return;
    }
    // The admin's per-user limit (#1125): what the user's other transfers have
    // on disk or will still write, plus this whole file. A resume's earlier row
    // is left out, because its partial is part of this file.
    const limit = getDccStorageLimit(this.network.user_id);
    if (limit !== null) {
      const exclude = startOffset > 0 && prior ? [transferId, prior.id] : [transferId];
      const used = dccUsageBytes(this.network.user_id, exclude).committed;
      if (used + offer.size > limit) {
        const numbers = `${formatBytes(used)} of ${formatBytes(limit)} used`;
        this.refuseDccOffer(transferId, `over your DCC storage limit (${numbers})`);
        this.publishDcc(transferId);
        this.dccLine(
          nick,
          `DCC: refusing "${offer.filename}" (${formatBytes(offer.size)}) — over your storage limit (${numbers})`,
        );
        return;
      }
    }
    const expectedCrc = parseCrcFromFilename(offer.filename);
    const released = markDccReceiving(transferId, {
      filename: offer.filename,
      advertised_size: offer.size,
      destination_path: destPath,
      passive: offer.passive,
      token: offer.token,
      secure: offer.secure,
      crc_expected: expectedCrc,
      received_bytes: startOffset,
    });
    this.publishDcc(transferId);
    // A resume took over the earlier row's file: that row loses Download and
    // Delete in every open view, not just after a reload.
    for (const id of released) this.publishDcc(id);
    if (startOffset > 0) {
      // A partial exists — ask the bot to resume from there and wait for its
      // DCC ACCEPT before connecting (handleDccAccept starts the receiver).
      this.dccLine(
        nick,
        `DCC: resuming "${offer.filename}" from ${formatBytes(startOffset)} / ${formatBytes(offer.size)}…`,
      );
      this.requestDccResume(transferId, nick, offer, destPath, startOffset);
    } else if (offer.passive) {
      this.listenForPassiveDcc(transferId, nick, offer, destPath, 0);
    } else {
      this.dccLine(
        nick,
        `DCC: downloading "${offer.filename}" (${formatBytes(offer.size)}) from ${nick}…`,
      );
      this.startDccReceiver(transferId, nick, offer, destPath, 0, expectedCrc);
    }
  }

  // An offer we won't take, for a reason that would hold for the same offer
  // again (too big, over the limit, a blocked address): a queued pack that
  // ends this way isn't retried (#1085).
  private refuseDccOffer(transferId: number, error: string): void {
    this.xdccNoRetry.add(transferId);
    updateDccTransferState(transferId, 'failed', error);
  }

  private dccResumeKey(nick: string, filename: string): string {
    // Fold case on both halves: a bot may echo the filename in different case in
    // its DCC ACCEPT than the SEND offer used, and the ACCEPT lookup must match.
    return `${nick.toLowerCase()}|${filename.toLowerCase()}`;
  }

  // Send DCC RESUME for a partial and arm a timeout; the receiver isn't started
  // until the sender's DCC ACCEPT arrives (handleDccAccept).
  private requestDccResume(
    transferId: number,
    nick: string,
    offer: DccSend,
    destPath: string,
    startOffset: number,
  ): void {
    const key = this.dccResumeKey(nick, offer.filename);
    const prior = this.dccPendingResume.get(key);
    if (prior) {
      // A newer resume for the same file supersedes the prior one — leave its row
      // resumable (stalled) rather than orphaning it forever in 'receiving'.
      if (prior.timer) clearTimeout(prior.timer);
      updateDccTransferState(prior.transferId, 'stalled', 'superseded by a newer resume');
    }
    const notAccepted = () => {
      this.dccPendingResume.delete(key);
      markDccFailed(transferId, startOffset, 'resume not accepted by sender');
      this.dccLine(nick, `DCC: "${offer.filename}" — sender did not accept resume`);
      this.publishDcc(transferId);
    };
    // No clock until the RESUME has gone (#1149): a wait behind a backlog is
    // not the sender's.
    const pending: PendingResume = { transferId, nick, offer, destPath, startOffset, timer: null };
    this.dccPendingResume.set(key, pending);
    // For a passive offer, before we answer it: HexDroid waits only 100 ms
    // after our answer for a resume (IrcViewModel.kt:10704).
    this.writeCtcp(
      nick,
      'DCC',
      buildDccResume(offer.filename, offer.port, startOffset, offer.passive ? offer.token : null),
      {
        live: () => this.dccPendingResume.get(key) === pending,
        // The sender's 15 s run from when the RESUME has gone (#1149).
        onSent: () => {
          if (this.dccPendingResume.get(key) !== pending) return;
          pending.timer = setTimeout(notAccepted, 15_000);
        },
        onDropped: () => {
          if (this.dccPendingResume.get(key) !== pending) return;
          this.dccPendingResume.delete(key);
          markDccFailed(transferId, startOffset, 'connection dropped before the resume was sent');
          this.dccLine(
            nick,
            `DCC: "${offer.filename}" — connection dropped before RESUME was sent`,
          );
          this.publishDcc(transferId);
        },
      },
    );
  }

  // The resume of ours an ACCEPT answers. For a passive offer, by its token
  // whatever the name, which is what HexChat and KVIrc go by too; otherwise by
  // nick and name.
  private pendingResumeFor(nick: string, accept: DccAccept) {
    if (accept.token !== null) {
      const byToken = [...this.dccPendingResume].filter(
        ([, p]) =>
          p.offer.passive && p.offer.token === accept.token && this.sameDccPeer(p.nick, nick),
      );
      // Two of one peer's offers can share a token (irssi's are 6 bits), and
      // then the name decides.
      const hit =
        byToken.length === 1
          ? byToken[0]
          : byToken.find(([key]) => key === this.dccResumeKey(nick, accept.filename));
      if (hit) return { key: hit[0], pending: hit[1] };
    }
    const key = this.dccResumeKey(nick, accept.filename);
    const pending = this.dccPendingResume.get(key);
    // A passive one only by its token.
    return pending && !pending.offer.passive ? { key, pending } : undefined;
  }

  // Whether an inbound DCC request reaches the DCC handlers, by the grant for
  // what it is (#1080): a chat offer needs the chat grant, a file offer the
  // receive grant. Refused, it falls through to the generic "requested CTCP
  // DCC" line, as it did before the account had DCC at all. A reply to
  // something we started gets past a grant revoked since — the bot's SEND for
  // an XDCC request we armed, its ACCEPT for a resume we asked for, a peer's
  // answer to our passive chat offer — because revoking stops what starts
  // next, and what we already started finishes.
  private dccRequestAllowed(nick: string, parsed: DccParse): boolean {
    const userId = this.network.user_id;
    switch (parsed.kind) {
      case 'chat':
        return dccChatEnabledForUser(userId) || this.answersOurPassiveChat(nick, parsed);
      case 'send':
        return (
          dccReceiveEnabledForUser(userId) ||
          findArmedRequest(userId, this.network.id, nick) !== undefined ||
          (!parsed.passive &&
            (this.passiveDccSendFor(nick, parsed.token) !== undefined ||
              this.lateDccSendReply(nick, parsed.token) !== undefined))
        );
      case 'resume':
        // A reply to an offer we made gets past a revoked grant; anything else
        // is shown as the generic line, as for the default below.
        return (
          this.dccSendOfferForResume(nick, parsed) !== undefined ||
          dccChatEnabledForUser(userId) ||
          dccReceiveEnabledForUser(userId) ||
          dccSendEnabledForUser(userId)
        );
      case 'accept':
        return (
          dccReceiveEnabledForUser(userId) || this.pendingResumeFor(nick, parsed) !== undefined
        );
      default:
        // Malformed or a subtype we never act on: shown as the generic line
        // either way, through the DCC path when the account has any part of it.
        return (
          dccChatEnabledForUser(userId) ||
          dccReceiveEnabledForUser(userId) ||
          dccSendEnabledForUser(userId)
        );
    }
  }

  // Whether the user's ignores cover CTCP from this sender (#430): what Lurker
  // would send them on its own (the answer to a CTCP request, an E2E
  // handshake), and the line saying they asked. A rule at CTCPS or ALL does, as
  // irssi's CTCPS level stops its replies, and `-except` lifts it like any
  // other. Without this an ignored nick still drew a NOTICE with our client
  // version and clock, and a line in the server buffer, for every CTCP it cared
  // to send: rate-limited, which is not the same as ignored.
  //
  // Judged where it was sent: a channel rule covers a CTCP to that channel
  // (to its ops included, `@#chan`), and one sent to us is judged as their DM.
  // `event` is irc-framework's, or the raw line's own fields (`params`) where
  // the raw listener asks; `sentTo` overrides both for a handshake, which comes
  // to our nick and names its channel inside.
  private ctcpSenderIgnored(
    nick: string,
    event: Record<string, unknown>,
    sentTo?: string,
  ): boolean {
    const params = Array.isArray(event.params) ? (event.params as unknown[]) : [];
    const to = sentTo ?? String(event.target ?? params[0] ?? '');
    // Without the CTCP framing a raw line still wears.
    let text = String(event.message ?? params[1] ?? '');
    if (text.startsWith('\x01')) text = text.slice(1);
    if (text.endsWith('\x01')) text = text.slice(0, -1);
    // The innermost reading: `+#room` is #room's voiced, and one verdict has
    // to stand for it. Any reading would let a rule for the unlikely channel
    // `+#room` override an -except written for #room.
    const channel = channelReadings(to).at(-1);
    return this.ignoreHides(nick, event, {
      target: channel ?? nick,
      text,
      type: 'ctcp-request',
      isDm: !channel,
    });
  }

  // The user's ignore verdict for something from `nick` that is no stored row.
  private ignoreHides(
    nick: string,
    event: Record<string, unknown>,
    as: { target: string; text: string; type: string; isDm: boolean },
  ): boolean {
    try {
      return evaluateIgnores(
        ignoreRulesService.getCompiled(this.network.user_id, this.network.id),
        { nick, userhost: buildUserhost(event), ...as },
      ).hide;
    } catch (e) {
      console.warn('[irc] ignore check failed:', (e as Error)?.message || e);
      return false;
    }
  }

  // Whether an ignore hides this sender's DCC request. Judged as the DM it
  // would have been (the request's own text, in their DM), the way a reaction
  // or a caller-ID knock is: a rule that hides their DMs covers it, and one
  // scoped to a channel never does.
  private dccSenderIgnored(nick: string, event: Record<string, unknown>): boolean {
    try {
      return evaluateIgnores(
        ignoreRulesService.getCompiled(this.network.user_id, this.network.id),
        {
          nick,
          userhost: buildUserhost(event),
          target: nick,
          text: String(event.message ?? ''),
          type: 'message',
          isDm: true,
        },
      ).hide;
    } catch (e) {
      console.warn('[dcc] ignore check failed:', (e as Error)?.message || e);
      return false;
    }
  }

  // Whether a DCC request answers one we made: a RESUME of our offer, the
  // receiver's reply to our passive offer (or a late one to an ended offer),
  // the sender's ACCEPT of our RESUME, a peer's reply to our passive chat.
  private answersOurDcc(nick: string, parsed: DccParse): boolean {
    switch (parsed.kind) {
      case 'resume':
        return this.dccSendOfferForResume(nick, parsed) !== undefined;
      case 'send':
        return (
          !parsed.passive &&
          (this.passiveDccSendFor(nick, parsed.token) !== undefined ||
            this.lateDccSendReply(nick, parsed.token) !== undefined)
        );
      case 'accept':
        return this.pendingResumeFor(nick, parsed) !== undefined;
      case 'chat':
        return this.answersOurPassiveChat(nick, parsed);
      default:
        return false;
    }
  }

  // The sender accepted our resume: start receiving (appending) from our partial.
  private handleDccAccept(nick: string, accept: DccAccept): void {
    const found = this.pendingResumeFor(nick, accept);
    if (!found) return; // unsolicited / stale ACCEPT
    const { key, pending } = found;
    // Confirm the ACCEPT is for our pending offer (the port it echoes must match)
    // BEFORE consuming the pending entry — a stray/mismatched ACCEPT must not clear
    // the timer or fail a still-valid pending resume.
    if (accept.port !== pending.offer.port) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.dccPendingResume.delete(key);
    // We asked to resume from exactly our partial's size; the sender must echo it.
    // Any other position (a buggy or malicious ACCEPT) would mean appending at the
    // wrong offset — and the position is attacker-controlled — so refuse it rather
    // than truncate/extend the file to match.
    if (accept.position !== pending.startOffset) {
      markDccFailed(
        pending.transferId,
        pending.startOffset,
        `sender accepted an unexpected resume position (${accept.position})`,
      );
      this.dccLine(nick, `DCC: "${accept.filename}" — sender accepted a bad resume position`);
      this.publishDcc(pending.transferId);
      return;
    }
    if (pending.offer.passive) {
      this.listenForPassiveDcc(
        pending.transferId,
        pending.nick,
        pending.offer,
        pending.destPath,
        pending.startOffset,
      );
      return;
    }
    this.startDccReceiver(
      pending.transferId,
      pending.nick,
      pending.offer,
      pending.destPath,
      pending.startOffset,
      parseCrcFromFilename(pending.offer.filename),
    );
  }

  // Answer a passive offer (#1145): listen, tell the sender where, and take the
  // file over the connection they make. One connection, from wherever: the
  // offer's address is a placeholder (irssi's 1.1.1.1, HexChat's 199) or the
  // sender's LAN address, so there is nothing to check the peer against.
  private listenForPassiveDcc(
    transferId: number,
    nick: string,
    offer: DccSend,
    destPath: string,
    startOffset: number,
  ): void {
    // Held from before the port binds, so a cancel or teardown meanwhile finds
    // it (endPassiveDccListen); whatever ended it removed it.
    const entry: { handle: DccListenHandle | null; startOffset: number } = {
      handle: null,
      startOffset,
    };
    this.dccPassiveListens.set(transferId, entry);
    const ours = (): boolean => this.dccPassiveListens.get(transferId) === entry;
    const fail = (reason: string, line: string): void => {
      this.dccPassiveListens.delete(transferId);
      markDccFailed(transferId, startOffset, reason);
      this.publishDcc(transferId);
      this.dccLine(nick, line);
    };
    // The wait for the sender starts when our answer has gone (#1149). An SSEND
    // is taken over TLS, with us as its server (#1157).
    openDccListener({ timeoutMs: null, secure: offer.secure }).then(
      (handle) => {
        if (!ours()) {
          handle.close();
          return;
        }
        // The answer rides the IRC link, which drops a write silently during
        // a reconnect (see dccCanSendOffer).
        if (this.state !== 'connected') {
          handle.close();
          fail(
            'the network disconnected',
            `DCC: couldn't answer ${nick}'s offer of "${offer.filename}": not connected`,
          );
          return;
        }
        const host = dccExternalHost();
        const body =
          host && offer.token !== null
            ? buildDccSendReply(
                offer.filename,
                host,
                handle.port,
                offer.size,
                offer.token,
                offer.secure,
              )
            : null;
        if (!body) {
          handle.close();
          const reason = 'LURKER_DCC_EXTERNAL_HOST is not a usable address';
          fail(reason, `DCC: couldn't answer ${nick}'s offer of "${offer.filename}": ${reason}`);
          return;
        }
        entry.handle = handle;
        this.writeCtcp(nick, 'DCC', body, {
          live: ours,
          onSent: () => {
            if (ours()) handle.armTimeout(PASSIVE_DCC_RECEIVE_WAIT_MS);
          },
          onDropped: () => {
            if (!ours()) return;
            fail(
              'the connection dropped',
              `DCC: couldn't answer ${nick}'s offer of "${offer.filename}": the connection dropped`,
            );
            handle.close();
          },
        });
        this.dccLine(
          nick,
          `DCC: accepted "${offer.filename}" (${formatBytes(offer.size)}) from ${nick}, ` +
            'waiting for them to connect…',
        );
        handle.accepted.then(
          (socket) => {
            if (!ours()) {
              socket.destroy();
              return;
            }
            this.dccPassiveListens.delete(transferId);
            this.startDccReceiver(
              transferId,
              nick,
              offer,
              destPath,
              startOffset,
              parseCrcFromFilename(offer.filename),
              socket,
            );
          },
          (err: unknown) => {
            // Gone already means it was closed on purpose (a cancel, teardown).
            if (!ours() || err instanceof DccListenerClosedError) return;
            if (err instanceof DccListenerTimeoutError) {
              fail(
                `${nick} never connected`,
                `DCC: ${nick} never connected to send "${offer.filename}"; their offer may have expired`,
              );
              return;
            }
            // The sender connected and the TLS handshake failed (#1157): the
            // one thing worth telling, since "never connected" is the opposite.
            const why = err instanceof Error ? err.message : String(err);
            fail(
              `${nick} connected, but ${why}`,
              `DCC: ${nick} connected to send "${offer.filename}", but ${why}`,
            );
          },
        );
      },
      (err: unknown) => {
        if (!ours()) return;
        const reason = `couldn't open a DCC listening port: ${err instanceof Error ? err.message : err}`;
        fail(reason, `DCC: can't take "${offer.filename}" from ${nick}: ${reason}`);
      },
    );
  }

  // Build + start the receive engine for a transfer (fresh: startOffset 0;
  // resume: startOffset > 0, appending). Wires throttled progress, completion
  // (with CRC verdict), and failure back to the row + status buffer.
  private startDccReceiver(
    transferId: number,
    nick: string,
    offer: DccSend,
    destPath: string,
    startOffset: number,
    expectedCrc: string | null,
    socket?: net.Socket,
  ): void {
    const resumed = startOffset > 0;
    let lastDbAt = 0;
    const receiver = new DccReceiver({
      host: offer.host,
      port: offer.port,
      socket,
      secure: offer.secure,
      size: offer.size,
      destPath,
      startOffset,
      onProgress: (received) => {
        const now = Date.now();
        if (now - lastDbAt >= 3000) {
          lastDbAt = now;
          // Live progress to every open view, from the row the write returns.
          // Progress is not a line in the log (#1085): the status bar and
          // Files show it.
          const row = updateDccReceivedBytes(this.network.user_id, transferId, received);
          if (row) this.publishDccRow(row);
        }
      },
      onDone: (received, crc) => {
        this.dccReceivers.delete(transferId);
        if (!resumed || expectedCrc == null) {
          const actual = resumed ? null : crc32Hex(crc);
          this.finishDccReceive(transferId, nick, offer, received, expectedCrc, actual);
          return;
        }
        // A resume only hashed what it appended. The whole file is on disk now,
        // so read it back and check it against the name's CRC32 (#1082); the
        // bot's queue waits on 'verifying' as on any pack still out.
        updateDccTransferState(transferId, 'verifying');
        this.publishDcc(transferId);
        crc32OfFile(destPath)
          .then(
            (whole) => crc32Hex(whole),
            () => null,
          )
          .then((actual) => {
            // Cancelled meanwhile, or the row cleared: leave it be.
            if (getDccTransfer(this.network.user_id, transferId)?.state !== 'verifying') return;
            this.finishDccReceive(transferId, nick, offer, received, expectedCrc, actual);
          });
      },
      onError: (err, received) => {
        this.dccReceivers.delete(transferId);
        // We ended the connection under a queued pack (#1085): it is an
        // interruption, which puts it back in its queue, not the user's cancel.
        if (
          this.xdccInterrupted &&
          getDccTransfer(this.network.user_id, transferId)?.pack != null
        ) {
          markDccFailed(transferId, received, 'interrupted by a reconnect');
          this.publishDcc(transferId);
          return;
        }
        // A user-initiated cancel surfaces as a distinct 'cancelled' state, not a
        // failure (cancel() settles with this exact message).
        if (err.message === 'cancelled') {
          // The receiver's own count, not the last checkpoint (#1125).
          markDccCancelled(transferId, received);
          this.dccLine(nick, `DCC: cancelled "${offer.filename}"`);
        } else {
          markDccFailed(transferId, received, err.message);
          this.dccLine(nick, `DCC: failed "${offer.filename}" — ${err.message}`);
        }
        this.publishDcc(transferId);
      },
    });
    this.dccReceivers.set(transferId, receiver);
    receiver.start();
  }

  // A receive's end: how its bytes checked out against the filename CRC32, the
  // row and the kept file, and the line in the DM. `actual` is the whole file's
  // CRC32, or null when a resumed file couldn't be read back.
  private finishDccReceive(
    transferId: number,
    nick: string,
    offer: DccSend,
    received: number,
    expectedCrc: string | null,
    actual: string | null,
  ): void {
    const status: DccCrcStatus =
      expectedCrc == null
        ? 'absent'
        : actual == null
          ? 'unverified'
          : actual === expectedCrc
            ? 'ok'
            : 'mismatch';
    const kept = markDccCompleted(transferId, received, actual, status);
    const badge =
      status === 'ok'
        ? ' ✓ CRC verified'
        : status === 'mismatch'
          ? ` ⚠ CRC MISMATCH (got ${actual}, expected ${expectedCrc})`
          : status === 'unverified'
            ? ' (resumed — size verified)'
            : '';
    this.dccLine(
      nick,
      `DCC: received "${offer.filename}" (${formatBytes(received)}) from ${nick}${badge}`,
    );
    this.publishDcc(transferId);
    if (kept) this.publishDccFile(kept);
  }

  // Push a transfer row to ALL the user's clients (user-scoped, not buffer-scoped)
  // so the DCC window updates live, as a { kind: 'dcc-transfer' } frame.
  private publishDcc(transferId: number): void {
    const transfer = getDccTransfer(this.network.user_id, transferId);
    if (transfer) this.publishDccRow(transfer);
  }

  private publishDccRow(transfer: DccTransferRow): void {
    // Every end of a transfer passes through here, which makes it the one
    // place a queued pack's end moves its bot's queue on (#1085).
    this.settleXdcc(transfer);
    if (this.disposed) return;
    this.onUserFrame({ kind: 'dcc-transfer', transfer });
  }

  // A file the account now keeps (#1133), for the Files view.
  private publishDccFile(file: DccFile): void {
    if (this.disposed) return;
    this.onUserFrame({ kind: 'dcc-file', file });
  }

  // Accept a previously-recorded unsolicited offer (pending_approval): rebuild the
  // offer from the stored row and run the normal accept path. The offer may be
  // stale (the bot stopped listening) — that surfaces as a connect failure.
  acceptPendingDcc(row: DccTransferRow): void {
    if (this.disposed) return;
    // ⚠⚠ Gated HERE as well as at the offer, because a pending row outlives the
    // setting that let it in: an offer recorded while the network was direct is
    // still sitting in the DCC window after the user configures a proxy and
    // reconnects, and accepting it dials the peer with a bare net.connect —
    // leaking exactly the address the proxy exists to hide. The offer-side gate
    // stops new ones; this stops the backlog.
    if (this.dccBlockedByProxy()) {
      updateDccTransferState(
        row.id,
        'failed',
        'this network goes through a proxy — a direct file transfer would reveal this server’s address',
      );
      this.publishDcc(row.id);
      return;
    }
    // Only an unsolicited offer still awaiting a decision can be accepted; a row
    // that already moved on (receiving/terminal) is a no-op.
    if (row.state !== 'pending_approval') return;
    // A pending row recorded before the peer_host/peer_port columns existed (or
    // whose address didn't decode) can't be dialed. Fail it VISIBLY rather than
    // silently no-op — otherwise the API returns 200 and the UI shows the Accept
    // doing nothing, with the row stuck pending forever.
    if (row.peer_host == null || row.peer_port == null) {
      updateDccTransferState(row.id, 'failed', 'offer is missing its address — cannot reconnect');
      this.publishDcc(row.id);
      return;
    }
    if (
      row.passive === 1 &&
      Date.now() - Date.parse(row.created_at) > PASSIVE_DCC_OFFER_MAX_AGE_MS
    ) {
      updateDccTransferState(row.id, 'failed', 'the offer expired, so ask them to send it again');
      this.publishDcc(row.id);
      return;
    }
    this.acceptDccOffer(row.id, row.peer_nick, {
      kind: 'send',
      filename: row.filename,
      host: row.peer_host,
      port: row.peer_port,
      size: row.advertised_size,
      token: row.token,
      passive: row.passive === 1,
      secure: row.secure === 1,
    });
  }

  // Reject a pending offer (no download). Guarded to the offer states so a late
  // /dcc reject can't clobber a row that already completed/failed/cancelled.
  rejectDcc(transferId: number): void {
    const row = getDccTransfer(this.network.user_id, transferId);
    if (!row || (row.state !== 'pending_approval' && row.state !== 'requested')) return;
    updateDccTransferState(transferId, 'rejected');
    this.publishDcc(transferId);
  }

  // Cancel a transfer: abort the live receiver if one is running (its onError
  // marks 'cancelled'), otherwise flip a still-active row to 'cancelled'.
  cancelDcc(transferId: number): void {
    // A queued pack (#1085): one still waiting just leaves the queue; one out
    // or downloading also tells its bot, so the bot's slot goes to someone
    // else. XDCC REMOVE takes back a request (iroffer drops everything of
    // ours it queued, and only one is ever out); XDCC CANCEL ends a send
    // (xdccJS, xget).
    const xdcc = getDccTransfer(this.network.user_id, transferId);
    if (xdcc?.pack != null && xdcc.direction === 'recv') {
      if (xdcc.state === 'queued') {
        if (deleteQueuedXdcc(this.network.user_id, transferId)) {
          this.publishDccCleared([transferId]);
        }
        return;
      }
      if (this.state === 'connected') {
        if (xdcc.state === 'requested') {
          this.writeLine('PRIVMSG', xdcc.peer_nick, 'XDCC REMOVE', null);
          // The bot drops every request of ours it holds, not just this one:
          // any other out to it (a typed one beside the queue's) ends too.
          for (const other of listXdccQueue(this.network.user_id, this.network.id)) {
            if (
              other.id === transferId ||
              other.state !== 'requested' ||
              !this.sameDccPeer(other.peer_nick, xdcc.peer_nick)
            ) {
              continue;
            }
            this.stopWaitingForXdccBot(other.id);
            this.xdccSettled.add(other.id);
            updateDccTransferState(
              other.id,
              'cancelled',
              'removed from the bot queue with the others',
            );
            this.publishDcc(other.id);
          }
        } else if (xdcc.state === 'connecting' || xdcc.state === 'receiving') {
          this.writeLine('PRIVMSG', xdcc.peer_nick, 'XDCC CANCEL', null);
        }
      }
    }
    const receiver = this.dccReceivers.get(transferId);
    if (receiver) {
      receiver.cancel();
      return; // onError → 'cancelled' + publishDcc
    }
    const sender = this.dccSenders.get(transferId);
    if (sender) {
      sender.cancel();
      return; // onError → 'cancelled' + publishDcc
    }
    if (this.endPassiveDccListen(transferId)) return;
    const offer = this.dccSendOffers.get(transferId);
    if (offer) {
      this.endDccSendOffer(offer, 'cancelled');
      this.dccLine(offer.nick, `DCC: withdrew the offer of "${offer.name}" to ${offer.nick}`);
      return;
    }
    // No live receiver yet — but the transfer may be in the RESUME wait window
    // (requestDccResume armed a timer and a pending entry, with the receiver only
    // starting on the bot's DCC ACCEPT). Tear that down, or the timer would fire
    // markDccFailed over our 'cancelled', or a late ACCEPT would start the
    // download after the user cancelled it.
    this.clearPendingResume(transferId);
    const row = getDccTransfer(this.network.user_id, transferId);
    if (!row || !DCC_ACTIVE_STATES.has(row.state)) return; // don't clobber a terminal row
    // No receiver (a resume still waiting, or a row a restart left behind): the
    // file on disk is the truth, not the last checkpoint (#1125).
    markDccCancelled(transferId, dccFileBytes(row.destination_path));
    this.publishDcc(transferId);
  }

  // Drop any armed DCC RESUME wait for this transfer (clear its timeout + pending
  // entry). The map is keyed by nick|filename, so find the entry by transferId.
  private clearPendingResume(transferId: number): void {
    for (const [key, pending] of this.dccPendingResume) {
      if (pending.transferId !== transferId) continue;
      if (pending.timer) clearTimeout(pending.timer);
      this.dccPendingResume.delete(key);
      return;
    }
  }

  // --- DCC SEND (#1086) ------------------------------------------------------
  //
  // Offering one of the account's DCC files (#1133) to a peer. Active by
  // default: we listen on a port from the configured range and offer
  // `DCC SEND <file> <addr> <port> <size>`. Passive (port 0 and a token; the
  // receiver listens and replies with where to connect) is `-passive`, or what
  // an offer falls back to when this server can't listen (#1154). A peer's RESUME is answered with ACCEPT,
  // and the send starts from there. An offer nobody takes expires after five
  // minutes, which ends the offer, not the file.

  /**
   * Offer `file` to `nick`. Returns the new transfer's id, or why it can't be
   * offered at all. What happens after (the peer connecting, declining, the
   * offer expiring) lands on the transfer row and as status lines.
   */
  offerDccSend(
    file: { id: number; path: string; name: string; size: number },
    nick: string,
    opts: { passive?: boolean; secure?: boolean } = {},
  ): { transferId: number } | { status: number; error: string } {
    // The offer rides the IRC link, which drops a write silently during a
    // reconnect (see dccCanSendOffer).
    if (this.disposed || this.state !== 'connected') {
      return { status: 409, error: 'network not connected' };
    }
    if (!isSinglePeerTarget(nick)) {
      return { status: 400, error: 'a DCC file goes to one person, not a channel or a list' };
    }
    if (this.dccBlockedByProxy()) {
      return { status: 409, error: "DCC does not go through this network's proxy" };
    }
    // Active whenever this server can listen, as every client takes that; when
    // it can't, passive is the one offer that can work, so it's made without
    // asking (#1154). The line in the DM says "(passive)". Chat stays opt-in:
    // far fewer clients answer a passive chat offer.
    const passive = opts.passive === true || !dccActiveListenAvailable();
    // Over TLS when asked (#1157): KVIrc's SSEND, which only KVIrc takes today.
    const secure = opts.secure === true;
    // As the download route judges it: a file removed or replaced by hand.
    // HexChat refuses an offer of size 0 (dcc.c:2649), and Quassel fails on one.
    if (file.size === 0) return { status: 400, error: 'an empty file cannot be sent over DCC' };
    const stat = fs.statSync(file.path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== file.size) {
      return { status: 410, error: 'file is no longer on the server' };
    }
    const token = passive ? this.mintDccToken() : null;
    if (token === -1) {
      return { status: 409, error: 'too many passive DCC offers are already pending' };
    }
    const wireName = dccWireFilename(file.name);
    const transferId = insertDccSend(this.network.user_id, {
      network_id: this.network.id,
      peer_nick: nick,
      file_id: file.id,
      filename: file.name,
      size: file.size,
      passive,
      token,
      secure,
    });
    // The offer's five minutes start when it has gone out (armDccSendExpiry).
    const offer: DccSendOffer = {
      transferId,
      nick,
      filePath: file.path,
      name: file.name,
      wireName,
      size: file.size,
      token,
      secure,
      listener: null,
      port: 0,
      resumeAt: 0,
      dial: null,
      timer: null,
    };
    this.dccSendOffers.set(transferId, offer);
    this.publishDcc(transferId);
    if (token !== null) {
      this.writeCtcp(nick, 'DCC', buildDccSendPassive(wireName, file.size, token, secure), {
        live: () => this.dccSendOffers.get(transferId) === offer,
        onSent: () => this.armDccSendExpiry(offer),
        onDropped: () => this.dropDccSendOffer(offer),
      });
      this.dccLine(
        nick,
        `DCC: offered "${file.name}" (${formatBytes(file.size)}) to ${nick} (passive${
          secure ? ', secure' : ''
        }) — waiting for them to answer…`,
      );
    } else {
      this.listenForDccSend(offer);
    }
    return { transferId };
  }

  // Bind a port for an active offer, then send it.
  private listenForDccSend(offer: DccSendOffer): void {
    // The listener outlasts the offer a little, so the offer's own timer is
    // what expires it and says so. An SSEND's port is a TLS server (#1157).
    openDccListener({ timeoutMs: null, secure: offer.secure }).then(
      (handle) => {
        if (this.dccSendOffers.get(offer.transferId) !== offer) {
          handle.close(); // withdrawn while the port was binding
          return;
        }
        // The link can drop while the port binds, and a CTCP written then is
        // silently lost (see dccCanSendOffer).
        if (this.state !== 'connected') {
          handle.close();
          this.endDccSendOffer(offer, 'failed', 'the network disconnected');
          this.dccLine(offer.nick, `DCC: couldn't offer "${offer.name}" — not connected`);
          return;
        }
        const host = dccExternalHost();
        const body = host
          ? buildDccSend(offer.wireName, host, handle.port, offer.size, offer.secure)
          : null;
        if (!body) {
          handle.close();
          const reason = 'LURKER_DCC_EXTERNAL_HOST is not a usable address';
          this.endDccSendOffer(offer, 'failed', reason);
          this.dccLine(offer.nick, `DCC: couldn't offer "${offer.name}" — ${reason}`);
          return;
        }
        offer.listener = handle;
        offer.port = handle.port;
        this.writeCtcp(offer.nick, 'DCC', body, {
          live: () => this.dccSendOffers.get(offer.transferId) === offer,
          // The offer's five minutes, and the listener's, run from when the
          // offer has gone (#1149).
          onSent: () => {
            if (this.dccSendOffers.get(offer.transferId) !== offer) return;
            this.armDccSendExpiry(offer);
            handle.armTimeout(DCC_SEND_OFFER_TTL_MS + 10_000);
          },
          onDropped: () => this.dropDccSendOffer(offer),
        });
        this.dccLine(
          offer.nick,
          `DCC: offered "${offer.name}" (${formatBytes(offer.size)}) to ${offer.nick}${
            offer.secure ? ' (secure)' : ''
          } — waiting for them to accept…`,
        );
        handle.accepted.then(
          (socket) => {
            if (this.takeDccSendOffer(offer)) this.startDccSender(offer, socket);
            else socket.destroy();
          },
          (err: unknown) => {
            // Closed by whatever ended the offer, which said so. Anything else
            // while the offer is still live is the peer's: it connected and
            // failed the TLS handshake (#1157), and the one-shot port is gone,
            // so the offer ends now rather than sitting `offered` until its
            // five minutes run out with no reason given.
            if (this.dccSendOffers.get(offer.transferId) !== offer) return;
            if (err instanceof DccListenerClosedError) return;
            const why = err instanceof Error ? err.message : String(err);
            const reason = `${offer.nick} connected, but ${why}`;
            this.endDccSendOffer(offer, 'failed', reason);
            this.dccLine(
              offer.nick,
              `DCC: sending "${offer.name}" to ${offer.nick} failed — ${reason}`,
            );
          },
        );
      },
      (err: unknown) => {
        const reason = `couldn't open a DCC listening port: ${err instanceof Error ? err.message : err}`;
        // Not when the offer was withdrawn while the port was binding.
        if (this.endDccSendOffer(offer, 'failed', reason)) {
          this.dccLine(offer.nick, `DCC: couldn't offer "${offer.name}" — ${reason}`);
        }
      },
    );
  }

  // The offer of ours this RESUME is about. irssi matches by port, not name
  // (dcc-resume.c:103), and so do we; a passive offer by its token, whatever
  // the port: irssi, HexChat and KVIrc send 0 there, WeeChat the port it is
  // listening on (irc-server.c:6364-6378). Names are no use: KVIrc escapes a
  // space, WeeChat converts it. Not once the peer is connecting, when there is
  // nothing left to resume.
  private dccSendOfferForResume(nick: string, r: DccResume): DccSendOffer | undefined {
    for (const o of this.dccSendOffers.values()) {
      if (!this.sameDccPeer(o.nick, nick) || o.dial) continue;
      if (r.token !== null ? o.token === r.token : o.port !== 0 && o.port === r.port) return o;
    }
    return undefined;
  }

  // A receiver asked to resume from `position`. Anything inside the file is
  // answered with ACCEPT, and the send starts there once it connects. At or
  // past the end it already has everything, or is confused: irssi rejects
  // that and ends the offer (dcc-resume.c:115-118), and so do we.
  private handleDccResume(offer: DccSendOffer, r: DccResume): void {
    if (r.position >= offer.size) {
      this.client.ctcpResponse(offer.nick, 'DCC', `REJECT SEND ${offer.wireName}`);
      this.endDccSendOffer(offer, 'failed', `asked to resume at ${r.position}, past the end`);
      this.dccLine(
        offer.nick,
        `DCC: ${offer.nick} asked to resume "${offer.name}" past its end; withdrew the offer`,
      );
      return;
    }
    offer.resumeAt = r.position;
    // Withdrawn or expired before its turn: the receiver is not told to resume
    // what no longer exists (#1149).
    this.writeCtcp(
      offer.nick,
      'DCC',
      buildDccAccept(offer.wireName, r.port, r.position, r.token !== null ? offer.token : null),
      { live: () => this.dccSendOffers.get(offer.transferId) === offer },
    );
  }

  // A passive offer of ours to `nick` carrying `token`, still waiting.
  private passiveDccSendFor(nick: string, token: number | null): DccSendOffer | undefined {
    if (token === null) return undefined;
    for (const o of this.dccSendOffers.values()) {
      if (o.token === token && !o.dial && this.sameDccPeer(o.nick, nick)) return o;
    }
    return undefined;
  }

  // A passive offer of ours to `nick` with `token` that ended a while ago.
  private lateDccSendReply(nick: string, token: number | null): { name: string } | undefined {
    if (token === null) return undefined;
    const e = this.endedPassiveSends.get(this.passiveSendKey(nick, token));
    return e && Date.now() - e.at <= ENDED_PASSIVE_SEND_MEMORY_MS ? e : undefined;
  }

  private passiveSendKey(nick: string, token: number): string {
    return `${foldTargetFor(this.network.id, nick)} ${token}`;
  }

  // Whether a token is held by an ended offer still remembered: a new offer
  // with it would take a late answer to the old one as its own, and send the
  // wrong file.
  private endedPassiveSendHolds(token: number): boolean {
    const now = Date.now();
    for (const [key, e] of this.endedPassiveSends) {
      if (now - e.at > ENDED_PASSIVE_SEND_MEMORY_MS) this.endedPassiveSends.delete(key);
      else if (key.endsWith(` ${token}`)) return true;
    }
    return false;
  }

  private ownsPassiveDccSendToken(token: number): boolean {
    for (const o of this.dccSendOffers.values()) if (o.token === token) return true;
    return false;
  }

  // Our own passive offer, as echo-message hands it back: our token, sent to
  // the peer we offered it to.
  private isOurPassiveDccSendEcho(token: number, target: string): boolean {
    for (const o of this.dccSendOffers.values()) {
      if (o.token === token && this.sameDccPeer(o.nick, target)) return true;
    }
    return false;
  }

  // One nick, as this network folds case: on rfc1459 `Bob[m]` answers as
  // `bob{m}`.
  private sameDccPeer(a: string, b: string): boolean {
    return foldTargetFor(this.network.id, a) === foldTargetFor(this.network.id, b);
  }

  // The receiver answered our passive offer: connect to where it listens.
  private dialDccSend(offer: DccSendOffer, host: string, port: number): void {
    if (!dccAllowPrivateHosts() && isBlockedDccHost(host)) {
      this.endDccSendOffer(offer, 'failed', `blocked address ${host}`);
      this.dccLine(
        offer.nick,
        `DCC: not sending "${offer.name}" — ${offer.nick} answered with ${host}, a private or reserved address`,
      );
      return;
    }
    // Over TLS for an SSEND (#1157), ready only once the handshake is done;
    // the connect timeout covers the handshake too.
    const { socket: sock, ready } = dialDccPeer(host, port, offer.secure);
    offer.dial = sock;
    sock.setTimeout(DCC_CHAT_CONNECT_TIMEOUT_MS);
    // 'connect' is the TCP leg; a failure past it is the TLS handshake's, and
    // "couldn't connect" would be the opposite of what happened.
    let connected = false;
    sock.once('connect', () => {
      connected = true;
    });
    const onTimeout = (): void => {
      sock.destroy(new Error(connected ? 'timed out' : 'connection timed out'));
    };
    const onError = (err: Error): void => {
      if (this.dccSendOffers.get(offer.transferId) !== offer) return;
      const reason = connected
        ? `connected to ${host}:${port}, but the TLS handshake failed — ${err.message}`
        : `couldn't connect to ${host}:${port} — ${err.message}`;
      this.endDccSendOffer(offer, 'failed', reason);
      this.dccLine(offer.nick, `DCC: sending "${offer.name}" to ${offer.nick} failed — ${reason}`);
    };
    sock.once('timeout', onTimeout);
    sock.once('error', onError);
    sock.once(ready, () => {
      // Past connect, the socket is the sender's.
      sock.setTimeout(0);
      sock.off('timeout', onTimeout);
      sock.off('error', onError);
      offer.dial = null;
      if (this.takeDccSendOffer(offer)) this.startDccSender(offer, sock);
      else sock.destroy();
    });
  }

  // A receiver declined a file we offered: irssi's `DCC REJECT SEND <file>`, a
  // CTCP reply. Matched by peer and name, as irssi finds it (dcc.c:413). True
  // when it was about an offer of ours.
  private handleDccRejectSend(event: Record<string, unknown>): boolean {
    const nick = event.nick as string | undefined;
    if (!nick) return false;
    const file = parseDccRejectSend(parseCtcp(String(event.message ?? '')).args);
    if (file === null) return false;
    for (const o of this.dccSendOffers.values()) {
      if (!this.sameDccPeer(o.nick, nick) || o.wireName !== file) continue;
      this.endDccSendOffer(o, 'rejected');
      this.dccLine(o.nick, `DCC: ${o.nick} declined "${o.name}"`);
      return true;
    }
    return false;
  }

  private expireDccSend(transferId: number): void {
    const offer = this.dccSendOffers.get(transferId);
    if (!offer) return;
    this.endDccSendOffer(offer, 'failed', 'not accepted within 5 minutes');
    this.dccLine(offer.nick, `DCC: ${offer.nick} didn't accept "${offer.name}" within 5 minutes`);
  }

  // The offer's five minutes, from when it actually went out (#1149).
  private armDccSendExpiry(offer: DccSendOffer): void {
    if (offer.timer) clearTimeout(offer.timer);
    offer.timer = setTimeout(() => this.expireDccSend(offer.transferId), DCC_SEND_OFFER_TTL_MS);
    offer.timer.unref?.();
  }

  // The offer went with its socket before it was sent (#1149).
  private dropDccSendOffer(offer: DccSendOffer): void {
    if (!this.endDccSendOffer(offer, 'failed', 'connection dropped before the offer was sent'))
      return;
    this.dccLine(offer.nick, `DCC: couldn't offer "${offer.name}" — the connection dropped first`);
  }

  // The peer connected: the offer is over and the send begins. False when the
  // offer already ended (withdrawn, expired, declined).
  private takeDccSendOffer(offer: DccSendOffer): boolean {
    if (this.dccSendOffers.get(offer.transferId) !== offer) return false;
    this.dccSendOffers.delete(offer.transferId);
    if (offer.timer) clearTimeout(offer.timer);
    offer.listener?.close();
    return true;
  }

  // End an offer nobody took, and record how. False when it had ended already.
  private endDccSendOffer(
    offer: DccSendOffer,
    state: 'failed' | 'cancelled' | 'rejected',
    error = '',
  ): boolean {
    if (this.dccSendOffers.get(offer.transferId) !== offer) return false;
    this.dccSendOffers.delete(offer.transferId);
    if (offer.timer) clearTimeout(offer.timer);
    offer.listener?.close();
    offer.dial?.destroy();
    if (offer.token !== null) {
      this.endedPassiveSends.set(this.passiveSendKey(offer.nick, offer.token), {
        name: offer.name,
        at: Date.now(),
      });
    }
    if (state === 'failed') markDccFailed(offer.transferId, 0, error);
    else if (state === 'cancelled') markDccCancelled(offer.transferId, 0);
    else updateDccTransferState(offer.transferId, 'rejected');
    this.publishDcc(offer.transferId);
    return true;
  }

  // A deliberate disconnect or teardown ends sends and the offers nobody took:
  // their RESUME and cancel ride this connection, which stopNetwork drops from
  // the map, so nothing could reach them after.
  // Stop answering a passive offer, cancelled, while its port binds or once
  // it listens. False when there was none.
  private endPassiveDccListen(transferId: number): boolean {
    const listen = this.dccPassiveListens.get(transferId);
    if (!listen) return false;
    this.dccPassiveListens.delete(transferId);
    listen.handle?.close();
    markDccCancelled(transferId, listen.startOffset);
    this.publishDcc(transferId);
    return true;
  }

  // On a deliberate disconnect as well as a dispose, because a stopped
  // network is unmapped: a cancel after it never reaches this connection.
  private endPassiveDccListens(): void {
    // Deleting the entry being visited is safe in a Map's iteration.
    for (const transferId of this.dccPassiveListens.keys()) this.endPassiveDccListen(transferId);
  }

  private endDccSends(): void {
    for (const sender of this.dccSenders.values()) sender.cancel();
    this.dccSenders.clear();
    // Deleting the entry being visited is safe in a Map's iteration.
    for (const offer of this.dccSendOffers.values()) this.endDccSendOffer(offer, 'cancelled');
  }

  private startDccSender(offer: DccSendOffer, socket: net.Socket): void {
    const { transferId, nick, name, size, resumeAt } = offer;
    markDccSending(transferId, resumeAt);
    this.publishDcc(transferId);
    this.dccLine(
      nick,
      resumeAt > 0
        ? `DCC: resuming "${name}" for ${nick} from ${formatBytes(resumeAt)} / ${formatBytes(size)}…`
        : `DCC: sending "${name}" (${formatBytes(size)}) to ${nick}…`,
    );
    let lastDbAt = 0;
    const sender = new DccSender({
      socket,
      filePath: offer.filePath,
      size,
      startOffset: resumeAt,
      onProgress: (confirmed) => {
        const now = Date.now();
        if (now - lastDbAt >= 3000) {
          lastDbAt = now;
          const row = updateDccReceivedBytes(this.network.user_id, transferId, confirmed);
          if (row) this.publishDccRow(row);
        }
      },
      onDone: () => {
        this.dccSenders.delete(transferId);
        markDccCompleted(transferId, size);
        this.dccLine(nick, `DCC: sent "${name}" (${formatBytes(size)}) to ${nick}`);
        this.publishDcc(transferId);
      },
      onError: (err, confirmed) => {
        this.dccSenders.delete(transferId);
        if (err.message === 'cancelled') {
          markDccCancelled(transferId, confirmed);
          this.dccLine(nick, `DCC: cancelled sending "${name}" to ${nick}`);
        } else {
          markDccFailed(transferId, confirmed, err.message);
          this.dccLine(nick, `DCC: sending "${name}" to ${nick} failed — ${err.message}`);
        }
        this.publishDcc(transferId);
      },
    });
    this.dccSenders.set(transferId, sender);
    sender.start();
  }

  // --- DCC CHAT (#270) -------------------------------------------------------
  //
  // A DCC chat is a direct TCP conversation with one peer, surfaced as a `=nick`
  // buffer. Nothing about it touches the IRC connection except the CTCP offer
  // that sets it up, so a live chat survives a reconnect the way irssi's does —
  // but it cannot outlive the process, while the buffer and its history do.
  //
  // ⚠⚠ `=nick` is a buffer name, never an IRC target. ircManager's send paths are
  // the guard that keeps it off the wire; see the note there.

  // Bind a listening port for a chat with `nick`, handing it back only if the
  // chat is still wanted once the port is bound — else null, port released.
  //
  // ⚠⚠ The gap between "may we offer?" and the port actually being bound is
  // real, and everything that ends an offer used to miss it: the listener only
  // joins dccChatListeners once bound, so a `/dcc close chat` landing in the gap
  // found nothing ("no live DCC chat") while the offer went out anyway, and a
  // dispose() there sent the offer on a connection being torn down and leaked
  // the port for its full timeout. So the request is registered BEFORE binding,
  // cancel and teardown remove it, and the resolution re-checks it — along with
  // the link, which a CTCP offer or reverse reply needs and which can drop in
  // the gap too.
  // What a chat offer's line does when it goes: start the listener's wait for
  // the peer (#1149). Dropped with its socket, the listener closes, quietly:
  // the map entry goes first, so the close reads as a cancel.
  private dccChatOfferHooks(
    handle: DccListenHandle,
    nick: string,
  ): WriteOptions & { live: () => boolean } {
    return {
      live: () => this.dccChatListeners.has(handle),
      onSent: () => {
        if (this.dccChatListeners.has(handle)) handle.armTimeout(DCC_CHAT_LISTEN_WAIT_MS);
      },
      onDropped: () => {
        if (!this.dccChatListeners.delete(handle)) return;
        handle.close();
        this.dccChatNotice(nick, `DCC chat offer to ${nick} not sent: the connection dropped.`);
      },
    };
  }

  private openDccChatListener(nick: string, secure: boolean): Promise<DccListenHandle | null> {
    const key = nick.toLowerCase();
    const request = {};
    this.dccListenerRequests.set(key, request);
    const settle = (): boolean => {
      const current = this.dccListenerRequests.get(key) === request;
      if (current) this.dccListenerRequests.delete(key);
      return current;
    };
    // The wait for the peer starts when the offer has gone (dccChatOfferHooks).
    // An SCHAT's port is a TLS server (#1157).
    return openDccListener({ timeoutMs: null, secure }).then(
      (handle) => {
        const current = settle();
        if (current && !this.disposed && this.state === 'connected') return handle;
        handle.close();
        // Cancelled or torn down: nothing to say — the canceller said it. A
        // link that dropped by itself mid-bind would otherwise vanish silently.
        if (current && !this.disposed) {
          this.dccChatNotice(
            nick,
            `Couldn't send the DCC chat offer — ${this.network.name} disconnected.`,
          );
        }
        return null;
      },
      (err) => {
        if (!settle() || this.disposed) return null; // cancelled: stay quiet
        throw err;
      },
    );
  }

  // A token correlating a passive offer with its reverse reply. irssi and
  // repartee both mint `rand() % 64` (dcc-chat.c:527, handlers_dcc.rs:204), and
  // staying in that range keeps us inside what every implementation round-trips.
  // ⚠ Never 0: HexChat and ZoiteChat drop an offer with token 0 as malformed,
  // without a word (dcc.c:2534 for CHAT, 2648-2650 for SEND).
  private mintDccToken(): number {
    // ⚠ Only 6 bits, so two outstanding passive offers collide about 1 time in
    // 64. Skip a token already in flight: reusing one would have the displaced
    // offer's timer fire against the NEW entry (timing out the wrong chat, and
    // naming the wrong peer), and the real reply arrive with nothing to match.
    for (let i = 0; i < 64; i++) {
      const token = 1 + Math.floor(Math.random() * 63);
      if (
        !this.pendingPassiveChats.has(token) &&
        !this.ownsPassiveDccSendToken(token) &&
        !this.endedPassiveSendHolds(token)
      ) {
        return token;
      }
    }
    return -1; // every token in flight — caller reports it
  }

  private dccChatTarget(nick: string): string {
    return `${DCC_CHAT_PREFIX}${nick}`;
  }

  // Chat lifecycle status (offered / connected / closed / failed). PERSISTED via
  // publish rather than surfaceCtcp's ephemeral path, and deliberately: the
  // `=nick` buffer only exists because something was written to it, so an
  // ephemeral line would leave a failed or still-pending chat with no buffer at
  // all and the user with no idea what happened.
  private dccChatNotice(nick: string, text: string): void {
    this.publish({ type: 'notice', target: this.dccChatTarget(nick), nick: 'DCC', text });
  }

  // A chat line, persisted + fanned out so the buffer has real history like a DM.
  // `kind: 'dcc-chat'` marks the row's transport; the column is free-form.
  private publishDccChatLine(nick: string, text: string, self: boolean, action = false): void {
    this.publish({
      type: action ? 'action' : 'message',
      target: this.dccChatTarget(nick),
      nick: self ? this.currentNick || 'me' : nick,
      text,
      kind: 'dcc-chat',
      self,
    });
  }

  /** Whether a live DCC chat with `nick` exists. */
  hasDccChat(nick: string): boolean {
    return this.dccChats.has(nick.toLowerCase());
  }

  /** Display nicks of every peer with a live session right now. */
  liveDccChatPeers(): string[] {
    return Array.from(this.dccChats.values(), (e) => e.nick);
  }

  /** Of those, the ones over TLS (an SCHAT, #1157). */
  liveSecureDccChatPeers(): string[] {
    return Array.from(this.dccChats.values())
      .filter((e) => e.secure)
      .map((e) => e.nick);
  }

  // Tell the client whether the `=nick` buffer has a live session behind it, so
  // it can say so the way a DM says its peer is offline. Ephemeral: the current
  // state also rides every snapshot (ircManager.snapshotForUser), which is what
  // a reloaded tab reads — a live event alone would leave it guessing.
  private publishDccChatState(nick: string, live: boolean, secure = false): void {
    this.publishEphemeral({
      type: 'dcc-chat-state',
      target: this.serverTarget(),
      from: nick,
      live,
      secure,
    });
  }

  // Both tiers of the DCC gate plus the proxy rule, checked at every chat entry
  // point. The gate is per-entry-point by doctrine (routes/dcc.ts), and the proxy
  // rule matters because DCC bypasses the tunnel in BOTH directions — a chat dial
  // or listen leaks the real address exactly as a file transfer would.
  // Sending a DCC offer or reverse reply rides the IRC link. During reconnect
  // backoff irc-framework silently DROPS the write, so without this the user
  // was told "offered … waiting for them to connect", a listening port from the
  // configured range was held for the full 120s, and the eventual timeout
  // blamed the peer. Accepting an ACTIVE offer needs no link — it only dials —
  // so this guards the sends alone.
  private dccCanSendOffer(nick: string): boolean {
    if (this.state === 'connected') return true;
    this.dccChatNotice(
      nick,
      `Can't send a DCC chat offer while ${this.network.name} is not connected.`,
    );
    return false;
  }

  // `started`: the peer is answering an offer we made, which a grant revoked
  // since doesn't stop (see dccRequestAllowed).
  private dccChatAllowed(nick: string, verb: string, started = false): boolean {
    if (this.disposed) return false;
    if (!started && !dccChatEnabledForUser(this.network.user_id)) return false;
    if (this.dccBlockedByProxy()) {
      this.dccChatNotice(nick, `Can't ${verb} — DCC does not go through this network's proxy.`);
      return false;
    }
    return true;
  }

  /**
   * Offer a DCC chat to `nick`.
   *
   * Active by default: we listen and advertise a port. Passive (we ask the peer
   * to listen) is opt-in via `/dcc chat -passive`, NOT an automatic fallback —
   * WeeChat leaves the untokenized tail in its port field, so it reads our
   * passive offer's port as 0 and quietly dials nowhere (irc-ctcp.c:1332-1345,
   * :1381), and HexDroid does the same. Silently degrading into that is worse
   * than refusing, so an unconfigured server says so instead.
   */
  offerDccChat(nick: string, opts: { passive?: boolean; secure?: boolean } = {}): void {
    // ⚠⚠ A peer, never a channel. The offer goes out as a CTCP to `nick`, so a
    // channel name here broadcasts it to everyone in the channel — and an
    // active offer also opens a listening port any of them can race for. All
    // four sigils, via isChannelTarget: a `#`-only test is this codebase's most
    // repeated bug. Guarded here rather than at the route alone because this is
    // where every caller converges.
    if (isChannelTarget(nick)) return;
    if (!this.dccChatAllowed(nick, 'offer a DCC chat')) return;
    const key = nick.toLowerCase();
    // ⚠ Across every owner, not just this connection: after a Disconnect and
    // reconnect the live chat belongs to the OLD connection, and checking only
    // our own map would open a second socket to the same peer.
    if (
      this.dccChats.has(key) ||
      dccChatHostFor(dccChatKey(this.network.user_id, this.network.id), nick)
    ) {
      this.dccChatNotice(nick, `Already in a DCC chat with ${nick}.`);
      return;
    }
    // `/dcc chat <nick>` doubles as "accept the offer they already made", which
    // is how irssi spells it too — making a fresh offer at someone who is
    // already waiting for us would just deadlock the two halves. Their offer
    // is taken as they made it — except that `-secure` against a PLAIN offer
    // is refused (#1157): the user asked for TLS by name, and quietly opening
    // the chat in the clear is the one thing that must not happen. The offer
    // stays pending for a plain `/dcc chat <nick>` or a `/dcc close chat`.
    const pending = this.pendingInboundChats.get(key);
    if (pending && opts.secure === true && !pending.offer.secure) {
      this.dccChatNotice(
        nick,
        `${nick}'s pending offer is a plain DCC chat, not a secure one — ` +
          `/dcc chat ${nick} accepts it as offered, /dcc close chat ${nick} declines it.`,
      );
      return;
    }
    const inbound = this.clearPendingInboundChat(key);
    if (inbound) {
      this.acceptInboundDccChat(inbound.nick, inbound.offer);
      return;
    }
    if (!this.dccCanSendOffer(nick)) return;
    // Over TLS when asked (#1157): KVIrc's SCHAT, which KVIrc and ZNC's schat
    // module take.
    const secure = opts.secure === true;
    if (opts.passive) {
      this.offerPassiveDccChat(nick, secure);
      return;
    }
    if (!dccActiveListenAvailable()) {
      this.dccChatNotice(
        nick,
        "Can't offer a DCC chat: this server has no public address and listening port range " +
          'configured (LURKER_DCC_EXTERNAL_HOST, LURKER_DCC_LISTEN_PORT_MIN/_MAX). ' +
          `Accepting a chat ${nick} offers you still works. ` +
          '`/dcc chat -passive` asks them to listen instead, but only irssi, HexChat and ' +
          'repartee handle that correctly.',
      );
      return;
    }
    const externalHost = dccExternalHost();
    if (!externalHost || encodeDccAddress(externalHost) === null) {
      this.dccChatNotice(
        nick,
        `DCC chat: LURKER_DCC_EXTERNAL_HOST is not a usable address (${externalHost ?? 'unset'}).`,
      );
      return;
    }
    this.openDccChatListener(nick, secure)
      .then((handle) => {
        if (!handle) return;
        const body = buildDccChat(externalHost, handle.port, secure);
        if (body === null) {
          handle.close();
          this.dccChatNotice(nick, 'DCC chat: external host is misconfigured.');
          return;
        }
        this.dccChatListeners.set(handle, nick);
        this.writeCtcp(nick, 'DCC', body, this.dccChatOfferHooks(handle, nick));
        this.dccChatNotice(
          nick,
          `Offered a ${secure ? 'secure ' : ''}DCC chat to ${nick} — waiting for them to connect…`,
        );
        handle.accepted
          .then((socket) => {
            this.dccChatListeners.delete(handle);
            this.startDccChat(nick, socket, secure);
          })
          .catch((err) => {
            // ⚠ Gone already means someone removed it on purpose — /dcc close chat
            // cancelling the offer, or teardown. Reporting that as "failed: DCC
            // listener closed" right after "Cancelled the pending DCC chat offer"
            // told the user their own cancel had broken something.
            if (!this.dccChatListeners.delete(handle)) return;
            this.dccChatNotice(
              nick,
              `DCC chat offer to ${nick} failed: ${err instanceof Error ? err.message : err}`,
            );
          });
      })
      .catch((err) => {
        this.dccChatNotice(
          nick,
          `Couldn't open a DCC listening port: ${err instanceof Error ? err.message : err}`,
        );
      });
  }

  // Passive/reverse offer: port 0 + a token, and the peer listens. The address we
  // advertise is a placeholder the peer is meant to ignore — irssi and repartee
  // both send 1.1.1.1 (16843009) here, so we match rather than HexChat's `199`,
  // which some receivers reject as unroutable.
  private offerPassiveDccChat(nick: string, secure: boolean): void {
    const token = this.mintDccToken();
    if (token < 0) {
      this.dccChatNotice(nick, 'Too many passive DCC chat offers are already pending.');
      return;
    }
    // Always the placeholder. The peer replies with the address to dial and
    // ignores this one — irssi hardcodes 16843009 here — so advertising the
    // real host only added a way to fail: a hostname in LURKER_DCC_EXTERNAL_HOST
    // can't be encoded, and made `-passive`, the mode meant for servers WITHOUT
    // a usable external address, refuse with "misconfigured".
    const body = buildDccChatPassive(PASSIVE_DCC_FAKE_HOST, token, secure);
    if (body === null) {
      this.dccChatNotice(nick, 'DCC chat: external host is misconfigured.');
      return;
    }
    const expire = () => {
      if (this.pendingPassiveChats.delete(token)) {
        this.dccChatNotice(nick, `Passive DCC chat offer to ${nick} timed out.`);
      }
    };
    // No clock until the offer has gone (#1149).
    const pending: { nick: string; secure: boolean; timer: ReturnType<typeof setTimeout> | null } =
      { nick, secure, timer: null };
    this.pendingPassiveChats.set(token, pending);
    this.writeCtcp(nick, 'DCC', body, {
      live: () => this.pendingPassiveChats.get(token) === pending,
      // The peer's two minutes run from when the offer has gone.
      onSent: () => {
        if (this.pendingPassiveChats.get(token) !== pending) return;
        pending.timer = setTimeout(expire, PASSIVE_DCC_TIMEOUT_MS);
        pending.timer.unref?.();
      },
      onDropped: () => {
        if (this.pendingPassiveChats.get(token) !== pending) return;
        this.pendingPassiveChats.delete(token);
        this.dccChatNotice(nick, `DCC chat offer to ${nick} not sent: the connection dropped.`);
      },
    });
    this.dccChatNotice(
      nick,
      `Offered a passive${secure ? ', secure' : ''} DCC chat to ${nick} — waiting for them to connect back… ` +
        '(passive chat only works if their client supports it: irssi, HexChat and repartee do; ' +
        'WeeChat and HexDroid do not.)',
    );
  }

  /**
   * An inbound `DCC CHAT` offer. Three shapes reach here:
   *   - a reply to OUR passive offer (real port carrying a token we minted) → dial;
   *   - a peer's own passive offer (port 0 + their token) → we listen and reply;
   *   - a plain active offer (real port) → dial.
   *
   * Port 0 with no token never reaches this method: parseDcc refuses it, because
   * it is the one shape that turns into a dial to port 0.
   */
  /** Whether `offer` is `nick` answering a passive chat offer we sent: an
   *  active reply carrying a token we minted for that same peer. */
  private answersOurPassiveChat(nick: string, offer: DccChatOffer): boolean {
    if (offer.passive || offer.token === null) return false;
    const pending = this.pendingPassiveChats.get(offer.token);
    return !!pending && pending.nick.toLowerCase() === nick.toLowerCase();
  }

  private handleInboundDccChat(
    nick: string,
    offer: DccChatOffer,
    event: Record<string, unknown>,
  ): void {
    const ours = this.answersOurPassiveChat(nick, offer);
    if (!this.dccChatAllowed(nick, 'accept a DCC chat', ours)) return;
    // Our own passive offer being answered? That we DO proceed with — we
    // initiated it, and the token proves this is the reply to ours.
    if (ours && offer.token !== null) {
      const pending = this.pendingPassiveChats.get(offer.token);
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer);
        this.pendingPassiveChats.delete(offer.token);
        // ⚠ The answer must be the kind of chat we offered (#1157): KVIrc
        // answers an SCHAT with SCHAT (DccChatWindow.cpp:229). A plain CHAT back
        // means their client doesn't do TLS, and a chat the user asked for
        // securely is not opened in the clear; the reverse would be a TLS
        // handshake against a listener that never starts one.
        if (offer.secure !== pending.secure) {
          this.dccChatNotice(
            nick,
            `${nick} answered the ${pending.secure ? 'secure ' : ''}DCC chat offer with ` +
              `${offer.secure ? 'a secure (SCHAT)' : 'a plain (CHAT)'} reply — not connecting.`,
          );
          return;
        }
        this.dialDccChat(nick, offer.host, offer.port, offer.secure);
        return;
      }
    }
    // ⚠⚠ Our OWN offer echoed back to us, which a network with echo-message will
    // do. A token we minted can only appear in a line we sent, so a PASSIVE
    // offer carrying one is ours — note the asymmetry with the branch above,
    // which matches a non-passive REPLY to our offer. Without this the echo
    // fell through as "unsolicited" and prompted the user to accept a chat
    // with themselves, which is how it turned up in QA.
    //
    // Checked on the token rather than the sender because it holds regardless
    // of nick tracking. In the QA case that found this, the generic self-echo
    // guard in handleInboundCtcpRequest missed because currentNick had been
    // lost in a netsplit collision — that root cause is fixed (#972), but the
    // token is proof of authorship that no nick bookkeeping can get wrong, so
    // it stays the decisive check for our own passive offer.
    if (offer.passive && offer.token !== null && this.pendingPassiveChats.has(offer.token)) {
      return;
    }
    // Belt and braces for the active shape, which carries no token of ours.
    //
    // ⚠⚠ isSelfNick — currentNick ONLY, never the configured nick as well.
    // currentNick follows the server, including through a netsplit collision
    // that SAVEs us to our UID (#972), so it names who we are right now. The
    // configured nick names who we ASKED to be, and when that was taken and we
    // registered as `alice_`, the configured `alice` belongs to someone else —
    // treating it as us would silently drop that person's genuine chat offer
    // as if it were our own echo. The token check above covers our own passive
    // offer however we are named.
    if (this.isSelfNick(nick)) return;
    if (this.dccChats.has(nick.toLowerCase())) {
      this.dccChatNotice(nick, `${nick} offered a DCC chat, but one is already open.`);
      return;
    }
    // Anything else is an unsolicited offer: record it and ask. `/dcc chat
    // <nick>` accepts, exactly as it does in irssi.
    const key = nick.toLowerCase();
    const prior = this.pendingInboundChats.get(key);
    if (prior?.timer) clearTimeout(prior.timer);
    const timer = setTimeout(() => {
      if (this.clearPendingInboundChat(key)) {
        // Ephemeral, and to the server buffer: the prompt never created a
        // `=nick` buffer, so its expiry must not create one either.
        this.surfaceCtcp(this.serverTarget(), `The DCC chat offer from ${nick} expired.`);
      }
    }, INBOUND_DCC_CHAT_OFFER_TTL_MS);
    timer.unref?.();
    this.pendingInboundChats.set(key, { nick, offer, timer });
    // ⚠ routeCtcpStatus, NOT dccChatNotice: the prompt is a CTCP surface like
    // any other, so it honours ctcp.msgbuffer — and, more to the point, a
    // persisted notice would MINT a `=stranger` buffer into the sidebar on
    // nothing but an unsolicited PRIVMSG. The `=nick` buffer appears when the
    // user accepts, which is also when irssi opens its window.
    this.routeCtcpStatus(
      event,
      `${nick} wants to start a ${offer.secure ? 'secure ' : ''}DCC chat — /dcc chat ${nick} to accept` +
        (offer.passive ? ' (they are firewalled, so this server would listen)' : ''),
    );
    // …and an actionable toast, the same shape a channel invite uses: ephemeral,
    // routed through the server pseudo-buffer, read by the client from `from`
    // rather than `target`. An offer is a decision someone has to make, so the
    // client makes this one sticky — which is only safe because the offer's own
    // lifecycle is broadcast too (see clearPendingInboundChat).
    this.publishEphemeral({
      type: 'dcc-chat-offer',
      target: this.serverTarget(),
      from: nick,
      passive: offer.passive,
      secure: offer.secure,
    });
  }

  // Drop a pending inbound offer and tell the client, whatever the reason —
  // accepted, declined, expired or torn down. ⚠ Without this the sticky toast
  // outlives the offer, and its Accept button silently stops meaning "accept"
  // and starts meaning "make a fresh offer at them", which is a different act.
  private clearPendingInboundChat(key: string): { nick: string; offer: DccChatOffer } | null {
    const pending = this.pendingInboundChats.get(key);
    if (!pending) return null;
    if (pending.timer) clearTimeout(pending.timer);
    this.pendingInboundChats.delete(key);
    this.publishEphemeral({
      type: 'dcc-chat-offer-closed',
      target: this.serverTarget(),
      from: pending.nick,
    });
    return { nick: pending.nick, offer: pending.offer };
  }

  // Accept an offer already recorded by handleInboundDccChat. Active: dial them.
  // Passive: they are firewalled, so we listen and reverse-reply with our port
  // and their token.
  private acceptInboundDccChat(nick: string, offer: DccChatOffer): void {
    if (offer.passive) {
      if (!this.dccCanSendOffer(nick)) return;
      // The peer is firewalled and wants US to listen.
      if (!dccActiveListenAvailable() || offer.token === null) {
        this.dccChatNotice(
          nick,
          `${nick} offered a passive DCC chat, but this server has no listening port range ` +
            'configured so it cannot accept one.',
        );
        return;
      }
      const externalHost = dccExternalHost();
      if (!externalHost) return;
      const token = offer.token;
      // ⚠ No expectPeerHost pin: a passive offer's advertised address is a
      // placeholder (1.1.1.1 / 0.0.0.199) and the peer dials from its real,
      // often NAT'd, source — pinning would reject exactly the peers this path
      // exists for. This is JawshTheDark's fix from #528 (73c76fc4).
      this.openDccChatListener(nick, offer.secure)
        .then((handle) => {
          if (!handle) return;
          const body = buildDccChatReverse(externalHost, handle.port, token, offer.secure);
          if (body === null) {
            handle.close();
            // The active path reports this same condition; staying silent here
            // meant a port was bound, released, and nothing was ever said.
            this.dccChatNotice(nick, 'DCC chat: external host is misconfigured.');
            return;
          }
          this.dccChatListeners.set(handle, nick);
          this.writeCtcp(nick, 'DCC', body, this.dccChatOfferHooks(handle, nick));
          this.dccChatNotice(nick, `${nick} wants to DCC chat — waiting for them to connect…`);
          handle.accepted
            .then((socket) => {
              this.dccChatListeners.delete(handle);
              this.startDccChat(nick, socket, offer.secure);
            })
            .catch((err) => {
              // ⚠ Gone already means someone removed it on purpose — /dcc close chat
              // cancelling the offer, or teardown. Reporting that as "failed: DCC
              // listener closed" right after "Cancelled the pending DCC chat offer"
              // told the user their own cancel had broken something.
              if (!this.dccChatListeners.delete(handle)) return;
              this.dccChatNotice(
                nick,
                `DCC chat with ${nick} failed: ${err instanceof Error ? err.message : err}`,
              );
            });
        })
        .catch((err) => {
          this.dccChatNotice(
            nick,
            `Couldn't open a DCC listening port for ${nick}: ${
              err instanceof Error ? err.message : err
            }`,
          );
        });
      return;
    }
    this.dialDccChat(nick, offer.host, offer.port, offer.secure);
  }

  private dialDccChat(nick: string, host: string, port: number, secure: boolean): void {
    if (port === 0) return; // parseDcc refuses this; belt and braces
    if (!dccAllowPrivateHosts() && isBlockedDccHost(host)) {
      this.dccChatNotice(
        nick,
        `Refusing a DCC chat with ${nick} — ${host} is a private or reserved address.`,
      );
      return;
    }
    this.dccChatNotice(
      nick,
      `Connecting to ${nick} at ${host}:${port} for ${secure ? 'secure ' : ''}DCC chat…`,
    );
    // Over TLS for an SCHAT (#1157), ready only once the handshake is done.
    const { socket: sock, ready } = dialDccPeer(host, port, secure);
    // Bound the connect so an unreachable peer fails promptly and legibly
    // instead of hanging until the OS SYN timeout (~1–2 minutes). It covers the
    // TLS handshake too.
    sock.setTimeout(DCC_CHAT_CONNECT_TIMEOUT_MS);
    // A TLSSocket emits 'connect' when the TCP leg is up, before the handshake.
    // Past it, a failure is the handshake's, and the reachability advice below
    // would send the user chasing a port-forwarding problem they don't have.
    let connected = false;
    sock.once('connect', () => {
      connected = true;
    });
    const onDialTimeout = (): void => {
      sock.destroy(new Error(connected ? 'timed out' : 'connection timed out'));
    };
    sock.once('timeout', onDialTimeout);
    sock.once(ready, () => {
      sock.setTimeout(0);
      // ⚠ These belong to the DIAL. Past connect the socket is DccChat's and it
      // does its own error handling, so leaving ours attached means a peer
      // dropping mid-session prints the real error AND a "couldn't connect,
      // check your port forwarding" paragraph that is nonsense by then.
      sock.off('timeout', onDialTimeout);
      sock.off('error', onDialError);
      this.startDccChat(nick, sock, secure);
    });
    const onDialError = (err: Error): void => {
      if (connected) {
        this.dccChatNotice(
          nick,
          `Connected to ${nick} at ${host}:${port}, but the TLS handshake failed — ${err.message}.`,
        );
        return;
      }
      // DCC is peer-to-peer and Lurker runs on the SERVER, so the peer's
      // advertised address:port has to be reachable FROM the server. A refusal
      // here is usually a topology problem, not a Lurker one — say so, because
      // the alternative is a user retrying forever.
      this.dccChatNotice(
        nick,
        `Couldn't connect to ${nick} at ${host}:${port} — ${err.message}. ` +
          'DCC connects from the Lurker server, so that address and port must be reachable ' +
          'from it; a peer behind home NAT needs the port forwarded, or must offer a passive ' +
          'chat instead.',
      );
    };
    sock.once('error', onDialError);
  }

  private startDccChat(nick: string, socket: net.Socket, secure: boolean): void {
    const key = nick.toLowerCase();
    // ⚠ Glare: we can offer a chat AND accept theirs, so both halves complete
    // and a second socket arrives for a peer we're already chatting with. Keep
    // the established session and drop the newcomer — overwriting the map would
    // orphan the live socket (still publishing into the buffer, never closed)
    // and its eventual onClose would then delete the REPLACEMENT's entry,
    // leaving a live chat that every send reports as dead.
    if (this.dccChats.has(key)) {
      socket.destroy();
      return;
    }
    const chat = new DccChat({
      socket,
      onLine: (line) => {
        const parsed = parseDccChatLine(line);
        this.publishDccChatLine(nick, parsed.text, false, parsed.action);
      },
      onClose: () => {
        if (this.forgetDccChat(key, chat)) {
          this.dccChatNotice(nick, `DCC chat with ${nick} closed.`);
        }
      },
      onError: (err) => {
        if (this.forgetDccChat(key, chat)) {
          this.dccChatNotice(nick, `DCC chat with ${nick} ended: ${err.message}`);
        }
      },
    });
    this.dccChats.set(key, { nick, chat, secure });
    this.dccChatDeadWarned.delete(key);
    // Reachable even after ircManager drops this connection from its map on a
    // user-initiated disconnect — the socket outlives the IRC link, as irssi's
    // does (dcc.c:300-312).
    registerDccChatHost(dccChatKey(this.network.user_id, this.network.id), this);
    chat.start();
    // Name the suite for a secure chat, as KVIrc does: the one line that says
    // what the TLS actually is, since nothing verified the other side.
    this.dccChatNotice(
      nick,
      secure
        ? `Secure DCC chat with ${nick} connected${describeDccTls(socket)}.`
        : `DCC chat with ${nick} connected.`,
    );
    this.publishDccChatState(nick, true, secure);
  }

  // Drop `key` only if it still maps to `chat` — an identity check, not a bare
  // delete, so a late callback from a superseded session can't evict the live
  // one (see the glare note in startDccChat).
  private forgetDccChat(key: string, chat: DccChat): boolean {
    const entry = this.dccChats.get(key);
    if (entry?.chat !== chat) return false;
    this.dccChats.delete(key);
    this.releaseDccChatHost();
    this.publishDccChatState(entry.nick, false, entry.secure);
    return true;
  }

  // Stop holding this connection open for DCC once its last chat is gone.
  private releaseDccChatHost(): void {
    if (this.dccChats.size > 0) return;
    unregisterDccChatHost(dccChatKey(this.network.user_id, this.network.id), this);
  }

  /**
   * Send a line in a live DCC chat and echo it into the `=nick` buffer. Returns
   * false when there is no session, which is how the caller distinguishes "typed
   * into a dead chat" from a successful send.
   *
   * An action goes out as bare `\x01ACTION text\x01` — the only form WeeChat,
   * HexChat, HexDroid and repartee parse. irssi's own default is to prefix
   * `CTCP_MESSAGE `, which nothing else understands, but it switches to this
   * form the moment it sees a bare \x01 from us (dcc-chat.c:685-687).
   */
  dccChatSend(nick: string, text: string, opts: { action?: boolean } = {}): boolean {
    // A bare `=` target yields no peer. It must still be refused — it's a
    // pseudo-target, never a wire target — just not announced as a dead chat.
    if (!nick) return false;
    const key = nick.toLowerCase();
    const entry = this.dccChats.get(key);
    if (!entry) {
      // ⚠ A chat dies with the process but its buffer and history persist, so
      // this is the ordinary state of every `=nick` buffer after a restart.
      // Saying nothing leaves the user typing into a buffer that silently eats
      // their lines; the composer's own not-sent toast doesn't explain why.
      if (!this.dccChatDeadWarned.has(key)) {
        this.dccChatDeadWarned.add(key);
        this.dccChatNotice(
          nick,
          `No live DCC chat with ${nick} — a chat ends when this server restarts, and cannot ` +
            `be resumed. \`/dcc chat ${nick}\` starts a new one.`,
        );
      }
      return false;
    }
    // A multi-line draft — a Quote above its answer (#1119), a paste — is that
    // many chat lines, as it is on IRC: DCC CHAT is line-based, and send()
    // would otherwise fold the answer into the quote. A /me stays one line;
    // actions never split anywhere. Echo what the peer got, not what was
    // typed: send() strips any line break left and caps an over-long line
    // (#1051).
    // A line that didn't go — the chat closed under us — fails the send, as a
    // single line's always has: the composer keeps the draft and says so. What
    // did go is already echoed, so the user can see where it stopped.
    const lines = opts.action ? [text] : text.split(/\r\n|\n|\r/).filter(Boolean);
    if (!lines.length) lines.push(text);
    for (const line of lines) {
      const sent = entry.chat.send(line, { action: opts.action });
      if (sent === null) return false;
      this.publishDccChatLine(nick, sent, true, !!opts.action);
    }
    return true;
  }

  /** Close a live DCC chat (`/dcc close chat <nick>`, irssi's syntax). */
  closeDccChat(nick: string): boolean {
    const key = nick.toLowerCase();
    const entry = this.dccChats.get(key);
    // Also cancels a still-unaccepted inbound offer, which is the other thing
    // "close this chat" can reasonably mean.
    const pending = this.clearPendingInboundChat(key);
    if (pending) {
      this.surfaceCtcp(this.serverTarget(), `Declined the DCC chat offer from ${pending.nick}.`);
      if (!entry) return true;
    }
    // An offer WE made is cancellable too. Without this a mistyped
    // `/dcc chat bbo` holds one of the configured listening ports for the whole
    // 120s timeout, and the range IS the documented concurrency cap.
    // A bind still in flight counts: without this, cancelling in that window
    // answered "no live DCC chat" and the offer went out anyway.
    let cancelledOutgoing = this.dccListenerRequests.delete(key);
    for (const [token, pending] of this.pendingPassiveChats) {
      if (pending.nick.toLowerCase() !== key) continue;
      if (pending.timer) clearTimeout(pending.timer);
      this.pendingPassiveChats.delete(token);
      cancelledOutgoing = true;
    }
    for (const [handle, forNick] of this.dccChatListeners) {
      if (forNick.toLowerCase() !== key) continue;
      this.dccChatListeners.delete(handle);
      handle.close();
      cancelledOutgoing = true;
    }
    if (cancelledOutgoing) {
      this.dccChatNotice(nick, `Cancelled the pending DCC chat offer to ${nick}.`);
      if (!entry) return true;
    }
    if (!entry) return false;
    this.dccChats.delete(key);
    this.releaseDccChatHost();
    entry.chat.close();
    this.dccChatNotice(entry.nick, `DCC chat with ${entry.nick} closed.`);
    this.publishDccChatState(entry.nick, false, entry.secure);
    return true;
  }

  // A deliberate disconnect (stopNetwork, account suspend, shutdown — never the
  // auto-reconnect ladder, which reuses this object and keeps its place in the
  // map) ends the HANDSHAKES in flight on this connection, but not established
  // chats.
  //
  // ⚠⚠ Why the line falls there. An established chat is a socket that needs no
  // IRC, so it survives, as irssi's does. A pending offer is different: it is
  // only reachable through this connection, and stopNetwork is about to drop
  // it from the map, so after the user reconnects the NEW connection knows
  // nothing about it. Left alone, the offer toast stayed up and its Accept went
  // to the new connection, which found no offer and sent the peer a FRESH one
  // — a different act than the button names. Our own passive offers go too:
  // their reply can only arrive over IRC, and it would land on the new
  // connection, which never minted the token. Ending them here retires the
  // toast immediately and says why; the peer can offer again.
  private endDccChatHandshakes(): void {
    const dropped = this.pendingDccChatOffers();
    for (const key of this.pendingInboundChats.keys()) this.clearPendingInboundChat(key);
    for (const pending of this.pendingPassiveChats.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this.pendingPassiveChats.clear();
    this.dccListenerRequests.clear(); // an offer still binding is a handshake too
    for (const nick of dropped) {
      this.surfaceCtcp(
        this.serverTarget(),
        `Dropped the DCC chat offer from ${nick} — ${this.network.name} was disconnected.`,
      );
    }
  }

  /** End every session this connection owns. ircManager's dispose paths call
   *  this through the session registry, because after a user Disconnect the
   *  connection holding a chat is no longer in the map they walk. */
  closeAllDccChats(reason: string): void {
    this.teardownDccChats(reason);
  }

  /** Peers with an offer to us still awaiting an answer. Rides the snapshot so
   *  a client can retire an offer toast whose offer has gone. */
  pendingDccChatOffers(): string[] {
    return Array.from(this.pendingInboundChats.values(), (p) => p.nick);
  }

  // Tear down every chat session, listener and pending passive offer. Called
  // from dispose() — and ⚠ called BEFORE `disposed` is set, because publish()
  // and publishEphemeral() both return silently once it is, which would swallow
  // the very notice that tells the user their chats went away.
  private teardownDccChats(reason: string): void {
    for (const [key, entry] of this.dccChats) {
      this.dccChats.delete(key);
      entry.chat.close();
      this.dccChatNotice(entry.nick, `DCC chat ended — ${reason}.`);
      this.publishDccChatState(entry.nick, false, entry.secure);
    }
    // Deleting the current key mid-iteration is well-defined for a Map, and
    // clearPendingInboundChat is what tells the client to retire its toast —
    // so this must go through it rather than a bare clear().
    for (const key of this.pendingInboundChats.keys()) this.clearPendingInboundChat(key);
    unregisterDccChatHost(dccChatKey(this.network.user_id, this.network.id), this);
    this.dccListenerRequests.clear(); // binds in flight resolve, see this, and release
    for (const handle of this.dccChatListeners.keys()) handle.close();
    this.dccChatListeners.clear();
    for (const pending of this.pendingPassiveChats.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this.pendingPassiveChats.clear();
  }

  // Surface an inbound CTCP reply (a peer answered a query we sent), routed back
  // to the buffer the /ctcp was issued from. A SOLICITED reply (matches an
  // outstanding request) always shows; an UNSOLICITED one is rate-limited
  // per-peer so a NOTICE flood can't spam the buffer.
  handleInboundCtcpReply(event: Record<string, unknown>): void {
    if (this.disposed) return;
    const nick = event.nick as string | undefined;
    if (!nick || this.isSelfNick(nick)) return;
    const { type, args } = parseCtcp(String(event.message ?? ''));
    if (!type) return;
    const now = Date.now();
    this.pruneCtcpOutstanding(now);
    const key = this.ctcpKey(nick, type);
    const queue = this.ctcpOutstanding.get(key);
    const pending = queue?.shift(); // FIFO: the oldest matching query
    if (queue && queue.length === 0) this.ctcpOutstanding.delete(key);
    const line = formatCtcpReplyLine(nick, type, args, now);
    if (pending) {
      // Solicited: route back to the buffer the /ctcp was issued from (server
      // buffer if it has since been closed — a wsHub guard would otherwise drop
      // an ephemeral event to a closed buffer). ctcp.msgbuffer governs only
      // UNSOLICITED CTCP, never a reply the user explicitly asked for.
      this.surfaceCtcp(this.ctcpIssuingBuffer(pending.issuingTarget), line);
      return;
    }
    // Unsolicited reply: nothing from a sender the user ignores (#430), then
    // rate-limit per-peer and route per ctcp.msgbuffer.
    if (this.ctcpSenderIgnored(nick, event)) return;
    if (!this.ctcpLimiter.allowIncoming(this.ctcpPeerKey(event))) return;
    this.routeCtcpStatus(event, line);
  }

  // Send an outbound CTCP request (/ctcp, /ping). `issuingTarget` is the buffer
  // the command was typed in: the local echo lands there and the reply routes
  // back to it. A bare PING gets an epoch-ms payload so the reply yields a
  // round-trip latency.
  // A CTCP request line as irc-framework's ctcpRequest builds it, through the
  // outbound queue (#1149). `live` is asked when the line's turn comes: an
  // offer withdrawn while it waited sends nothing.
  private writeCtcp(
    target: string,
    type: string,
    payload: string | null | (() => string),
    opts: WriteOptions = {},
  ): void {
    const line = (p: string | null) =>
      this.wireLine('PRIVMSG', target, `\x01${p ? `${type} ${p}` : type}\x01`);
    this.sendPacer.write(
      typeof payload === 'function' ? () => line(payload()) : line(payload),
      opts,
    );
  }

  sendCtcpRequest(issuingTarget: string, target: string, type: string, args: string): void {
    if (this.disposed) return;
    const issuing = issuingTarget || this.serverTarget();
    // A CTCP type is a single token on the wire — parseCtcp splits the inbound
    // side at the first space. Only the web client's own /ctcp guarantees that
    // shape; iOS and MCP hand us whatever was typed, and a type of "PING FOO"
    // used to build the key `bob PING FOO`, which no lookup could ever match —
    // silently costing the reply AND the failure their routing. Split it the
    // same way the receiving side does, so the extra words become args rather
    // than being dropped.
    const trimmedType = type.trim();
    const sp = trimmedType.indexOf(' ');
    const t = (sp === -1 ? trimmedType : trimmedType.slice(0, sp)).toUpperCase();
    const spilled = sp === -1 ? '' : trimmedType.slice(sp + 1).trim();
    let payload = [spilled, args.trim()].filter(Boolean).join(' ');
    // A bare PING's payload is the time it went, read back from the reply as
    // the round trip: made when the line goes (#1149).
    const built = t === 'PING' && !payload ? () => String(Date.now()) : payload || null;
    this.writeCtcp(target, t, built, {
      // Recorded as the request goes (#1149): its reply window and its place
      // among the user's moves on this nick are the wire's, not the queue's.
      onSent: () => {
        const sentAt = Date.now();
        const seq = ++this.moveSeq;
        // Real enough for the rejection handler to surface a 531, but not a
        // conversation: the outcome belongs in `issuing`, not in a new query.
        this.noteUserSend(target, false);
        this.pruneCtcpOutstanding(sentAt);
        const key = this.ctcpKey(target, t);
        const queue = this.ctcpOutstanding.get(key) ?? [];
        queue.push({ issuingTarget: issuing, sentAt, seq });
        this.ctcpOutstanding.set(key, queue);
      },
      onDropped: () =>
        this.surfaceCtcp(issuing, `CTCP ${t} to ${target} not sent: the connection dropped`),
    });
    this.surfaceCtcp(issuing, `→ CTCP ${t} to ${target}`);
  }

  // --- RPE2E (#382) ----------------------------------------------------------

  // A handshake reply (KEYREQ, KEYRSP) goes to the peer as a CTCP-framed
  // NOTICE. It's protocol noise, so unlike notice() it never echoes into a
  // buffer or touches presence/idle tracking. It goes through the queue like
  // every line (#1149), keyed by peer, kind and channel: a newer one to the same
  // peer for the same channel replaces a queued one rather than queueing a
  // second, and a backlog of them is capped (the oldest goes), so a burst of
  // KEYREQs (clones included) can't hold up everything else. A REKEY is not a
  // reply and never keyed or capped: see flushE2eRekeys. Written whole, not
  // through notice(), whose 350-byte split would cut a long one in two
  // unframed halves.
  sendHandshakeReply(nick: string, body: string): void {
    if (this.disposed) return;
    const words = body.split(' ');
    const channel = words.find((w) => w.startsWith('c=')) ?? '';
    const key = `${foldTargetFor(this.network.id, nick)} ${words[1] ?? ''} ${channel}`;
    e2eDbg(() => `→ NOTICE ${nick}: ${body.slice(0, 140)}`);
    this.sendPacer.write(this.handshakeLine(nick, body), {
      key,
      onDropped: () => e2eDbg(() => `handshake to ${nick} dropped before it was sent`),
    });
  }

  // As sendHandshakeReply, for a body made when the line goes (the auto
  // KEYREQ); `null` from `build` sends nothing. `to`, if given, names the nick
  // when the line goes (the peer may have changed nick while it waited); null
  // from it falls back to `nick`. `nothingSent` hears of a line that never
  // went: no body, or dropped.
  private sendHandshakeThunk(
    nick: string,
    kind: string,
    channel: string,
    build: () => string | null,
    to?: () => string | null,
    nothingSent?: () => void,
  ): void {
    if (this.disposed) return;
    const key = `${foldTargetFor(this.network.id, nick)} ${kind} c=${channel}`;
    this.sendPacer.write(
      () => {
        if (this.disposed) return null;
        // The peer just spoke, so with no member list to resolve the handle
        // by (right after a restore), the nick they spoke as.
        const target = (to ? to() : null) ?? nick;
        const body = build();
        if (!body) {
          nothingSent?.();
          return null;
        }
        e2eDbg(() => `→ NOTICE ${target}: ${body.slice(0, 140)}`);
        return this.handshakeLine(target, body);
      },
      {
        key,
        onDropped: () => {
          e2eDbg(() => `handshake to ${nick} dropped before it was sent`);
          nothingSent?.();
        },
      },
    );
  }

  private handshakeLine(nick: string, body: string): string {
    return `NOTICE ${nick} :\x01${body}\x01`;
  }

  // Surface a manager-emitted handshake notice (session established, TOFU
  // warning, accept/enable prompt). Routed to the channel buffer it's about (so
  // the prompt appears where the user is actually typing) when we're in that
  // channel, else the server buffer. Ephemeral: status, not history.
  surfaceE2eNotice(notice: UserNotice, channel?: string): void {
    const inChannel = !!channel && this.isChannelJoined(channel);
    this.publishEphemeral({
      type: 'e2e',
      level: notice.level,
      target: inChannel ? (channel as string) : this.serverTarget(),
      text: notice.text,
    });
  }

  // An inbound `+RPE2E01` chunk we couldn't read. We never persist ciphertext as
  // a message; instead drop a transient hint on the channel (silent for replays,
  // which are just duplicates). A logical message over ~180 bytes arrives as N
  // chunks, each its own undecryptable event — collapse the burst to ONE hint
  // per (channel,peer,kind) within a short window so a long message can't spam N
  // identical lines (#382, review #3).
  surfaceE2eDecryptIssue(
    channel: string,
    nick: string | undefined,
    kind: 'missing-key' | 'rejected' | 'replay' | 'cleartext',
    handshaking = false,
    // Said even inside the dedupe window: a correction of what was just said.
    force = false,
  ): void {
    if (kind === 'replay' || kind === 'cleartext') return;
    const who = nick || 'peer';
    const key = `${channel.toLowerCase()}:${who.toLowerCase()}:${kind}`;
    const now = Date.now();
    if (!force && now - (this.e2eHintAt.get(key) ?? 0) < 5000) return;
    // Bound the map (a churn of distinct peers shouldn't grow it forever).
    if (this.e2eHintAt.size > 500) this.e2eHintAt.clear();
    this.e2eHintAt.set(key, now);
    const text =
      kind === 'missing-key'
        ? handshaking
          ? `establishing an encrypted session with ${who}…`
          : `encrypted message from ${who} — no session key yet (try /e2e handshake ${who})`
        : `could not decrypt a message from ${who}`;
    this.publishEphemeral({
      type: 'e2e',
      level: kind === 'missing-key' ? 'info' : 'warn',
      target: channel,
      text,
    });
  }

  // The peer's `ident@host` from current channel membership (the JOIN/NAMES
  // record), or null if they aren't a visible member or their host isn't known.
  // This is how a user-typed nick maps to the stable keyring identity for
  // /e2e accept|verify|revoke|reverify.
  resolvePeerHandle(channel: string, nick: string): string | null {
    const ch = this.channels.get(channel.toLowerCase());
    const m = ch?.members.get(nick.toLowerCase());
    if (!m || !m.user || !m.host) return null;
    return `${m.user}@${m.host}`;
  }

  // The reverse of resolvePeerHandle: a peer's keyring handle (ident@host) → their
  // CURRENT nick on `channel`, via channel membership. Needed because a REKEY is
  // addressed to a handle but a NOTICE is sent to a nick. Null if they aren't a
  // visible member (e.g. they left between handshake and rotation).
  nickForHandle(channel: string, handle: string): string | null {
    const ch = this.channels.get(channel.toLowerCase());
    if (!ch) return null;
    const want = handle.toLowerCase();
    for (const m of ch.members.values()) {
      if (m.user && m.host && `${m.user}@${m.host}`.toLowerCase() === want) return m.nick;
    }
    return null;
  }

  // Ship any REKEY CTCPs a lazy rotation queued during the just-completed send
  // (see E2eManager.getOrGenerateOutgoingKey). Each goes out as a framed NOTICE to
  // the recipient's current nick on the rotated channel; a recipient who has left
  // is dropped (they re-handshake on next ciphertext if they return).
  flushE2eRekeys(): void {
    if (this.disposed) return;
    for (const r of this.e2eRekeyLines()) this.sendPacer.write(r.build, { onDropped: r.onDropped });
  }

  // The queued REKEYs as queue items, in order, each resolving its nick when
  // it goes: a peer who changed nick while the line waited gets it under the
  // new one, and a peer who left gets nothing (#1149). Never keyed and never
  // capped: a rotation's REKEYs are one ordered group, and the message
  // encrypted under the new key is only readable by a peer who got theirs. One
  // dropped with its socket goes back to the manager's queue for the next
  // send: the session already has the new key, and a peer without it reports
  // authentication failure, which nothing recovers from.
  private e2eRekeyLines(): Array<{ build: () => string | null; onDropped: () => void }> {
    const uid = this.network.user_id;
    const nid = this.network.id;
    const sends = e2eManager.takePendingRekeySends(uid, nid);
    return sends.map((s) => ({
      build: () => {
        if (this.disposed) return null;
        const nick = this.nickForHandle(s.channel, s.targetHandle);
        if (!nick) {
          e2eDbg(() => `rekey drop: no nick for ${s.targetHandle} on ${s.channel}`);
          return null;
        }
        e2eDbg(() => `→ NOTICE ${nick}: ${s.body.slice(0, 140)}`);
        return this.handshakeLine(nick, s.body);
      },
      onDropped: () => e2eManager.putBackRekeySend(uid, nid, s),
    }));
  }

  // Dispatch a `/e2e …` subcommand. All output is ephemeral status routed to the
  // issuing buffer; handshake/accept put real CTCP NOTICEs on the wire. Channels
  // only this phase (#382) — DM contexts are rejected with a hint.
  runE2eCommand(issuingTarget: string, argLine: string): void {
    const uid = this.network.user_id;
    const nid = this.network.id;
    const info = (text: string, level: 'info' | 'warn' = 'info') =>
      this.publishEphemeral({ type: 'e2e', level, target: issuingTarget, text });

    const tokens = argLine
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const sub = (tokens.shift() || 'help').toLowerCase();
    // `#`-prefixed channels only — INCLUDING double-hash names like `##anime`
    // (the `length > 1` guard rejects only a bare lone `#`, which would otherwise
    // persist a junk config row; #382 review #6). Narrower than isChannelContext's
    // `# & ! +`.
    //
    // ⚠⚠ The ORIGINAL reason for that gap is gone: it read "Lurker's message routing treats
    // `&`/`!`/`+` targets as DMs, so they can never be E2E channels here", which #724 falsified —
    // those targets now route as the channels they are. What keeps this `#`-only today is
    // narrower and deliberate: these tokens are an `/e2e` ARGUMENT LINE that mixes channels,
    // nicks and handle masks, and `nonChannel` below is derived by exclusion from this same
    // test. Widening the prefix set would silently reclassify a mask like `+*!*@host` as a
    // channel and drop it from the peer argument — a misparse with security consequences in the
    // one subsystem where that matters most.
    //
    // ⚠ Known asymmetry this leaves, and the reason it is a follow-up rather than a shrug:
    // `isChannelContext` (e2e/context.ts) and the inbound decrypt gate both accept `&local`, so
    // such a channel can RECEIVE ciphertext it can never be configured to decrypt — `/e2e on`
    // there answers "run this from a channel". Widening wants the arg grammar disambiguated
    // first (positional, or an explicit `--channel`), not a wider prefix test.
    const channelToken = tokens.find((t) => t.startsWith('#') && t.length > 1);
    const nonChannel = tokens.filter((t) => !t.startsWith('#'));
    // The channel an op targets: an explicit #arg wins, else the issuing buffer
    // if it's a channel. null when neither is a channel.
    const channel = channelToken ?? (issuingTarget.startsWith('#') ? issuingTarget : null);
    const needChannel = (): string | null => {
      if (!channel) {
        info('/e2e: run this from a channel, or name one (e.g. /e2e on #chan)', 'warn');
        return null;
      }
      return channel;
    };
    const peer = nonChannel[0];
    const needPeer = (): string | null => {
      if (!peer) {
        info(`/e2e ${sub}: needs a nick (e.g. /e2e ${sub} alice)`, 'warn');
        return null;
      }
      return peer;
    };
    const resolveOrWarn = (chan: string, nickOrHandle: string): string | null => {
      // A literal ident@host (from a TOFU warning or /e2e list) is the keyring
      // identity itself — use it as-is so you can act on a peer who has LEFT the
      // channel (and so nick→handle resolution isn't required). A bare nick is
      // still resolved against current channel membership.
      if (nickOrHandle.includes('@')) return nickOrHandle;
      const handle = this.resolvePeerHandle(chan, nickOrHandle);
      if (!handle) {
        info(
          `couldn't resolve ${nickOrHandle} on ${chan} — pass their ident@host instead (see /e2e list -all)`,
          'warn',
        );
      }
      return handle;
    };
    // The accept/verify/revoke/reverify subcommands all need the same triple:
    // a channel, a peer nick, and that nick resolved to its keyring handle. One
    // helper collapses the repeated needChannel→needPeer→resolveOrWarn ladder
    // (#382, review #12) — each warns + returns null on the first missing piece.
    const chanNickHandle = (): { chan: string; nick: string; handle: string } | null => {
      const chan = needChannel();
      if (!chan) return null;
      const nick = needPeer();
      if (!nick) return null;
      const handle = resolveOrWarn(chan, nick);
      if (!handle) return null;
      return { chan, nick, handle };
    };

    switch (sub) {
      case 'on':
      case 'enable': {
        const chan = needChannel();
        if (!chan) return;
        const modeToken = nonChannel[0];
        // A present-but-unknown mode token is a typo (e.g. `quite`) — reject it
        // instead of silently falling back to `normal` and reporting success
        // (parity with the validated `/e2e mode`). Absent token → default normal.
        if (
          modeToken !== undefined &&
          !['auto', 'auto-accept', 'normal', 'quiet'].includes(modeToken.toLowerCase())
        ) {
          info(`/e2e on: unknown mode '${modeToken}' — use auto | normal | quiet`, 'warn');
          return;
        }
        const mode = parseE2eMode(modeToken);
        // One scheme a channel (#1607): a line can only be written one way.
        if (fishManager.hasKey(uid, nid, chan)) {
          info(`${chan} has a FiSH key. Remove it first: /delkey ${chan}`, 'warn');
          return;
        }
        if (e2eManager.setChannelConfig(uid, nid, chan, true, mode)) {
          info(
            `encryption enabled on ${chan} (mode: ${mode}). Start a session: /e2e handshake <nick>`,
          );
        } else {
          info(`failed to enable encryption on ${chan}`, 'warn');
        }
        return;
      }
      case 'off':
      case 'disable': {
        const chan = needChannel();
        if (!chan) return;
        const existing = getE2eChannelConfig(uid, nid, chan);
        const mode: ChannelMode = existing?.mode ?? 'normal';
        if (e2eManager.setChannelConfig(uid, nid, chan, false, mode)) {
          info(`encryption disabled on ${chan}`);
        } else {
          info(`failed to disable encryption on ${chan}`, 'warn');
        }
        return;
      }
      case 'handshake':
      case 'hs': {
        const chan = needChannel();
        if (!chan) return;
        const nick = needPeer();
        if (!nick) return;
        const peerHandle = this.resolvePeerHandle(chan, nick) ?? undefined;
        const body = e2eManager.buildKeyReq(uid, nid, chan, peerHandle);
        if (!body) {
          info(`couldn't build a handshake (is your identity available?)`, 'warn');
          return;
        }
        this.sendHandshakeReply(nick, body);
        info(`handshake sent to ${nick} on ${chan} — waiting for their key…`);
        return;
      }
      case 'accept': {
        const r = chanNickHandle();
        if (!r) return;
        const outcome = e2eManager.acceptPending(uid, nid, r.handle, r.chan);
        for (const reply of outcome.replies) this.sendHandshakeReply(r.nick, reply);
        if (outcome.notice) info(outcome.notice.text, outcome.notice.level);
        else info(`accepted ${r.nick} — encrypted session set up on ${r.chan}`);
        return;
      }
      case 'fingerprint':
      case 'fp': {
        const id = e2eManager.getIdentity(uid);
        if (!id) {
          info('your encryption identity is unavailable', 'warn');
          return;
        }
        info(`your fingerprint: ${id.fingerprintHex}`);
        info(`   verify words: ${id.sas}`);
        return;
      }
      case 'verify': {
        const r = chanNickHandle();
        if (!r) return;
        const me = e2eManager.getIdentity(uid);
        const v = e2eManager.verifyInfo(uid, nid, r.handle);
        if (!v) {
          info(`no known encryption key for ${r.nick}`, 'warn');
          return;
        }
        // Side-by-side so the user can read both out-of-band and compare, with the
        // MitM remediation spelled out (mirrors repartee's verify block).
        info(`verify ${r.nick} — compare BOTH out-of-band (call/Signal), then trust:`);
        if (me) info(`   you:  ${me.fingerprintHex.slice(0, 16)}…  ${me.sas}`);
        info(`   ${r.nick}:  ${v.fingerprintHex.slice(0, 16)}…  ${v.sas}  (${v.status})`);
        info(
          `   if they DON'T match, a MitM may be in progress — /e2e forget -all ${r.nick}`,
          'warn',
        );
        return;
      }
      case 'revoke': {
        const r = chanNickHandle();
        if (!r) return;
        const ok = e2eManager.revokePeer(uid, nid, r.handle);
        info(
          ok
            ? `revoked ${r.nick} — they can't read your future messages`
            : `nothing to revoke for ${r.nick}`,
        );
        return;
      }
      case 'unrevoke': {
        const r = chanNickHandle();
        if (!r) return;
        const ok = e2eManager.unrevokePeer(uid, nid, r.handle);
        info(ok ? `unrevoked ${r.nick} — trust restored` : `${r.nick} isn't revoked`);
        return;
      }
      case 'rotate': {
        const chan = needChannel();
        if (!chan) return;
        const ok = e2eManager.rotateChannel(uid, nid, chan);
        info(
          ok
            ? `rotating ${chan}'s key — your trusted peers get the fresh key on your next message`
            : `nothing to rotate on ${chan} (no encrypted session yet)`,
        );
        return;
      }
      case 'decline': {
        const r = chanNickHandle();
        if (!r) return;
        const ok = e2eManager.declinePeer(uid, nid, r.handle, r.chan);
        info(ok ? `declined ${r.nick} on ${r.chan}` : `nothing pending from ${r.nick}`);
        return;
      }
      case 'reverify': {
        const r = chanNickHandle();
        if (!r) return;
        const outcome = e2eManager.reverifyPeer(uid, nid, r.handle);
        if (outcome.kind === 'applied') {
          info(
            outcome.change === 'fingerprint-changed'
              ? `reverified ${r.nick}: key changed ${outcome.oldFpHex.slice(0, 16)}… → ${outcome.newFpHex.slice(0, 16)}…, now trusted`
              : `reverified ${r.nick}: re-pinned their key under the new handle, now trusted`,
          );
        } else if (outcome.kind === 'cleared') {
          info(`forgot ${outcome.cleared} record(s) for ${r.nick} — re-handshake to re-pin`);
        } else {
          info(`nothing to reverify for ${r.nick}`);
        }
        return;
      }
      case 'forget': {
        // Accepts a nick OR a literal ident@host, so you can clear a peer who has
        // LEFT the channel (the case nick→handle resolution can't reach). `-all`
        // forgets them everywhere (drops the identity pin); without it, just this
        // channel's session. Mirrors repartee's /e2e forget [-all].
        const all = nonChannel.some((t) => t.toLowerCase() === '-all');
        const target = nonChannel.find((t) => t.toLowerCase() !== '-all');
        if (!target) {
          info(
            '/e2e forget [-all] <nick|handle> — pass the ident@host for a peer who left; -all clears every channel',
            'warn',
          );
          return;
        }
        const handle = resolveOrWarn(channel ?? '', target);
        if (!handle) return;
        if (all) {
          const cleared = e2eManager.forgetPeer(uid, nid, handle);
          info(
            cleared > 0
              ? `forgot ${handle} everywhere — cleared ${cleared} record(s); re-handshake to start fresh`
              : `nothing remembered for ${handle}`,
          );
        } else {
          const chan = needChannel();
          if (!chan) return;
          const had = e2eManager.forgetPeerOnChannel(uid, nid, handle, chan);
          info(
            had
              ? `forgot ${handle} on ${chan} — re-handshake to start fresh`
              : `nothing remembered for ${handle} on ${chan} (try -all for the identity pin)`,
          );
        }
        return;
      }
      case 'mode': {
        const chan = needChannel();
        if (!chan) return;
        const token = (nonChannel[0] || '').toLowerCase();
        if (!['auto', 'auto-accept', 'normal', 'quiet'].includes(token)) {
          info(`/e2e mode <auto|normal|quiet>`, 'warn');
          return;
        }
        const mode = parseE2eMode(token);
        // Setting a mode turns /e2e on where it was not: the same one scheme
        // a channel as `/e2e on` (#1607).
        if (fishManager.hasKey(uid, nid, chan)) {
          info(`${chan} has a FiSH key. Remove it first: /delkey ${chan}`, 'warn');
          return;
        }
        if (e2eManager.setChannelMode(uid, nid, chan, mode)) {
          info(`${chan} mode set to ${mode}`);
        } else {
          info(`failed to set mode on ${chan}`, 'warn');
        }
        return;
      }
      case 'list': {
        if (nonChannel.some((t) => t.toLowerCase() === '-all')) {
          const { peers, sessions } = e2eManager.listKeyring(uid, nid);
          info(`E2E keyring — ${peers.length} peer(s), ${sessions.length} session(s)`);
          if (!peers.length) info('   (no remembered peers)');
          for (const p of peers) {
            info(`   ${p.handle}  [${p.status}]  ${p.fingerprintHex.slice(0, 16)}…`);
          }
          for (const s of sessions) info(`   ${s.channel}  ${s.handle}  [${s.status}]`);
          return;
        }
        const chan = needChannel();
        if (!chan) return;
        const peers = e2eManager.listChannelPeers(uid, nid, chan);
        if (!peers.length) {
          info(`${chan}: no trusted peers yet — /e2e accept <nick> after a handshake`);
          return;
        }
        info(`${chan}: ${peers.length} trusted peer(s)`);
        for (const p of peers) {
          info(`   ${p.handle}  [${p.status}]  ${p.fingerprintHex.slice(0, 16)}…`);
        }
        return;
      }
      case 'autotrust': {
        const op = (tokens[0] || '').toLowerCase();
        if (op === 'list') {
          const rules = e2eManager.listAutotrust(uid, nid);
          if (!rules.length) {
            info('no autotrust rules');
            return;
          }
          info(`autotrust rules (${rules.length}):`);
          for (const ru of rules) info(`   ${ru.scope}  ${ru.handlePattern}`);
          return;
        }
        if (op === 'add') {
          const scope = tokens[1];
          const pattern = tokens[2];
          if (!scope || !pattern) {
            info('/e2e autotrust add <scope> <pattern>  (scope = global or #chan)', 'warn');
            return;
          }
          // The matcher only honors scope='global' or scope=<#channel>
          // (db/e2e.ts matchAutotrustStmt), so reject anything else up front
          // rather than storing a rule that can never match (a dead rule the
          // user is told was "added").
          // ⚠ `#`-only on purpose (#724), but NOT for the reason it might look like:
          // `matchAutotrustStmt` (db/e2e.ts) is `scope = 'global' OR scope = ?`, a prefix-agnostic
          // exact match that would happily match `&local`. What makes a non-`#` scope dead is
          // upstream — `effectiveMode` gates on `getChannelConfig(...).enabled`, and `/e2e on`
          // above cannot enable a non-`#` channel. So this validator stays aligned with `/e2e on`;
          // widen the two together, and look at the config gate rather than the SQL.
          if (scope.toLowerCase() !== 'global' && !(scope.startsWith('#') && scope.length > 1)) {
            info(
              `/e2e autotrust add: scope must be 'global' or a #channel (got '${scope}')`,
              'warn',
            );
            return;
          }
          info(
            e2eManager.addAutotrust(uid, nid, scope, pattern)
              ? `autotrust added: ${scope} ${pattern}`
              : 'failed to add autotrust rule',
            'info',
          );
          return;
        }
        if (op === 'remove') {
          const pattern = tokens[1];
          if (!pattern) {
            info('/e2e autotrust remove <pattern>', 'warn');
            return;
          }
          const removed = e2eManager.removeAutotrust(uid, nid, pattern);
          info(
            removed > 0
              ? `removed ${removed} autotrust rule(s) matching ${pattern}`
              : `no autotrust rule matching ${pattern}`,
          );
          return;
        }
        info('/e2e autotrust <list|add|remove>', 'warn');
        return;
      }
      case 'status': {
        const id = e2eManager.getIdentity(uid);
        if (id) {
          info(`your fingerprint: ${id.fingerprintHex}`);
          info(`   verify words: ${id.sas}`);
        } else {
          info('encryption identity unavailable', 'warn');
        }
        if (channel) {
          const st = e2eManager.channelStatus(uid, nid, channel);
          info(
            st?.enabled
              ? `${channel}: encryption ON (mode: ${st.mode}, peers: ${st.peers})`
              : `${channel}: encryption off`,
          );
        }
        return;
      }
      case 'help':
      case '?': {
        for (const line of [
          '/e2e commands:',
          '   on [#chan] [auto|normal|quiet] · off [#chan] · mode <auto|normal|quiet>',
          '   handshake <nick> · accept <nick> · decline <nick>',
          '   revoke <nick> · unrevoke <nick> · reverify <nick> · rotate [#chan]',
          '   forget [-all] <nick|handle> · verify <nick> · fingerprint',
          '   status · list [-all]',
          '   autotrust <list | add <scope> <pattern> | remove <pattern>>',
          '   export (download keyring) · import (upload + replace keyring)',
        ]) {
          info(line);
        }
        return;
      }
      default:
        info(`/e2e: unknown subcommand '${sub}' — try /e2e help`, 'warn');
    }
  }

  // --- IRCv3 draft/multiline (#381) ------------------------------------------
  // Send a multi-line compose as one logical message on servers that support
  // the cap pair (e.g. Ergo), and reassemble the same from peers, with a clean
  // fallback to per-line splitting everywhere else.

  // The server's advertised limits for a multiline batch, or null when multiline
  // isn't usable here: the cap trio (batch + draft/multiline + message-tags —
  // the batch reference rides a message tag, so framing is impossible without
  // it) wasn't negotiated, or the advertised max-bytes is below one full wire
  // line (MESSAGE_MAX_BYTES) and so can't carry a single PRIVMSG inside a batch.
  // In either case the send path falls back to the legacy splitter rather than
  // framing batches the server would FAIL+drop. An omitted dimension defaults
  // conservatively; once non-null, the body always rides batches (spanning as
  // many as the limits require), never the legacy path.
  multilineLimits(): MultilineLimits | null {
    const cap = this.client.network?.cap as
      | { enabled?: string[]; available?: Map<string, string> }
      | undefined;
    const enabled = cap?.enabled ?? [];
    if (
      !enabled.includes('batch') ||
      !enabled.includes('draft/multiline') ||
      !enabled.includes('message-tags')
    ) {
      return null;
    }
    let maxBytes = 4096;
    let maxLines = 24;
    const advertised = cap?.available?.get('draft/multiline') ?? '';
    for (const part of advertised.split(',')) {
      const [key, val] = part.split('=');
      const n = Number(val);
      if (!Number.isFinite(n) || n <= 0) continue;
      if (key === 'max-bytes') maxBytes = n;
      else if (key === 'max-lines') maxLines = n;
    }
    if (maxBytes < MESSAGE_MAX_BYTES) return null;
    return { maxBytes, maxLines };
  }

  // Whether this connection negotiated the draft/multiline cap pair. The caller
  // gates multi-line plain sends on this; over-budget bodies don't fall back to
  // raw splitting, they just span multiple batches (see sendMultiline).
  supportsMultiline(): boolean {
    return this.multilineLimits() != null;
  }

  // echo-message ACKed: the server reflects our own PRIVMSG/NOTICE/TAGMSG back,
  // the send path skips its optimistic publish, and the message handler adopts
  // the reflection as the persisted self row (real msgid + server time, #450).
  // When false, ircManager keeps the optimistic local publish and reflections
  // stay deduped — the pre-echo-message behavior.
  //
  // The socket-liveness check is load-bearing: irc-framework clears cap.enabled
  // only on the NEXT 'connecting' event, not on socket close, and its write()
  // silently discards lines on a dead socket. Without the check, a send during
  // the disconnect/backoff window would skip the optimistic publish AND never
  // get an echo — silently lost while send() returns true. Disconnected falls
  // back to the optimistic publish, matching pre-echo behavior.
  // The hole the engine reported in its backlog (#1283): every channel we
  // are in and every DM a TARGETS names, from the newest row stored before
  // the attach to the first row the kept backlog stored. Left pending while
  // the cap is not negotiated yet (a held socket from before 2.7.0 asks for
  // it on the restore; the ACK may land after `live`), and run by the ACK.
  private fillBacklogGap(): void {
    const gap = this.backlogGap;
    if (!gap || !this.capEnabled('draft/chathistory')) return;
    this.backlogGap = null;
    const kept = gap.firstKeptAt ? Date.parse(gap.firstKeptAt) : NaN;
    this.chathistory.gap(
      [...this.channels.values()].map((ch) => ch.name),
      Number.isFinite(kept) ? Math.min(gap.at, kept) : gap.at,
      this.quietly(() => newestConversationTimes(this.network.id, gap.maxId), new Map()),
    );
  }

  // Whether the network ACKed a cap this app asked for.
  private capEnabled(name: string): boolean {
    const cap = this.client.network?.cap as { enabled?: string[] } | undefined;
    return !!cap?.enabled?.includes(name);
  }

  // A read whose failure must cost nothing but the read: the fallback, and a
  // line in the log.
  private quietly<T>(read: () => T, fallback: T): T {
    try {
      return read();
    } catch (e) {
      console.warn(`[network ${this.network.id}] read failed:`, (e as Error)?.message || e);
      return fallback;
    }
  }

  // History gap-fill (#1283): what the server says to the request on the wire.
  // The reply router owns the request itself — its batch is the reply, and a
  // FAIL ends it (replyRouter.ts) — so this only feeds the walk what it needs
  // to decide the next page, and keeps the record of a refusal.
  // The history replay batch a delivered line came out of (#1283): a page
  // the backfill asked for, or a playback pushed at attach. Null for a live
  // line. irc-framework puts the batch on most payloads; a TOPIC or INVITE
  // carries only the tag, read against the batches being delivered
  // (replayBatches).
  private replayBatchRef(event: Record<string, unknown>): string | null {
    const batch = event.batch as { id?: string; type?: string } | undefined;
    if (batch?.type) return isHistoryReplayBatch(batch.type) && batch.id ? batch.id : null;
    const ref = (event.tags as Record<string, string> | undefined)?.batch;
    return ref && this.replayBatches.has(ref) ? ref : null;
  }

  // The channel a replayed QUIT or NICK is about: the line names none, the
  // batch's target does.
  private static replayBatchTarget(event: Record<string, unknown>): string | undefined {
    return (event.batch as { params?: string[] } | undefined)?.params?.[0];
  }

  // An event out of a history replay batch (#1283) — a JOIN, PART, QUIT,
  // KICK, NICK, TOPIC or MODE of the window, which draft/event-playback has
  // the page carry as the lines they were — stored as the row its live
  // handler writes, so history reads as if we had been there. Marked
  // `replay`: never a notification, placed by its time, and deduped like a
  // replayed line (an event row carries no msgid, so alreadyPersisted's
  // probe, the same type, nick and text within seconds — which also drops
  // the live rows a window's edges repeat). It moves no state: the rejoin's
  // NAMES, 332 and 324 say where the channel stands now, and a replayed PART
  // would drop a member who is there, a replayed JOIN add one who left, a
  // replayed TOPIC put an old one back. Our own are left out, as the bouncer
  // leaves them out of a page it serves: the rejoin's JOIN row is written
  // live, and our QUIT before it is the outage itself. `about` names the
  // nicks the event is of.
  private storeReplayedEvent(
    ref: string,
    row: IrcEvent & { target: string },
    about: Array<string | undefined>,
  ): void {
    if (about.some((n) => !!n && this.isSelfNick(n))) return;
    const target = canonicalChannelTarget(row.target, this.channels) ?? row.target;
    this.publish({
      ...row,
      target,
      replay: true,
      ...(this.chathistory.isOurs(ref) ? { replayAsked: true } : {}),
    });
  }

  private onChathistoryLine(command: string, params: string[], tags: Record<string, string>): void {
    if (command === 'BATCH') {
      const ref = params[0] ?? '';
      if (!ref.startsWith('+')) return;
      this.chathistory.onBatchStart(
        ref.slice(1),
        params[1] ?? '',
        params[2],
        'draft/chathistory-end' in tags,
      );
      return;
    }
    if (command === 'CHATHISTORY') {
      // `CHATHISTORY TARGETS <target> <time>`, inside the TARGETS batch.
      if ((params[0] ?? '').toUpperCase() === 'TARGETS' && tags.batch) {
        this.chathistory.onTargetsLine(tags.batch, params[1] ?? '', params[2] ?? '');
      }
      return;
    }
    // FAIL CHATHISTORY <code> <sub> [<target>] :<text>. INVALID_TARGET and
    // MESSAGE_ERROR are a network declining one conversation (a DM it keeps
    // no store for, soju's bouncer connection); anything else names a request
    // this code made wrong, and is worth a louder line.
    const code = (params[1] ?? '').toUpperCase();
    const text = params[params.length - 1] ?? '';
    const about = params.length > 4 ? ` ${params[3]}` : '';
    const quiet = code === 'INVALID_TARGET' || code === 'MESSAGE_ERROR';
    this.logNet(`History backfill refused (${code}${about}): ${text}`, quiet ? 'info' : 'warn');
  }

  echoActive(): boolean {
    if (!this.client.connected) return false;
    const cap = this.client.network?.cap as { enabled?: string[] } | undefined;
    return !!cap?.enabled?.includes('echo-message');
  }

  // FiSH (#1607), for one incoming PRIVMSG, /me or NOTICE. Returns what the
  // row is flagged with, having put the plaintext in `event.message` when the
  // line was read; null when the line was a key exchange and is dealt with.
  //
  // The key is the channel's, or a DM's peer's: on our own echo that is who it
  // was sent to, on anyone else's line who sent it.
  private readFish(
    event: Record<string, unknown>,
    replay: boolean,
  ): { fish?: true; fishFailed?: true; fishPlain?: true } | null {
    const nick = event.nick as string | undefined;
    const target = event.target as string | undefined;
    const message = event.message;
    if (!nick || !target || typeof message !== 'string') return {};
    const uid = this.network.user_id;
    const nid = this.network.id;
    const self = this.isSelfNick(nick);
    const inChannel = isChannelTarget(target);
    if (event.type === 'notice' && !inChannel && !replay && parseDh1080(message)) {
      // The echo of our own half (echo-message): not a line to keep.
      if (self) return null;
      // Someone the user ignores gets no answer, and no key: their NOTICE
      // goes on as any other of theirs does.
      if (this.ctcpSenderIgnored(nick, event)) return {};
      // An answer costs a modular exponentiation and a row: bounded per peer.
      if (!this.ctcpLimiter.allowIncoming(this.ctcpPeerKey(event))) return null;
      const outcome = fishManager.handleKeyx(uid, nid, nick, message);
      if (outcome.kind === 'keyed') {
        if (outcome.reply) this.raw(`NOTICE ${nick} :${outcome.reply}`, 'lurker');
        const mode = outcome.modeOpen ? '' : ` (${outcome.mode.toUpperCase()})`;
        this.publishEphemeral({
          type: 'e2e',
          level: 'info',
          target: this.canonicalDmTarget(nick),
          text: `FiSH key exchanged with ${nick}${mode}. Messages with them are encrypted.`,
        });
      } else if (outcome.kind === 'held') {
        this.publishEphemeral({
          type: 'e2e',
          level: 'warn',
          target: this.canonicalDmTarget(nick),
          text: `${nick} asked to exchange a new FiSH key, and already has one here. To replace it: /keyx ${nick}`,
        });
      } else if (outcome.kind === 'refused') {
        this.publishEphemeral({
          type: 'e2e',
          level: 'warn',
          target: this.canonicalDmTarget(nick),
          text: `FiSH key exchange with ${nick} failed: ${outcome.reason}.`,
        });
      }
      return null;
    }
    const read = fishManager.incoming(
      uid,
      nid,
      inChannel || self ? target : nick,
      message,
      !self && !replay,
    );
    if (read.kind === 'decrypted') {
      event.message = read.text;
      return { fish: true };
    }
    if (read.kind === 'failed') return { fishFailed: true };
    return read.keyed ? { fishPlain: true } : {};
  }

  // A TOPIC being set on a channel with a FiSH key goes out encrypted, as a
  // FiSH client sends it (#1607). Here, in raw(), because that is the one
  // place a topic goes through: /topic and the set_topic verb both write the
  // line. A bare `TOPIC #chan` asks, and `TOPIC #chan :` clears: neither has
  // text to encrypt.
  //
  // Null: not sent. Ciphertext is longer than the text, and one the network
  // cuts to its TOPICLEN is a topic nobody can read.
  private fishTopicLine(line: string): string | null {
    // With client tags ahead of it, and a one-word topic without its colon:
    // both are what a bouncer client's line can look like.
    const m = /^((?:@\S+ +)?)TOPIC +(\S+) +(?::(.+)|([^\s:]\S*))$/i.exec(line);
    if (!m) return line;
    const tags = m[1] ?? '';
    const channel = m[2]!;
    const topic = m[3] ?? m[4]!;
    const out = fishManager.outgoing(this.network.user_id, this.network.id, channel, topic);
    if (out.unreadable) {
      this.publish({
        type: 'error',
        target: channel,
        text: `Topic not set: the FiSH key for ${channel} can’t be read. Set it again with /setkey.`,
      });
      return null;
    }
    if (!out.key) return `${tags}TOPIC ${channel} :${out.text}`;
    const sealed = fishManager.encrypt(out.key, out.text);
    const limit = Number(this.client.network?.supports?.('TOPICLEN'));
    if (Number.isFinite(limit) && limit > 0 && sealed.length > limit) {
      const room = fishManager.maxPlainBytes(out.key, limit);
      this.publish({
        type: 'error',
        target: channel,
        text: `Topic not set: encrypted, it is longer than this network allows. About ${room} characters fit.`,
      });
      return null;
    }
    return `${tags}TOPIC ${channel} :${sealed}`;
  }

  // Register an E2E ciphertext line just written to the wire, so the message
  // handler can recognize its echo BY CONTENT. Matching on content instead of
  // re-checking channel E2E state at echo time closes the /e2e-off race: state
  // can flip inside the send→echo RTT window, but the set of lines we sent
  // cannot. TTL matches the bouncer's pendingEcho window; cap is a flood
  // backstop (oldest dropped — worst case a stale echo is adopted as text,
  // never lost).
  noteSentCiphertext(line: string): void {
    const now = Date.now();
    const keep = this.sentCiphertext.filter((e) => now - e.at <= SENT_CIPHERTEXT_TTL_MS);
    keep.push({ line, at: now });
    if (keep.length > SENT_CIPHERTEXT_MAX) keep.splice(0, keep.length - SENT_CIPHERTEXT_MAX);
    this.sentCiphertext = keep;
  }

  // True (and consumes the entry) iff `line` is a ciphertext line we recently
  // sent. Consuming keeps a repeated identical ciphertext (can't happen — the
  // wire format nonces every chunk — but cheap insurance) from matching twice.
  consumeSentCiphertext(line: string): boolean {
    const idx = this.sentCiphertext.findIndex((e) => e.line === line);
    if (idx === -1) return false;
    this.sentCiphertext.splice(idx, 1);
    return true;
  }

  // Fold a DM name to the existing buffer row's casing so an echo/notice
  // sourced as "ChanServ" doesn't fork history from a "chanserv" buffer the
  // user started (#289). Falls back to the given casing for first contact.
  canonicalDmTarget(name: string): string {
    return getBuffer(this.network.user_id, this.network.id, name)?.target ?? name;
  }

  // Where a notice between us and `peer` is stored, per chat.notice_buffer
  // (#1174, WeeChat's irc.look.notice_as_pv):
  //   private → the peer's buffer, made if there is none (#439)
  //   auto    → the peer's buffer if it is open, the server buffer if not
  //             (the default)
  //   server  → the server buffer
  // "Open" is the buffer's own row, never a guess from its history: that guess
  // is what #439 took out. A closed buffer is not open, so under auto its
  // notice is the server buffer's one copy and the closed-buffer mirror has
  // nothing to do.
  noticeHome(peer: string): string {
    const mode = cachedSetting(this.network.user_id, 'chat.notice_buffer');
    if (mode === 'server') return this.serverTarget();
    if (mode === 'auto' && getBufferState(this.network.user_id, this.network.id, peer) !== 'open') {
      return this.serverTarget();
    }
    return this.canonicalDmTarget(peer);
  }

  // Whether an ignore hides this sender's notice to us. Judged as the line it
  // is in their buffer, as dccSenderIgnored judges a request.
  private noticeSenderIgnored(nick: string, event: Record<string, unknown>, text: string): boolean {
    try {
      return evaluateIgnores(
        ignoreRulesService.getCompiled(this.network.user_id, this.network.id),
        { nick, userhost: buildUserhost(event), target: nick, text, type: 'notice', isDm: true },
      ).hide;
    } catch (e) {
      console.warn('[notice] ignore check failed:', (e as Error)?.message || e);
      return false;
    }
  }

  // Our own notice to `peer`, when its row does not go in their buffer: it is
  // the server buffer's, and says who it was for, as WeeChat's "Notice -> bob"
  // does, since the buffer no longer does. Null when it goes in the peer's
  // buffer as sent.
  // `sentTo` is the line as it went: kept with the row (extractExtras), and
  // what the bouncer gives its clients (dispatchIrcEvent).
  // Only for one nick: `@#room`, `bob,#room` and a mask are not a buffer's
  // peer, and go where they went before. `notable` false: a line we wrote
  // is not news in the server buffer.
  ownNoticeElsewhere(peer: string, text: string): MovedNotice | null {
    if (!isSinglePeerTarget(peer)) return null;
    if (this.noticeHome(peer) !== this.serverTarget()) return null;
    return {
      target: this.serverTarget(),
      text: `→ ${peer}: ${text}`,
      sentTo: { target: peer, text },
      notable: false,
    };
  }

  // Where a refusal of what we sent `target` belongs: with the row, so the
  // server buffer for a notice kept there (#1174).
  // Only for a send still in the window a refusal is attributed in: the entry
  // outlives it until the next send prunes it.
  private sendErrorHome(target: string): string {
    const shownIn = this.lastUserSendAt.get(target.toLowerCase())?.shownIn;
    return shownIn && this.recentUserSend(target) ? shownIn : target;
  }

  // A notice between us and one nick, as it was on the wire: who, and the
  // words. A line history brings back is looked for by these, since its row
  // may be their buffer's or the server buffer's, whichever this copy resolves
  // to (alreadyPersisted).
  // Null for any other line.
  private noticeBetween(event: IrcEvent): { peer: string; text: string } | null {
    if (event.type !== 'notice') return null;
    const sentTo = event.sentTo as { target: string; text: string } | undefined;
    if (sentTo) return { peer: sentTo.target, text: sentTo.text };
    const target = event.target as string;
    const text = (event.text as string | undefined) ?? '';
    if (isChannelTarget(target)) return null;
    const peer = event.self ? target : (event.nick as string | undefined);
    if (!peer || peer === this.serverTarget() || !isSinglePeerTarget(peer)) return null;
    return { peer, text };
  }

  // The draft/multiline batches `text` to `target` goes out as, or null when it
  // goes as plain PRIVMSGs: the network lacks the cap, or the body is one line
  // that fits one PRIVMSG. A body that is more than one PRIVMSG — several
  // lines, or one line the wire splitter cuts — is a batch, so the room sees
  // one message (concat continuations for the long line) rather than lines it
  // reads interleaved with its own chatter. The ONE gate for the send path and
  // for the bouncer's echo keys, which must name the self echo the send will
  // publish (one per batch: reassembleMultiline of it). An edge newline alone
  // ("hello\n") is not a batch — splitMultiline trims it — and the client's
  // multilineMessageCount gates on the same two conditions. (#381)
  outboundBatches(target: string, text: string): MultilineWireMessage[][] | null {
    const limits = this.multilineLimits();
    if (!limits) return null;
    const budget = this.textBudget('PRIVMSG', target);
    // The common case, cheap: one line that fits.
    if (!hasInteriorNewline(text) && Buffer.byteLength(text, 'utf8') <= budget) return null;
    const batches = partitionMultiline(text, limits, budget);
    // Blank lines only, or one line that fits once the edges are trimmed.
    if (batches.length === 0 || (batches.length === 1 && batches[0].length <= 1)) return null;
    return batches;
  }

  // Send `text` as one-or-more draft/multiline batches: each is BATCH +ref …
  // one tagged PRIVMSG per line … BATCH -ref. The body is partitioned to the
  // server's max-lines / max-bytes, so a big paste lands as N logical messages
  // rather than N raw lines. Blank lines are preserved (an empty trailing param
  // round-trips as a blank line); an over-long single line is byte-split with
  // draft/multiline-concat on the continuations so the receiver rejoins it with
  // no spurious newline. Returns the per-batch display text so the caller can
  // echo one self bubble per batch, matching what the channel sees. All lines
  // go through raw() so embedded CR/LF/NUL is stripped. (#381)
  // `tags` (a reply's) go on the first batch's BATCH line, where the spec puts
  // a multiline message's client-only tags; a paste that needs several batches
  // is several messages, and only the first is the reply.
  // Each batch is one unit of the outbound queue (#1149): its lines go back
  // to back, since the message shows for no one until `BATCH -`, and the
  // queue charges for it after, as a server bills a batch (sendPacer.ts).
  // `batches` is outboundBatches(target, text), passed when the caller has
  // gated on it already; nothing is sent, and [] returned, where that is null.
  sendMultiline(
    target: string,
    text: string,
    tags?: Record<string, string> | null,
    hooks?: LineHooks,
    batches = this.outboundBatches(target, text),
    row?: (echo: string, index: number) => void,
  ): string[] {
    if (!batches) return [];
    if (isDmTargetName(target)) this.trackDmPeer(target);
    this.typingOver(target, false);
    const echoes: string[] = [];
    let batchTags = tags ? IRC.MessageTags.encode(tags) : '';
    // eslint-disable-next-line no-control-regex
    const clean = (line: string) => line.replace(/[\u000d\u000a\u0000]/g, '');
    for (const batch of batches) {
      const ref = randomBytes(8).toString('hex');
      const lines = [
        clean(`${batchTags ? `@${batchTags} ` : ''}BATCH +${ref} draft/multiline ${target}`),
      ];
      batchTags = '';
      for (const line of batch) {
        const tag = line.concat ? `batch=${ref};draft/multiline-concat` : `batch=${ref}`;
        lines.push(clean(`@${tag} PRIVMSG ${target} :${line.content}`));
      }
      lines.push(`BATCH -${ref}`);
      const echo = reassembleMultiline(batch);
      const index = echoes.push(echo) - 1;
      const held = this.holdSend(target, 'privmsg', echo, row && (() => row(echo, index)));
      this.sendPacer.unit(lines, {
        target,
        onSent: () => {
          this.noteUserSend(target);
          try {
            hooks?.sent?.(echo);
          } finally {
            held.sent();
          }
        },
        onDropped: (why) => {
          held.dropped();
          this.reportNotSent(target, echo, why);
          hooks?.dropped?.(echo, why);
        },
      });
      held.wrote();
    }
    return echoes;
  }

  // Buffer one PRIVMSG of an inbound draft/multiline batch, keyed by its batch
  // reference. Lines join with '\n' except where draft/multiline-concat says to
  // glue with none. flushMultiline emits the reassembled message on batch end.
  accumulateMultiline(event: Record<string, unknown>): void {
    const id = (event.batch as { id?: string } | undefined)?.id;
    // irc-framework always sets batch.id alongside batch.type, so a multiline
    // event without an id can't occur; guard rather than re-dispatch (which
    // would be 'message' re-entrancy) and move on.
    if (!id) return;
    const line = (event.message as string | undefined) ?? '';
    const existing = this.multilineBatches.get(id);
    if (!existing) {
      // Graft the BATCH start line's msgid/@time/+reply (stashed by the raw
      // handler) onto the retained first fragment: inner fragments carry only
      // the batch ref, so without this every multiline row loses its msgid and
      // falls back to receive time. Fragment-level tags win if a server sets both.
      const batchTags = this.multilineBatchTags.get(id);
      if (batchTags) {
        this.multilineBatchTags.delete(id);
        let tags = event.tags as Record<string, string> | undefined;
        if (batchTags.msgid && !tags?.msgid && !tags?.['draft/msgid']) {
          tags = { ...tags, msgid: batchTags.msgid };
        }
        if (batchTags.reply && !replyMsgidFromTags(tags)) {
          tags = { ...tags, '+reply': batchTags.reply };
        }
        if (batchTags.context && !channelContextTag(tags)) {
          tags = { ...tags, ...batchTags.context };
        }
        event = {
          ...event,
          // normalizeEventTime accepts the raw ISO tag string.
          time: event.time ?? batchTags.time,
          tags,
        };
      }
      // Without server-time the message would be stored when the batch ends,
      // but each fragment is relayed with the time it arrived. The first
      // fragment's time lets a MARKREAD naming any of them reach the stored row.
      if (event.time == null && this.lineArrivedAt) {
        event = { ...event, time: this.lineArrivedAt.getTime() };
      }
      this.multilineBatches.set(id, { event, text: line });
      return;
    }
    const tags = event.tags as Record<string, string> | undefined;
    const concat = !!tags && 'draft/multiline-concat' in tags;
    existing.text += concat ? line : `\n${line}`;
  }

  // Emit the reassembled multiline message through the normal 'message' path
  // with the batch stripped, so it flows through self-echo, routing and
  // presence exactly like a standalone PRIVMSG. (WeeChat takes the same
  // reconstruct-then-redispatch approach.) (#381)
  flushMultiline(id: string): void {
    const buf = this.multilineBatches.get(id);
    if (!buf) return;
    this.multilineBatches.delete(id);
    this.client.emit('message', { ...buf.event, message: buf.text, batch: undefined });
  }

  // Record that the user just sent a real message to `target`. handleSendRejection
  // reads this to tell an actual failed message from an automated TAGMSG/typing
  // bounce — the rejection numeric alone doesn't say which command it refused.
  // `shownIn`: it was a notice whose row is the server buffer's
  // (chat.notice_buffer), so that is where a refusal of it is said.
  noteUserSend(target: string, conversational = true, shownIn?: string): void {
    // To `@#chan` is to the channel: a refusal names the channel.
    target = this.statusTarget(target)?.channel ?? target;
    const now = Date.now();
    // Prune entries past the attribution window before adding. They can never
    // satisfy recentUserSend again, so keeping them would let the map grow
    // unbounded as the user messages more one-off DM targets over a long-lived
    // connection. The live set is tiny — only targets messaged in the last few
    // seconds — so this stays cheap.
    for (const [key, seen] of this.lastUserSendAt) {
      if (now - seen.at > SEND_REJECTION_ATTRIBUTION_MS) this.lastUserSendAt.delete(key);
    }
    this.lastUserSendAt.set(target.toLowerCase(), { at: now, conversational, shownIn });
    if (conversational) this.typingOver(target, true);
    // A direct message supersedes a channel command's claim on the next 401
    // (#434): messaging someone you just tried to kick means that 401 answers
    // the message, not the kick. say/action/notice all funnel through here, and
    // none of them pass through raw() where noteOutgoingCommand would see them.
    //
    // ⚠ It nulls the command's channel and records NOTHING of its own. A send
    // is not a move takeCtcpIssuer may hold against an outstanding request —
    // every /ctcp is a send, so recording one here (with its own clock reading)
    // let a request outrank ITSELF, and a second request outrank the first,
    // whenever a millisecond boundary fell between the readings: the
    // ctcpWiring CI flake, and in production a /ctcp that silently lost its
    // failure routing. lastNickIntent holds commands only.
    if (!isChannelTarget(target)) {
      const seen = this.lastNickIntent.get(target.toLowerCase());
      if (seen) seen.channel = null;
    }
  }

  recentUserSend(target: string): boolean {
    const seen = this.lastUserSendAt.get(target.toLowerCase());
    return seen != null && Date.now() - seen.at <= SEND_REJECTION_ATTRIBUTION_MS;
  }

  // Narrower than recentUserSend: did the user just say something TO this
  // target, as opposed to probing it? Only this may conjure a DM buffer out of
  // a 401 (#817) — a CTCP already reports into the buffer it was issued from,
  // so answering one with a brand-new query would both fabricate a
  // conversation the user never started and split the exchange in two.
  recentConversationalSend(target: string): boolean {
    const seen = this.lastUserSendAt.get(target.toLowerCase());
    return (
      seen != null && seen.conversational && Date.now() - seen.at <= SEND_REJECTION_ATTRIBUTION_MS
    );
  }

  // Record the user's last move on each nick an outgoing line names, so a 401
  // naming one can be placed (#434). Same shape as noteUserSend, including the
  // prune-before-insert: entries past the window can never match again, and a
  // long-lived connection touching a lot of one-off nicks would otherwise grow
  // the map without bound.
  noteNickIntent(nick: string, channel: string | null): void {
    const now = Date.now();
    for (const [key, seen] of this.lastNickIntent) {
      if (now - seen.at > SEND_REJECTION_ATTRIBUTION_MS) this.lastNickIntent.delete(key);
    }
    this.lastNickIntent.set(nick.toLowerCase(), { channel, at: now, seq: ++this.moveSeq });
  }

  noteOutgoingCommand(line: string): void {
    for (const intent of outgoingNickIntents(line)) {
      this.noteNickIntent(intent.nick, intent.channel);
    }
    this.noteUserModeRequest(line);
  }

  // A `MODE <own nick> <modes>` going out is remembered for the network, so the
  // next registration asks for the same modes (#1181). irssi does the same with
  // its wanted_usermode: what we ASKED for, never what the server set on its own
  // (+Z, +r), which it sets again anyway. Unlike irssi, a letter is kept only
  // once the server's MODE confirms it, so a typo or a letter this ircd doesn't
  // have (a 501) isn't replayed on every connect. Undoing a kept letter forgets
  // it at once: that needs no server's word, and it's how a letter the network
  // no longer has gets cleared. Read at write, like the nick intents, so "own
  // nick" is the nick the line actually goes out under. A web client's /mode and
  // a bouncer client's MODE both pass here.
  noteUserModeRequest(line: string): void {
    const req = parseUserModeRequest(line);
    if (!req || !this.currentNick) return;
    const id = this.network.id;
    if (foldTargetFor(id, req.target) !== foldTargetFor(id, this.currentNick)) return;
    const stored = new Map(
      userModeEntries(this.network.user_modes ?? '').map(([sign, letter]) => [letter, sign]),
    );
    let undone = '';
    for (const [sign, letter] of userModeEntries(req.modes)) {
      const kept = stored.get(letter);
      if (kept && kept !== sign) undone += sign + letter;
      else if (!kept) this.pendingUserModes.set(letter, { sign, at: Date.now() });
    }
    if (undone) this.storeUserModes(mergeUserModes(this.network.user_modes, undone));
  }

  // Whether the server's `<sign><letter>` answers a request of ours still in
  // the window, consuming it.
  private takePendingUserMode(sign: string, letter: string): boolean {
    const pending = this.pendingUserModes.get(letter);
    if (!pending) return false;
    this.pendingUserModes.delete(letter);
    return pending.sign === sign && Date.now() - pending.at <= SEND_REJECTION_ATTRIBUTION_MS;
  }

  private storeUserModes(modes: string | null): void {
    if (modes === this.network.user_modes) return;
    this.network.user_modes = modes;
    try {
      setNetworkUserModes(this.network.id, this.network.user_id, modes);
    } catch (e) {
      console.warn('[umode] failed to store user modes:', (e as Error)?.message || e);
    }
  }

  // Ask a fresh registration for the user modes the user set before (#1181).
  // In the high lane, ahead of the connect commands queued after it, so one of
  // those can still override a mode; built when it goes, so a nick regain that
  // went first doesn't leave it naming a nick we no longer have (a 502). Not
  // through raw(): what it asks for is already kept. A stored value that isn't
  // a plain mode string (an archive import writes the column verbatim) is never
  // sent.
  replayUserModes(): void {
    const modes = this.network.user_modes;
    if (!modes || !USER_MODE_STRING.test(modes)) return;
    this.sendPacer.write(() => (this.currentNick ? `MODE ${this.currentNick} ${modes}` : null), {
      priority: 'high',
    });
  }

  // The user's last raw command naming `nick`, CONSUMED: one command produces
  // one bounce, and a spent entry left lying around is exactly what put a
  // query's 401 into the channel the nick was last kicked from. `channel` is
  // where that 401 belongs if the command named one and is still inside the
  // window; `seq` comes back regardless, because ordering the command against
  // an outstanding CTCP request has no window of its own — takeCtcpIssuer
  // applies the send window to the request.
  takeCommandIntent(nick: string): { channel: string | null; seq: number } | null {
    const key = nick.toLowerCase();
    const seen = this.lastNickIntent.get(key);
    if (!seen) return null;
    this.lastNickIntent.delete(key);
    const live = Date.now() - seen.at <= SEND_REJECTION_ATTRIBUTION_MS;
    return { channel: live ? seen.channel : null, seq: seen.seq };
  }

  // The server refused an outgoing message to `target` (ERR_CANNOTSENDTOCHAN
  // 404 / ERR_CANNOTSENDTOUSER 531 / ERR_NEEDREGGEDNICK 477 while joined).
  // Remember the target is unsendable so we stop firing typing TAGMSGs that
  // would each bounce (#283), then surface the failure inline — but only when
  // the user actually just sent a message there. Typing notifications and other
  // automated sends bounce too; those fail silently instead of spamming the
  // buffer with "Message not delivered".
  handleSendRejection(target: string, reason: string | null | undefined, raw: unknown): void {
    this.unsendableTargets.add(target.toLowerCase());
    // ⚠ MUST move together with the 401 path above (#821). 401 (the nick isn't
    // there) and 531 (the nick won't take it) are the two ways a /ctcp fails, so
    // fixing only one is worse than fixing neither: the same command would then
    // report in the issuing buffer or in the peer's DM depending on WHY it
    // failed. Ahead of the recentUserSend gate because an outstanding request is
    // the stronger claim — the user asked for this outcome by name, and the two
    // windows are not the same length. No newerMoveSeq here, and not by
    // oversight — see takeCtcpIssuer: letting a /whois outrank a refused send
    // would drop it into the recentUserSend bucket below.
    const ctcpIssuer = this.takeCtcpIssuer(target);
    if (ctcpIssuer) {
      this.surfaceCtcp(ctcpIssuer, sendRejectionText(reason));
      return;
    }
    if (!this.recentUserSend(target)) return;
    // A notice kept in the server buffer (#1174) has its refusal there
    // already: the raw handler's line. In the nick's buffer a line of ours
    // would make the buffer the setting said not to, and a second one in the
    // server buffer would count toward its unread badge.
    if (this.sendErrorHome(target) === this.serverTarget()) return;
    this.publish({ type: 'error', target, text: sendRejectionText(reason), raw });
  }

  // Someone's message to us was discarded by our caller ID (#206). Judged as
  // the message it would have been, the way a reaction is: an ignored nick
  // doesn't get to ask to be let in, and a NONOTIFY one is still recorded but
  // raises no toast. `userhost` is the 718's user@host; the matcher and the
  // event both take the whole nick!user@host, as buildUserhost makes it.
  surfaceBlockedCaller(nick: string, userhost: string | null): void {
    const mask = userhost ? `${nick}!${userhost}` : null;
    let notify = true;
    try {
      const verdict = evaluateIgnores(
        ignoreRulesService.getCompiled(this.network.user_id, this.network.id),
        { nick, userhost: mask, target: nick, text: '', type: 'message', isDm: true },
      );
      if (verdict.hide) return;
      if (verdict.nonotify) notify = false;
    } catch (e) {
      console.warn('[callerid] ignore check failed:', (e as Error)?.message || e);
    }
    if (notify) {
      this.publishEphemeral({
        type: 'callerid-blocked',
        target: this.serverTarget(),
        from: nick,
        userhost: mask,
      });
    }
    this.logNet(
      `${nick}${userhost ? ` (${userhost})` : ''} tried to message you; caller ID blocked it.`,
    );
  }

  // Friends get through caller ID (#1181): a favorited DM's peer goes on the
  // accept list when they're seen online on this socket. Not a list replayed
  // at connect, because ACCEPT only takes a nick that's online (solanum
  // answers 401 otherwise), and the server forgets them when they quit or
  // change nick, so presence is what knows when to send it.
  acceptFriend(nick: string): void {
    if (!this.canAutoAccept()) return;
    const key = foldTargetFor(this.network.id, nick);
    if (this.acceptedFriends.has(key)) return;
    if (!isFavoriteDmPeer(this.network.user_id, this.network.id, nick)) return;
    this.acceptedFriends.add(key);
    try {
      this.client.raw(`ACCEPT ${nick}`);
    } catch (_) {
      /* ignore */
    }
  }

  private resetAcceptState(): void {
    this.acceptedFriends.clear();
    this.acceptJudged.clear();
    this.acceptRevoking.clear();
    this.acceptListFull = false;
  }

  // InspIRCd's NOTICE that an ACCEPT Lurker sent took. Solanum and hybrid say
  // nothing on success; a reply to the user's own /accept still shows.
  private isOwnAcceptNotice(text: string): boolean {
    const m = /^(\S+) is (now|no longer) on your accept list$/.exec(text);
    if (!m) return false;
    const key = foldTargetFor(this.network.id, m[1]);
    return m[2] === 'now' ? this.acceptedFriends.has(key) : this.acceptRevoking.delete(key);
  }

  private canAutoAccept(): boolean {
    return (
      this.state === 'connected' &&
      !this.acceptListFull &&
      !!this.client.network?.supports('CALLERID')
    );
  }

  // A tracked peer seen online: weigh them once until they're next seen
  // going offline.
  private noteSeenOnline(nick: string): void {
    if (!this.canAutoAccept()) return;
    const key = foldTargetFor(this.network.id, nick);
    if (this.acceptJudged.has(key)) return;
    this.acceptJudged.add(key);
    this.acceptFriend(nick);
  }

  // The server forgets an accepted nick when they quit or change nick.
  private forgetAccepted(nick: string): void {
    const key = foldTargetFor(this.network.id, nick);
    this.acceptedFriends.delete(key);
    this.acceptJudged.delete(key);
  }

  // A friend just added: let them through now if they're online, rather than
  // the next time they're seen coming online.
  acceptFriendIfOnline(nick: string): void {
    const state = getPeerPresence(this.network.id, nick)?.state;
    if (state && state !== 'offline') this.acceptFriend(nick);
  }

  // A friend removed: take back the ACCEPT we sent for them, and only that
  // one. Someone the user accepted by hand stays accepted.
  unacceptFriend(nick: string): void {
    const key = foldTargetFor(this.network.id, nick);
    if (!this.acceptedFriends.delete(key)) return;
    if (this.state !== 'connected') return;
    this.acceptRevoking.add(key);
    try {
      this.client.raw(`ACCEPT -${nick}`);
    } catch (_) {
      /* ignore */
    }
  }

  // Forget per-connection send state: the speak-permission marks and the send-
  // attribution timestamps. Both are tied to the live socket, so a reconnect
  // must start clean — otherwise a pre-reconnect send could mis-attribute the
  // first refused bounce on the new socket as a message the user just sent (and
  // a stale unsendable mark could suppress typing the user can now do) (#283).
  resetSendState(): void {
    this.unsendableTargets.clear();
    this.lastUserSendAt.clear();
    // Same reasoning for the 401 attribution (#434): an intent recorded on the
    // old socket describes a command that died with it, and letting it survive
    // would let a kick nobody ever saw place an unrelated 401 on the new one.
    this.lastNickIntent.clear();
    // And for the commands' buffers (#816).
    this.commandIssuers.clear();
  }

  // An error the server buffer has the only copy of is also said in the buffer
  // its command was typed in (#816): `/oper` in a channel, refused, used to
  // look like nothing happened. Called by the handlers that place errors, once
  // they have declined this one; a line they placed, or one the server buffer
  // never showed (a reply to Lurker's own query, a bouncer client's), isn't
  // offered. Not kept: the server buffer's line is the record, and this one
  // only points at it for whoever is looking elsewhere right now.
  //
  // Returns the buffer it was said in, or null.
  private sayWhereAsked(): string | null {
    const error = this.lineServerError;
    if (!error) return null;
    // Once per line, whichever handler gets here first.
    this.lineServerError = null;
    const issuing = this.commandIssuers.take(error.command, error.params);
    if (!issuing) return null;
    const userId = this.network.user_id;
    const id = this.network.id;
    // Typed in the server buffer, it is already where they are looking.
    if (foldTargetFor(id, issuing) === foldTargetFor(id, this.serverTarget())) return null;
    // Only into a buffer that is there and open: the client makes a buffer
    // for any target it is sent a line for.
    if (getBufferState(userId, id, issuing) !== 'open') return null;
    this.publishEphemeral({ type: 'error', target: issuing, text: error.text });
    return issuing;
  }

  // `opts.issuingTarget`: the buffer the user typed this in, when the client
  // said (the `raw` frame's `issuingTarget`), for sayWhereAsked.
  raw(
    line: string,
    asker: Asker = 'user',
    opts: { issuingTarget?: string; profile?: boolean } = {},
  ): void {
    // Strip CR/LF/NUL before the line hits the socket. irc-framework's
    // writeLine appends its own \r\n and writes verbatim, so any embedded
    // newline in a caller-built line (a kick reason, topic, ban host, etc.)
    // would split into a second injected IRC command. Sanitizing here covers
    // every raw call site — slash commands and the member-menu op actions
    // alike — rather than scrubbing each interpolated string at its source.
    // Matching control chars is the whole point, so the lint rule is moot here.
    // eslint-disable-next-line no-control-regex
    const clean = this.fishTopicLine(line.replace(/[\u000d\u000a\u0000]/g, ''));
    if (clean === null) return;
    if (this.takeRawMonitor(clean)) return;
    const onMetadataSent = this.noteRawMetadata(clean, asker);
    // A raw JOIN/PART changes membership just as join()/part() do, and nothing
    // else would record it. Recorded as intent, at write: the close that
    // would drop the line forgets the membership with it.
    this.noteRawMembership(clean);
    // A query waits its turn, and its reply goes to `asker` (replyRouter.ts).
    // The command is read as it goes out, so a 401 bouncing back off it can be
    // placed in the channel it was aimed at (#434) and "the user's last move
    // on this nick" is the wire's order, not the queue's (#1149). Cheap and
    // total: this is the one path every slash command and member-menu action
    // takes. The user's own line dropped with its socket is said so in the
    // server buffer, which is where a raw line reports.
    // A WHOIS of one nick that the asker shows itself: the router hands the
    // mark back with each line of its reply, so two of the same nick in flight
    // are each known for what they are.
    const profileNick =
      asker === 'user' && opts.profile ? /^WHOIS +([^ ,]+) *$/i.exec(clean)?.[1] : undefined;
    const profileKey = profileNick ? foldTargetFor(this.network.id, profileNick) : null;
    this.replies.send(asker, clean, undefined, {
      tag: profileKey ? PROFILE_WHOIS : undefined,
      // No 'whois' event is coming to take what a reply that timed out left.
      onEnd: profileKey
        ? (how) => {
            if (how === 'timeout') this.whoisOther.delete(profileKey);
          }
        : undefined,
      onSent: () => {
        this.noteOutgoingCommand(clean);
        if (asker !== 'lurker') {
          this.noteNickAsked(nickAskedIn(clean), asker === 'user');
          this.noteLoginAttempt(servicesLoginFromRaw(clean), opts.issuingTarget);
        }
        if (asker === 'user' && opts.issuingTarget) {
          this.commandIssuers.typedIn(clean, opts.issuingTarget);
        }
        onMetadataSent?.();
      },
      onDropped:
        asker === 'user' ? () => this.reportNotSent(this.serverTarget(), clean) : undefined,
    });
  }
  // Whether the network negotiated IRCv3 message-tags. Client-only tags
  // (+typing, +draft/react, …) and TAGMSG only mean anything to a server that
  // speaks it; forwarding them to one that doesn't yields ERR_UNKNOWNCOMMAND.
  supportsMessageTags(): boolean {
    return (this.client.network?.cap?.enabled || []).includes('message-tags');
  }
  // Whether this network can carry a reaction we send, and show us the result.
  // message-tags for the client-only tags; echo-message because the echo is
  // the only thing that records our own reaction (and a reaction we can't see
  // land is one we'd have to guess about); and the network must not deny the
  // tags via CLIENTTAGDENY. Either reply tag will do — we send both. Taking one
  // back is canSendUnreact: a network can allow +draft/react and still deny
  // +draft/unreact (irc.so's UnrealIRCd does, #1101), and adding one is still
  // worth offering there.
  canSendReactions(): boolean {
    if (!this.echoActive()) return false;
    // supportsTag() is false for every tag unless message-tags is negotiated,
    // so this is also the message-tags gate (pinned by the cap-notify test).
    return this.supportsClientTag('draft/react') && this.canSendReplies();
  }

  // Whether a reaction of ours can be taken back here: everything a reaction
  // needs, and +draft/unreact not denied.
  canSendUnreact(): boolean {
    return this.canSendReactions() && this.supportsClientTag('draft/unreact');
  }

  // Whether a line can go out as a reply here: message-tags, and CLIENTTAGDENY
  // allowing at least one reply tag name (replyTags). No echo-message needed —
  // without it our own line is stored with its reply link when we send it.
  canSendReplies(): boolean {
    return this.supportsClientTag('reply') || this.supportsClientTag('draft/reply');
  }

  private supportsClientTag(tag: string): boolean {
    const net = this.client.network as unknown as { supportsTag?: (tag: string) => boolean };
    return typeof net?.supportsTag === 'function' && net.supportsTag(tag);
  }

  // The tags that make an outgoing line a reply to `msgid`, or null when the
  // network can't carry them (no message-tags, or CLIENTTAGDENY forbids both
  // names) — the line then goes out as a plain line, its `nick: ` prefix still
  // saying who it answers. Each name the network allows goes out: `+reply` is
  // the ratified one, `+draft/reply` what older clients still read.
  replyTags(msgid: string): Record<string, string> | null {
    const tags: Record<string, string> = {};
    if (this.supportsClientTag('reply')) tags['+reply'] = msgid;
    if (this.supportsClientTag('draft/reply')) tags['+draft/reply'] = msgid;
    return Object.keys(tags).length ? tags : null;
  }

  // React (or unreact) `value` on the line with `msgid` in `target`. Writes
  // nothing locally: the server's echo comes back through handleReaction like
  // anyone else's, so what we show is what the network accepted. The reply
  // tag goes out under each name the network allows (replyTags) — `+reply` is
  // the ratified name and `+draft/reply` is what older clients still read;
  // halloy and goguma send the pair the same way. A name CLIENTTAGDENY forbids
  // stays off: canSendReactions only needs one of them allowed.
  sendReaction(target: string, msgid: string, value: string, remove: boolean): boolean {
    if (!(remove ? this.canSendUnreact() : this.canSendReactions())) return false;
    if (!isValidReactionValue(value)) return false;
    const replyTags = this.replyTags(msgid);
    if (!replyTags) return false;
    this.client.tagmsg(target, {
      ...replyTags,
      [remove ? '+draft/unreact' : '+draft/react']: value,
    });
    return true;
  }

  // Ask the network to delete the line with `msgid` in `target` (#1013):
  // `REDACT <target> <msgid> [:reason]`. Writes nothing locally: the network's
  // REDACT comes back through onRedactLine like anyone else's (ergo sends it
  // to the deleting session too), and a refusal is a FAIL REDACT that
  // onRedactFail puts in the buffer. Same "never optimistic" rule as a
  // reaction. No reason is ever invented for the user (the spec says not to).
  sendRedact(target: string, msgid: string, reason?: string | null): boolean {
    if (!this.supportsRedaction()) return false;
    if (!msgid || /\s/.test(msgid) || msgid.includes('\u0000')) return false;
    const trimmed = (reason ?? '').trim();
    this.raw(trimmed ? `REDACT ${target} ${msgid} :${trimmed}` : `REDACT ${target} ${msgid}`);
    return true;
  }

  // Whether a line written now is queued for the wire (the send queue's
  // `ready`): registered by the framework's flag, or by our own.
  private wireReady(): boolean {
    const connection = this.client.connection;
    return !!connection.connected && (!!connection.registered || this.sawRegistered);
  }

  // Tell `target` our typing state — at most once per TYPING_MIN_GAP_MS (#1301).
  //
  // A client reports every change as it happens: `active` on the first key,
  // `done` when the field empties, `paused` three seconds after the last key.
  // Sent as reported, typing a letter and erasing it was two lines, and a
  // thoughtful sentence (a few words, a pause, a few more) an `active` and a
  // `paused` every three seconds: 4 s of the server's flood clock per 3 s of
  // real time, so the budget ran out on typing alone and the message itself
  // waited ("N waiting" with nothing going on). A stalled event loop was the
  // same pileup at once: every report it held arrived in one tick.
  //
  // So the newest state is kept per target and one line carries it when the
  // gap allows; states overtaken meanwhile are never sent. A `done` to a
  // target that was never told we were typing is not sent at all. The line is
  // made when its turn in the queue comes and can be withdrawn until it is on
  // the wire, so it never says something stale: a message of ours to the
  // target takes back whatever typing was still owed, at no cost to the
  // message. WeeChat keeps the same gap (one status per target per 3 s,
  // irc-typing.c); it is on the server so the web app, both mobile apps and a
  // bouncer client all get it.
  sendTyping(target: string, state: string): void {
    if (!TYPING_STATES.has(state)) return;
    // The line is written as text, to one target: a target that would not be
    // one word is not a target, and a list of them would be several under one
    // key.
    // eslint-disable-next-line no-control-regex
    if (!target || /[\s\u0000,]/.test(target) || target.startsWith(':')) return;
    const key = foldTargetFor(this.network.id, target);
    let out = this.typingOut.get(key);
    if (!this.mayType(target)) {
      // Nor may what an earlier report left owed: it would go, stale, when
      // the gate opens again.
      if (out) out.wanted = null;
      return;
    }
    if (!out) {
      out = {
        target,
        wanted: null,
        told: false,
        sentAt: -Infinity,
        gapTimer: null,
        forgetTimer: null,
        queued: false,
        sending: null,
      };
      this.typingOut.set(key, out);
    }
    out.target = target;
    out.wanted = state;
    this.flushTyping(key, out);
  }

  // Whether a typing notification to `target` may go at all.
  private mayType(target: string): boolean {
    // Only onto a registered connection. Before registration (a reconnect's
    // backoff, an engine link that is down) the send queue passes a line
    // straight to a socket that is not there, and reports it sent: the record
    // would say a target was told that never was.
    if (!this.wireReady()) return false;
    // +typing is a client-only tag carried over TAGMSG, which only exists when
    // the server negotiated the message-tags capability. Networks that don't
    // speak it (DALnet and other non-IRCv3 servers) answer every TAGMSG with
    // ERR_UNKNOWNCOMMAND, which our 'irc error' handler surfaces as a toast —
    // so an ungated send spams an error on each keystroke. Typing indicators
    // are a best-effort nicety; no cap, no send.
    if (!this.supportsMessageTags()) return false;
    // Suppress typing TAGMSGs to a target the server has refused our messages to
    // (a +R/+M channel needing a registered nick to speak, a +R user, ...).
    // Every typing TAGMSG to it bounces as another send rejection; we learned it
    // can't be spoken to from the first bounce, so stop pinging it until that
    // clears on (re)login (#283). Same spirit as the offline-peer guard below.
    if (this.unsendableTargets.has(target.toLowerCase())) return false;
    if (isDmTargetName(target)) {
      // Suppress typing TAGMSGs to peers we know are offline — otherwise each
      // keystroke generates an ERR_NOSUCHNICK reply that lands as a persisted
      // error in the DM buffer (and pings push subscribers). The user finds
      // out the peer is unreachable the moment they hit send; their typing
      // doesn't need to keep re-confirming it.
      const peer = getPeerPresence(this.network.id, target);
      if (peer?.state === 'offline') return false;
    } else if (isChannelTarget(target) && !this.isChannelJoined(target)) {
      // Nor to a channel we are not in: a `done` still waiting out its gap
      // when the user parts would follow the PART out and bounce.
      return false;
    }
    return true;
  }

  // Whether `out` owes its target a line.
  private typingOwed(out: TypingOut): boolean {
    return out.wanted !== null && (out.wanted !== 'done' || out.told);
  }

  // Queue the one line that carries `out.wanted`, once the gap since the last
  // has passed. Nothing while one is queued already: that one carries the
  // newest state when it goes, and asks again after.
  private flushTyping(key: string, out: TypingOut): void {
    if (out.queued || out.gapTimer) return;
    if (out.forgetTimer) clearTimeout(out.forgetTimer);
    out.forgetTimer = null;
    if (!this.typingOwed(out) || !this.mayType(out.target)) {
      out.wanted = null;
      // Kept a while, not dropped here: its `sentAt` is the gap the next
      // report must keep, and `told` what a later `done` needs to know.
      out.forgetTimer = setTimeout(() => {
        out.forgetTimer = null;
        if (
          this.typingOut.get(key) === out &&
          !out.queued &&
          !out.gapTimer &&
          !this.typingOwed(out)
        )
          this.typingOut.delete(key);
      }, TYPING_FORGET_MS);
      out.forgetTimer.unref?.();
      return;
    }
    const wait = out.sentAt + TYPING_MIN_GAP_MS - performance.now();
    if (wait > 0) {
      out.gapTimer = setTimeout(() => {
        out.gapTimer = null;
        this.flushTyping(key, out);
      }, wait);
      return;
    }
    out.queued = true;
    out.sending = null;
    let built = false;
    // The queued item is over without a line: see what is owed now.
    const over = () => {
      out.queued = false;
      out.sending = null;
      this.flushTyping(key, out);
    };
    this.sendPacer.write(
      () => {
        // Its turn: whatever is wanted now, if that is still worth a line.
        built = true;
        const state = out.wanted;
        out.wanted = null;
        if (state === null || (state === 'done' && !out.told) || !this.mayType(out.target)) {
          over();
          return null;
        }
        out.sending = state;
        return `@+typing=${state} TAGMSG ${out.target}`;
      },
      {
        // Asked again as the made line goes: a long target's line can wait
        // for the clock after it was made, and a message of ours sent
        // meanwhile takes it back (typingOver).
        live: () => {
          if (!built || (out.sending !== null && this.mayType(out.target))) return true;
          over();
          return false;
        },
        onSent: (at) => {
          out.sentAt = at;
          out.told = out.sending !== 'done';
          // A state reported while this one waited its turn.
          over();
        },
        onDropped: () => {
          out.queued = false;
          out.sending = null;
          out.wanted = null;
        },
      },
    );
  }

  // A message of ours to `target` ends our typing for whoever reads it (the
  // spec's first way a notification ends), and the clients send no `done`
  // with one. When the message is written, a state still owed is about the
  // text that just became that message, and is taken back, a line already
  // made for it included: behind a backlog it would follow the message out
  // and say we were typing it. When the message has `sent`, the target has
  // been told: a later `done` has no news for it.
  private typingOver(target: string, sent: boolean): void {
    const out = this.typingOut.get(foldTargetFor(this.network.id, target));
    if (!out) return;
    if (sent) {
      out.told = false;
    } else {
      out.wanted = null;
      out.sending = null;
    }
  }

  // The socket is gone: nobody on the next one has been told anything.
  private clearTyping(): void {
    for (const out of this.typingOut.values()) {
      if (out.gapTimer) clearTimeout(out.gapTimer);
      if (out.forgetTimer) clearTimeout(out.forgetTimer);
      out.gapTimer = null;
      out.forgetTimer = null;
      out.wanted = null;
      out.sending = null;
    }
    this.typingOut.clear();
  }

  // Mirror this network's self-presence row onto the connection. Called by
  // ircManager after it persists and is responsible for any guard logic — this
  // method is a dumb applier. Emits AWAY to the IRC server when the new state
  // differs from the last (active flips, or a new message while away), and
  // always publishes the away-state event so clients refresh their dividers.
  applyAwayState(next: AwayState): void {
    const prev = this.awayState;
    this.awayState = {
      active: !!next.active,
      message: next.message ?? null,
      since: next.since ?? null,
      autoSet: !!next.autoSet,
      backAt: next.backAt ?? null,
    };
    if (this.state === 'connected') {
      const changed = next.active
        ? !!next.message && (!prev.active || prev.message !== next.message)
        : prev.active;
      // Not during a restore's replay, when this socket is marked connected
      // early: the 'restored' phase sends the final state once.
      if (changed && !this.restoring) this.sendAwayState();
    }
    this.publishAwayState();
  }

  // This network's away state, to the network: `AWAY :<message>`, or a bare
  // `AWAY`. It goes through the router as Lurker's, so its 305/306 reach no
  // bouncer client (each gets its own from the bouncer) and write no row.
  private sendAwayState(): void {
    const { active, message } = this.awayState;
    // A newline would split the line in two, and nothing on this path strips it.
    // eslint-disable-next-line no-control-regex
    const text = (message ?? '').replace(/[\r\n\u0000]/g, ' ').trim();
    // Away, but nothing left to say. A bare AWAY would clear the network's away
    // while the account is still away, so send nothing.
    if (active && !text) return;
    this.replies.send('lurker', active ? `AWAY :${text}` : 'AWAY');
  }

  disconnect(reason?: string, opts: { userAsked?: boolean } = {}): void {
    this.endDccChatHandshakes();
    this.endDccSends();
    // A queued pack whose passive listen this ends goes back to the front of
    // its queue (#1085): the user disconnected, the pack didn't fail.
    this.xdccInterrupted = true;
    this.endPassiveDccListens();
    this.xdccInterrupted = false;
    // The user/system asked to disconnect — record intent BEFORE quit() so the
    // 'close' handler doesn't fight them by auto-reconnecting, and drop any
    // pending backoff so an earlier drop's retry can't resurrect the connection.
    this.intentionalDisconnect = true;
    // If we're mid-reconnect (waiting out the backoff, or with a launch already
    // queued in connectScheduler) there is NO live socket, so quit() won't emit a
    // 'close' event and nothing else would move us off 'reconnecting'. Capture
    // that before clearing the timer.
    const noLiveSocketToClose = this.reconnectTimer != null || this.state === 'reconnecting';
    this.clearReconnectTimer();
    const quitMessage = reason ?? this.defaultQuitMessage();
    // Under the same opt-in as the cancelled-retry line below, and for its
    // reason: a pause and a shutdown end connections through here too.
    if (opts.userAsked && !noLiveSocketToClose) this.announceOwnQuit(quitMessage);
    this.client.quit(quitMessage);
    // Assert the terminal state directly in that case. When a live socket IS
    // closed, its 'close' handler sets 'disconnected' too — setState is
    // change-guarded, so the double-call is a harmless no-op.
    if (noLiveSocketToClose) {
      // Say that the retry ladder stopped, because otherwise nothing does. The
      // outage's first "Reconnecting in Ns (attempt 1)…" is a PERSISTED row, so
      // without this the server buffer's last word on the subject is a promise to
      // retry that we then quietly broke — and the user who just clicked
      // Disconnect has no confirmation it took (#785). Only on the no-live-socket
      // path: a normal /quit closes a healthy socket and was never mid-retry.
      //
      // ⚠ Opt-in rather than automatic, because disconnect() is also how a PAUSE
      // and a shutdown tear connections down. Neither is the user cancelling
      // anything, and both would otherwise write this row into every network that
      // happened to be reconnecting at the time. stopNetwork — whose only two
      // callers are the disconnect endpoint and the disconnect_network verb — is
      // the one path that is always a person asking.
      if (opts.userAsked) {
        this.publish({
          type: 'notice',
          target: this.serverTarget(),
          nick: 'lurker',
          notable: false, // status line, like the "Reconnecting in Ns" it answers
          text: 'Reconnecting cancelled — disconnected.',
        });
      }
      this.setState('disconnected');
    }
  }

  // The record of a quit the user asked for (#1510): our quit line in every
  // channel we are in, as a connect leaves our join, and a line in the server
  // buffer to answer its "Connecting to…". Written here and not left to the
  // network: whether a server echoes our own QUIT, and what its closing ERROR
  // says, differs by ircd, and in engine mode neither reaches this process.
  //
  // Only for a registered socket, and not while an engine re-attach is
  // replaying: publish() keeps nothing then, and the network's own lines stay
  // the record. A user's Reconnect calls it too, before the dispose that
  // would swallow it (ircManager.restartNetwork).
  announceOwnQuit(message: string): void {
    if (this.state !== 'connected' || this.restoring) return;
    const text = `Quit: ${message}`;
    // As a network-written quit carries it, where our own is known.
    const userhost =
      this.selfUser || this.selfHost
        ? `${this.currentNick}!${this.selfUser ?? ''}@${this.selfHost ?? ''}`
        : null;
    // `self`: ours, so an ignore rule that happens to match our own nick or
    // host cannot hide the record the user asked for.
    for (const ch of this.channels.values()) {
      this.publish({
        type: 'quit',
        target: ch.name,
        nick: this.currentNick,
        text,
        userhost,
        self: true,
      });
    }
    this.publish({
      type: 'notice',
      target: this.serverTarget(),
      nick: 'lurker',
      notable: false, // status line, like the "Connecting to…" it answers
      text: `Disconnected from ${this.network.host}:${this.network.port} (${text})`,
    });
    this.ownQuitAnnounced = true;
  }

  // Cancel a pending backoff retry. Idempotent.
  private clearReconnectTimer(): void {
    if (this.reconnectTimer != null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  // Called from the terminal 'close' handler. Decides whether this socket death
  // warrants an auto-reconnect and, if so, schedules one with exponential
  // backoff (routed through connectScheduler so a fleet-wide outage recovery
  // doesn't flood one host). Retries indefinitely for any transient drop; stops
  // only for a disposed connection, a user/system-requested disconnect, or a
  // classified-terminal reason (detected ban / hard SASL auth failure).
  /**
   * Consume a pending SASL rejection at socket-close time (#617).
   *
   * Give up only once the streak runs out. A single rejection is not proof the
   * credentials are the reason THIS socket died — on a network where SASL is
   * optional the server keeps you, and a later drop is unrelated. Retrying
   * settles it far better than any guess at the wire could: if the network
   * really does let us in unauthenticated we register and the streak resets, and
   * if it doesn't we're back here with a higher count.
   *
   * The pending flag is consumed either way — a rejection must not linger to be
   * blamed for a socket death it had nothing to do with.
   */
  private maybePromoteSaslFailure(): void {
    const pending = this.pendingSaslFailure;
    if (!pending) return;
    this.pendingSaslFailure = null;
    if (this.saslFailureStreak >= MAX_CONSECUTIVE_SASL_FAILURES) {
      this.terminalDisconnect = pending;
    }
  }

  /**
   * Promote a ban-classified ERROR to terminal at the close that follows it
   * (#651). No retry streak, unlike SASL: the server's own message is proof —
   * IF it was the link's last line. Any later server line already discarded
   * the flag (see the 'raw' handler), so reaching close with it still set
   * means nothing followed the ERROR: exactly a ban. That ordering signal
   * needs no freshness window, so a blackholed ban (the FIN never arrives and
   * the socket only dies via the ping timeout minutes later, with no lines in
   * between) still promotes — where a wall-clock window would have demoted it
   * to a transient and retried forever against a server that banned us —
   * while a ban-shaped error on a chattering connection can never be blamed
   * for a drop hours later.
   */
  private maybePromoteServerBan(): void {
    if (this.pendingServerBan == null) return;
    this.terminalDisconnect = this.pendingServerBan;
    this.pendingServerBan = null;
  }

  /**
   * Abandon the retry ladder because policy refuses this connection (#616).
   *
   * The state assertion is the load-bearing part. By the time the gate is asked,
   * scheduleReconnectIfWarranted has already announced 'reconnecting' — so
   * silently returning would leave the network pinned on "Reconnecting…" forever,
   * which is exactly the stuck-state edge the auto-reconnect overhaul removed.
   * Inlining the gate checks without this was rejected in review for that reason.
   */
  private stopReconnecting(reason: string): void {
    this.clearReconnectTimer();
    const text = `Not reconnecting automatically: ${reason}.`;
    this.publish({ type: 'error', target: this.serverTarget(), text });
    // 'error': the network stays down until someone acts, so it marks the
    // system buffer unread, like "Auto-reconnect stopped".
    this.logNet(`Auto-reconnect blocked: ${reason}`, 'error');
    this.setState('disconnected', { error: text });
  }

  private scheduleReconnectIfWarranted(): void {
    if (this.disposed || this.intentionalDisconnect) return;
    if (this.reconnectTimer != null) return; // a retry is already pending
    if (this.terminalDisconnect) {
      // Won't self-heal — surface why and stop. A manual reconnect (which
      // rebuilds the connection from scratch) clears this and tries again.
      const text = `Not reconnecting automatically: ${this.terminalDisconnect}. Fix the issue and reconnect manually.`;
      this.publish({ type: 'error', target: this.serverTarget(), text });
      this.logNet(`Auto-reconnect stopped: ${this.terminalDisconnect}`, 'error');
      // 'socket close' already said disconnected; this says why it stays that way.
      this.setState('disconnected', { error: text });
      return;
    }
    const attempt = this.reconnectAttempt;
    const delay = reconnectBackoffMs(attempt);
    this.reconnectAttempt = attempt + 1;
    const seconds = Math.max(1, Math.round(delay / 1000));
    this.setState('reconnecting');
    const reconnectNotice: IrcEvent = {
      type: 'notice',
      target: this.serverTarget(),
      nick: 'lurker',
      notable: false, // #470: status line — not counted as unread
      text: `Reconnecting in ${seconds}s (attempt ${attempt + 1})…`,
    };
    // Persist only the FIRST status line of an outage; a network down for hours
    // would otherwise write a row every backoff tick forever — the same write
    // amplification the 'ping timeout' handler avoids. Later ticks are live-only:
    // the 'state' dot and that first persisted line already anchor history.
    if (attempt === 0) this.publish(reconnectNotice);
    else this.publishEphemeral(reconnectNotice);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // Re-check intent/disposal: the user may have stopped the network, or it
      // may have been disposed, during the backoff wait.
      if (this.disposed || this.intentionalDisconnect) return;
      // Stagger the actual launch per destination host (issue #236) so many
      // connections whose backoffs elapse together don't flood one IRC server.
      connectScheduler.schedule(this.network.host, () => {
        if (this.disposed || this.intentionalDisconnect) return;
        // #616: clear the same policy gates every other connect path clears in
        // ircManager.startNetwork. Asked HERE rather than before the backoff so
        // the answer is current at the moment we would open the socket — a user
        // paused mid-wait must not get a connection out of a decision made
        // before they were paused.
        let gate: { ok: true } | { ok: false; reason: string };
        try {
          gate = this.reconnectGate?.() ?? { ok: true as const };
        } catch (err) {
          // The gate reads the DB, so it can throw where a bare connect() never
          // could (SQLITE_BUSY, a closed handle during shutdown). connectScheduler
          // only console.errors a throwing task — and by now the backoff timer is
          // already spent — so letting this escape would strand the network on
          // "Reconnecting…" with nothing left to fire. A failed POLICY READ is not
          // a policy refusal: re-arm and ask again next tick.
          this.logNet(
            `Reconnect gate check failed (${err instanceof Error ? err.message : String(err)}); retrying`,
            'warn',
          );
          this.scheduleReconnectIfWarranted();
          return;
        }
        if (!gate.ok) {
          this.stopReconnecting(gate.reason);
          return;
        }
        this.connect();
      });
    }, delay);
  }

  // The QUIT reason for a clean disconnect when the caller gave none (the bare
  // /quit command, auto-disconnect, shutdown): the user's configured
  // chat.quit_message, or the built-in Lurker default when blank. The built-in
  // default stays a single source of truth here (DEFAULT_QUIT_MESSAGE, composed
  // with APP_VERSION) instead of being duplicated as a static string in the
  // registry — which is why the registry default is '' rather than the version line.
  private defaultQuitMessage(): string {
    const custom = effectiveSetting(this.network.user_id, 'chat.quit_message');
    return typeof custom === 'string' && custom.trim() ? custom : DEFAULT_QUIT_MESSAGE;
  }

  dispose(reason: string = 'network removed'): void {
    // ⚠⚠ BEFORE `disposed` is set. publish() and publishEphemeral() both return
    // silently once it is, so a "your chat ended" notice written after the flag
    // is swallowed and the user's `=nick` buffer just goes quiet, and a
    // transfer's last frame never reaches the user's tabs. So everything DCC
    // ends here first.
    this.teardownDccChats(reason);
    // Before the flag too, so every tab hears the transfers end.
    this.endDccSends();
    // A queued pack out or downloading goes back to the front of its bot's
    // queue for the next connection (#1085): a Reconnect runs through here,
    // and it isn't the pack's failure.
    this.interruptXdcc();
    // Abort any in-flight DCC downloads (their sockets are independent of the IRC
    // socket, so they'd otherwise outlive this connection) and drop resume timers.
    for (const receiver of this.dccReceivers.values()) receiver.cancel();
    this.dccReceivers.clear();
    this.endPassiveDccListens();
    // Before the disposed flag: a queued user line is reported as not sent,
    // which publish() refuses once the connection counts as gone.
    this.sendPacer.dispose();
    // What has gone and was waiting for its echo ends here too, while the
    // frame can still be published: no device is left with a dimmed row.
    this.storeSentRows();
    // (A Map may be deleted from while it is walked.)
    for (const id of this.pendingSends.keys()) {
      this.endPending(id, this.pendingEchoTimers.has(id));
    }
    this.clearTyping();
    this.flushMetadataCache();
    this.disposed = true;
    this.clearReconnectTimer();
    this.stopLagPinger();
    this.cancelPendingConnectCommands();
    for (const pending of this.dccPendingResume.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      // The row is mid-resume ('receiving') with no receiver to fail it — mark it
      // stalled so it isn't orphaned and can be resumed on reconnect.
      updateDccTransferState(pending.transferId, 'stalled', 'interrupted while awaiting resume');
    }
    this.dccPendingResume.clear();
    try {
      this.client.quit(reason);
    } catch (_) {
      /* ignore */
    }
  }

  cancelPendingConnectCommands(): void {
    if (this.connectCommandTimer) {
      clearTimeout(this.connectCommandTimer);
      this.connectCommandTimer = null;
    }
    this.connectCommandSeq++;
  }

  // Parse and execute connect_commands sequentially. Lines matching
  // `WAIT <seconds>` (case-insensitive, integer seconds, 1–600) hold the lines
  // after them for that long after the line before actually went out (#1149):
  // the wait is a timer started from that line's send, and only the connect
  // commands wait on it, not the rest of the queue. Everything else is sent
  // verbatim via raw(). Cancels itself if the socket drops mid-sequence, and a
  // line dropped with its socket never starts the wait after it.
  runConnectCommands(): void {
    this.cancelPendingConnectCommands();
    const raw = this.network.connect_commands;
    if (!raw || typeof raw !== 'string') return;
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (!lines.length) return;
    const seq = this.connectCommandSeq;
    let index = 0;
    // When the last command written went, or what to do once it has.
    let lastSent = true;
    let onLastSent: (() => void) | null = null;
    const runNext = () => {
      this.connectCommandTimer = null;
      if (this.disposed || this.state !== 'connected' || seq !== this.connectCommandSeq) return;
      while (index < lines.length) {
        const line = lines[index++];
        const waitMatch = /^WAIT\s+(\d+)\s*$/i.exec(line);
        if (waitMatch) {
          const seconds = Math.max(1, Math.min(600, parseInt(waitMatch[1], 10)));
          const arm = () => {
            if (seq !== this.connectCommandSeq) return;
            this.connectCommandTimer = setTimeout(runNext, seconds * 1000);
          };
          if (lastSent) arm();
          else onLastSent = arm;
          return;
        }
        try {
          // A connect command is a raw line the user wrote, run on every
          // (re)connect with no echo: the same silent cleartext leak the other
          // raw doors refuse (#1116), repeated automatically.
          const leak = cleartextE2eLeak(this.network.user_id, this.network.id, line);
          if (leak) {
            this.publishEphemeral({
              type: 'e2e',
              level: 'warn',
              target: leak.channel,
              text: `connect command: a raw ${leak.command} isn't encrypted — not sent on this E2E channel`,
            });
            continue;
          }
          if (this.takeRawMonitor(line)) continue;
          // A METADATA * CLEAR here is the user's like any other (#1189).
          const onMetadataSent = this.noteRawMetadata(line, 'user');
          lastSent = false;
          onLastSent = null;
          this.replies.send('user', line, undefined, {
            onSent: () => {
              onMetadataSent?.();
              lastSent = true;
              const next = onLastSent;
              onLastSent = null;
              next?.();
            },
            // Ahead of chat, with the autojoin: IDENTIFY before JOIN, both
            // before anything a client says meanwhile.
            priority: 'high',
          });
        } catch (_) {
          /* ignore */
        }
      }
    };
    runNext();
  }

  snapshot() {
    const a = this.awayState;
    return {
      networkId: this.network.id,
      state: this.state,
      // this.currentNick (server-tracked) not c.user.nick — the framework lags
      // updating c.user.nick during the 'connected' dispatch that triggers this
      // snapshot, which would otherwise ship a stale nick and clobber the input
      // bar after a taken-nick fallback (#362).
      nick: this.currentNick || this.network.nick,
      userModes: [...this.userModes].join(''),
      lagMs: this.lagMs,
      // Lines waiting in the outbound queue (#1149), kept current by
      // `send-queue` frames.
      sendQueueWaiting: this.sendQueueWaiting,
      // The user's messages held in it (#1326), kept current by `send-pending`
      // and `send-pending-done` frames.
      sendPending: [...this.pendingSends.values()],
      // Negotiated draft/multiline limits (or null) so the composer can gate its
      // split/flood hint and upload-as-.txt prompt on what will actually go on
      // the wire. Computed post-registration, which is when this snapshot is
      // pushed (setState('connected') fires after CAP). (#381)
      multilineLimits: this.multilineLimits(),
      // How this network folds names (#1425): the stored ISUPPORT CASEMAPPING,
      // or null when it never declared one (the legacy fold). A property of
      // the network row, so a disconnected network's blob carries it too;
      // kept current by `casemapping` frames.
      casemapping: networkCasemapping(this.network.id),
      // Channel-mode vocabulary for the channel modal and rank gating (#727).
      // Null until the registration burst ends (see clientModeSpec); then also
      // sent as a `mode-spec` frame, since 005 follows the 001 that pushes this.
      modeSpec: this.clientModeSpec(),
      // Whether reactions can be sent (and taken back) here, and whether a reply
      // carries its tag; kept current by `react-support` (#1101).
      ...this.clientTagSupport(),
      // The composer's split estimate measures by this (shared/wireBudget);
      // kept current by `line-budget` (#1043).
      userhostBytes: this.userhostBytes(),
      away: a.since
        ? {
            active: a.active,
            since: a.since,
            message: a.message,
            autoSet: a.autoSet,
            backAt: a.backAt,
          }
        : null,
      channels: Array.from(this.channels.values()).map((ch) => ({
        name: ch.name,
        topic: ch.topic,
        topicSetBy: ch.topicSetBy ?? null,
        topicSetAt: ch.topicSetAt ?? null,
        modes: [...(ch.modes || [])].join(''),
        modeParams: Object.fromEntries(ch.modeParams ?? []),
        createdAt: ch.createdAt ?? null,
        // Never the list (lurker#1292). Every channel's members in one frame
        // made the snapshot a single multi-MB message on a large account, past
        // the 1 MiB a URLSessionWebSocketTask reads by default; the first
        // receive failed and the app sat on "Connecting…" asking for the same
        // snapshot (lurker-ios#257). A client shows one nicklist at a time, so
        // the list arrives as a `names` frame with the buffer's first
        // hydration instead (wsHub sendNamesOnce). `members: []` keeps the
        // field's type, and `membersPending` is the flag every client already
        // reads as "hold what you have; this frame is not the list" (§9.1).
        members: [],
        membersPending: true,
        // IRCv3 metadata on the channel itself (#607).
        metadata: channelMetadataView(ch.metadata ?? {}, avatarClientUrl),
      })),
      // IRCv3 metadata (#607): every nick's record, keyed by lowercase nick
      // like peerPresence. Kept current by `user-metadata` frames. The limits
      // say whether the network speaks it at all (null = no).
      userMetadata: Object.fromEntries(
        [...this.userMetadata]
          .filter(([lower]) => this.metadataInSnapshot(lower))
          .map(([lower, record]) => [lower, userMetadataView(record, avatarClientUrl)]),
      ),
      metadataLimits: this.metadataLimits(),
      // Object keyed by lowercase nick → { nick, state, stateAt }. Lands
      // directly on states[networkId].peerPresence on snapshot apply, same
      // shape used by the live peer-presence event handler in the networks
      // store. Filtered to tracked peers so closed-DM rows don't leak.
      peerPresence: Object.fromEntries(
        listPeerPresenceForNetwork(this.network.id)
          .filter((row): row is PeerPresence => {
            if (row == null) return false;
            const lower = row.nick.toLowerCase();
            return this.trackedPeers.has(lower);
          })
          .map((row) => [row.nick.toLowerCase(), row]),
      ),
      // Lowercase nick → services account, for the tracked DM peers known to
      // be logged in (#646). Kept current by `peer-account` frames.
      peerAccounts: this.peerAccountsView(),
    };
  }
}

function sameModeParams(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [letter, value] of a) if (b.get(letter) !== value) return false;
  return true;
}

// Decide how a channel +k / -k MODE change should update the persisted key.
// Returns null for "leave the stored key alone" — the two cases that must NOT
// touch it are (a) a +k echoed WITHOUT its value (common in the on-join mode
// burst) and (b) a masked +k where the server sends the key as `*` to hide it
// from non-ops. Either would otherwise clobber the real key we stored at join
// time, so the channel would fail to auto-rejoin on the next reconnect. -k
// clears; +k with a real value sets. Pure + exported so the guard is unit-tested.
export function resolveKeyModeChange(
  sign: string,
  param: string | undefined,
): { key: string | null } | null {
  if (sign === '-') return { key: null };
  if (sign === '+' && param && param !== '*') return { key: param };
  return null;
}

// Pure helper for the pre-registration nick-fallback ladder. The configured
// nick is attempt -1 (already tried by `connect()` itself); on each subsequent
// ERR_NICKNAMEINUSE we ask for index 0..N-1 here. Digits-only, no underscore
// dance — modern ircds allow long nicks so the legacy 9-char cap is moot, and
// `bob1` reads more clearly than `bob___`. Returns null once exhausted so the
// caller can give up and notify the user.
const NICK_FALLBACK_MAX = 9;
export function computeFallbackNick(
  base: string | undefined | null,
  attemptIndex: number,
): string | null {
  if (!base) return null;
  if (attemptIndex < 0 || attemptIndex >= NICK_FALLBACK_MAX) return null;
  return `${base}${attemptIndex + 1}`;
}

const TLS_CERTIFICATE_VERIFY_HINT_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const TLS_CERTIFICATE_VERIFY_HINT_PATTERNS = [
  /self-signed certificate/i,
  /certificate has expired/i,
  /certificate/i,
  /unable to verify/i,
  /hostname\/ip does not match certificate/i,
];

function isCertificateVerificationTlsError(code: string, message: string): boolean {
  if (TLS_CERTIFICATE_VERIFY_HINT_CODES.has(code)) return true;
  if (code.includes('CERT') || code.startsWith('ERR_TLS_')) return true;
  return TLS_CERTIFICATE_VERIFY_HINT_PATTERNS.some((pattern) => pattern.test(message));
}

export function formatSocketCloseErrorMessage(
  err: Record<string, unknown>,
  where: string,
  onlyTrustedCertificates: boolean,
): string {
  const code = typeof err.code === 'string' ? err.code : '';
  const message =
    typeof err.message === 'string' && err.message.length > 0 ? err.message : 'unknown error';
  // ⚠ A proxy failure must not be reported as an ircd failure (#303). Without
  // this the user reads "Connection failed (irc.libera.chat:6697): connection
  // refused" when what refused was Tor on their own machine, and they go and
  // debug the wrong host. ProxyDialError already names the proxy and what it
  // said, so it is passed through whole rather than wrapped in an address that
  // was never dialled.
  if (code.startsWith('PROXY_')) return `Connection failed: ${message}.`;
  if (onlyTrustedCertificates && isCertificateVerificationTlsError(code, message)) {
    return `Connection failed (${where}): The server certificate could not be verified. To connect anyway, uncheck "Only allow trusted certificates" in this network's settings and reconnect.`;
  }
  const codePrefix = code ? `${code}: ` : '';
  return `Connection failed (${where}): ${codePrefix}${message}`;
}

// Numerics we suppress from the server buffer. Everything else is rendered
// verbatim by the 'raw' handler — default-show, so a numeric never silently
// vanishes the way it did under the old curated allowlist (#342). This set is
// only (a) numerics another handler already writes to the *same* server buffer
// (echoing the raw line would duplicate it) and (b) high-volume or
// Lurker-initiated floods. It grows only when we add a new server-buffer
// renderer (a deliberate act), and a miss shows a benign duplicate line, never
// a silent drop. A few lines are dropped outside this set, by who asked or
// who they concern and not by number: the 301 for a message to a peer whose
// presence the DM shows, a WHOIS the profile asked for, and the topic a JOIN
// volunteers (see the 'raw' handler). Note: 005 ISUPPORT is intentionally NOT here — the connect
// burst is part of the authentic server log.
const SERVER_BUFFER_DENIED_NUMERICS = new Set<string>([
  // RPL_LISTSTART/RPL_LIST/RPL_LISTEND — /LIST can be thousands of rows; cached
  // off-wire for the chanlist search (see the 'channel list' handlers).
  '321',
  '323',
  '322',
  // RPL_WHOREPLY/RPL_ENDOFWHO/RPL_WHOSPCRPL — Lurker auto-issues WHO on every
  // join; user-typed /who is rendered from the aggregated 'wholist' event.
  '352',
  '315',
  '354',
  // RPL_NAMREPLY/RPL_ENDOFNAMES — the server sends NAMES on every join; the
  // nicklist is the pretty surface (rebuilt from the parsed 'userlist' event),
  // so the raw per-batch lines are a redundant flood in the server buffer.
  '353',
  '366',
  // RPL_MON* and ERR_MONLISTFULL — MONITOR presence, surfaced by the presence
  // rail, not the buffer. A 734 can name a bouncer client's nick, and that
  // client gets it; the 'raw' handler gives Lurker's own nicks a notice.
  '730',
  '731',
  '732',
  '733',
  '734',
  // RPL_MOTDSTART/RPL_MOTD/RPL_ENDOFMOTD/ERR_NOMOTD — shown as a single block by
  // the 'motd' handler.
  '375',
  '372',
  '376',
  '422',
  // ERR_ERRONEUSNICKNAME/ERR_NICKNAMEINUSE — driven by the fallback ladder and
  // surfaced by the 'nick in use' handler.
  '432',
  '433',
  // RPL_UMODEGMSG — someone our caller ID turned away (#206). Said by the
  // 'unknown command' handler as a toast and a system-buffer line.
  '718',
  // IRCv3 metadata, 760–775 (#607): what Lurker reads lands in state, and the
  // rest acknowledges a SUB. A user's own GET/LIST is echoed by onMetadataLine.
  ...METADATA_NUMERICS,
]);

// What a refused /nick is told: 433 (taken) or 432 (not a nick this server
// allows, with its reason).
export function nickRefusalText(command: string, nick: string, reason: string): string {
  if (command === '433') return `Nick ${nick} is already in use.`;
  return reason ? `Nick ${nick} was refused: ${reason}` : `Nick ${nick} was refused.`;
}

// The mark on a WHOIS the asker shows itself (`profile` on the WS `raw`
// command): the reply router hands it back with each line of the reply.
const PROFILE_WHOIS = 'profile-whois';

// The WHOIS numerics irc-framework reads into its 'whois' event
// (commands/handlers/user.js). Any other line of a WHOIS reply is one an ircd
// added, and is passed on as text.
const WHOIS_MODELLED_NUMERICS = new Set([
  '276',
  '301',
  '307',
  '310',
  '311',
  '312',
  '313',
  '317',
  '318',
  '319',
  '320',
  '330',
  '335',
  '338',
  '344',
  '378',
  '379',
  '569',
  '671',
]);

// Whether irc-framework reads this WHOIS line into its 'whois' event. Two it
// declines when the text is not the shape it expects: a 378 with no
// `user@host ip`, and a 338 with no host and IP (UnrealIRCd's other use).
export function whoisLineModelled(command: string, params: string[]): boolean {
  if (!WHOIS_MODELLED_NUMERICS.has(command)) return false;
  if (command === '378') return /.*@([^ ]+) ([^ ]+).*$/.test(params[params.length - 1] ?? '');
  if (command === '338') {
    const userHost = params[params.length - 3] || '';
    return !!params[params.length - 2] && !!userHost.substring(userHost.indexOf('@') + 1);
  }
  return true;
}

// True for numerics another handler already surfaces (or that would flood), so
// the 'raw' handler skips them. See SERVER_BUFFER_DENIED_NUMERICS.
export function isServerBufferDeniedNumeric(command: string): boolean {
  return SERVER_BUFFER_DENIED_NUMERICS.has(command);
}

// Format one user from a parsed 'wholist' event into a /who line for the server
// buffer. The event carries parsed fields, not the raw 352 wire line (which we
// denylist to avoid the auto-WHO flood), so we reconstruct a readable line
// here. Returns null for a malformed entry.
export function formatWhoReplyLine(u: Record<string, unknown> | null | undefined): string | null {
  if (!u || !u.nick) return null;
  const nick = String(u.nick);
  const ident = u.ident ? String(u.ident) : '';
  const host = u.hostname ? String(u.hostname) : '';
  const mask =
    ident && host ? ` (${ident}@${host})` : host ? ` (${host})` : ident ? ` (${ident})` : '';
  const server = u.server ? ` ${String(u.server)}` : '';
  const flags = u.away ? ' away' : '';
  const real = u.real_name ? ` — ${String(u.real_name)}` : '';
  const chan = u.channel ? `${String(u.channel)} ` : '';
  return `${chan}${nick}${mask}${server}${flags}${real}`.trim();
}

// Friendly, user-facing messages for channel-join rejections, keyed by the raw
// IRC numeric. irc-framework models 405/471/473/474/475 as 'irc error' events
// (use joinRejectionMessageByTag for those); 476/477 it doesn't map at all and
// they arrive via the 'unknown command' event. Both paths funnel into the same
// client `join-error` toast so the failure shows up on the channel the user
// tried to join (#260).
const JOIN_REJECTION_MESSAGES: Record<string, string> = {
  '405': 'You have joined too many channels.', // ERR_TOOMANYCHANNELS
  '471': 'This channel is full.', // ERR_CHANNELISFULL (+l)
  '473': 'This channel is invite-only.', // ERR_INVITEONLYCHAN (+i)
  '474': 'You are banned from this channel.', // ERR_BANNEDFROMCHAN (+b)
  '475': 'This channel requires a key (password).', // ERR_BADCHANNELKEY (+k)
  '476': 'Bad channel mask.', // ERR_BADCHANMASK
  '477': 'This channel requires a registered nickname.', // ERR_NEEDREGGEDNICK
};

// Does a connect_commands script look like it talks to services? Matched as a
// FAMILY, not a list of bot names — an enumeration keeps missing entries
// (SaslServ, HostServ, and Undernet's `X ... LOGIN`, which uses none of the
// usual verbs). Any `*Serv` pseudo-client counts, plus the identification
// verbs, which is what catches the two networks whose services aren't named
// that way: QuakeNet's `PRIVMSG Q@CServe... :AUTH` and Undernet's X.
//
// Deliberately over-inclusive: `PRIVMSG ChanServ :OP #foo` isn't
// identification, but a script talking to services at all is a script that
// probably identified first, and waiting costs nothing but a retry. Ordinary
// uses — `JOIN #foo`, `PING connectcmd`, `MODE me +x` — carry none of this and
// correctly read as "nothing to wait for".
const SERVICES_IDENTIFY_HINT = /\b(?:\w*serv|identify|auth|login|sasl)\b/i;

// The subset of join rejections that say something durable about US and this
// channel, rather than about the moment. These are the ones worth cancelling
// an auto-rejoin over — see stopAutojoining for why the others are excluded
// and why acting on one rejection is safe.
const PERMANENT_JOIN_REJECTION_TAGS = new Set([
  'invite_only_channel', // 473 (+i) — we are not on the invex
  'banned_from_channel', // 474 (+b) — and retrying reads as ban evasion to ops
  'bad_channel_key', // 475 (+k) — the key we hold is wrong; it will stay wrong
]);

// Why each is durable enough to act on, in one line: for 473 the invex is the
// thing that would let us in and we are not on it; for 474 the ban is; for 475
// the stored key is, and MODE -k is what clears it. None of the three resolves
// by waiting, which is exactly what an auto-rejoin does.
const PERMANENT_JOIN_REJECTION_REASONS: Record<string, string> = {
  invite_only_channel: 'it is invite-only (+i)',
  banned_from_channel: 'you are banned from it (+b)',
  bad_channel_key: 'the saved channel key is wrong (+k)',
};

// irc-framework's 'irc error' event reports a short string tag instead of the
// numeric; map the channel-join rejection tags onto the same messages.
const JOIN_REJECTION_TAGS: Record<string, string> = {
  too_many_channels: JOIN_REJECTION_MESSAGES['405'],
  channel_is_full: JOIN_REJECTION_MESSAGES['471'],
  invite_only_channel: JOIN_REJECTION_MESSAGES['473'],
  banned_from_channel: JOIN_REJECTION_MESSAGES['474'],
  bad_channel_key: JOIN_REJECTION_MESSAGES['475'],
};

// Resolve a published event's channel target to the case we know the channel
// by. IRC channels are case-insensitive, so an event the server relays with a
// different case (DALnet's registered #Christian vs. the #christian you joined)
// must map onto the same buffer instead of forking a new one (#268). Returns
// the input unchanged for non-channel targets and channels we don't track.
export function canonicalChannelTarget(
  target: string | undefined,
  channels: Map<string, { name: string }>,
): string | undefined {
  if (!target || !isChannelTarget(target)) return target;
  const known = channels.get(target.toLowerCase());
  return known ? known.name : target;
}

// Matches a conventional "[#chan] …" channel-context body prefix, also tolerating
// (#chan), <#chan>, {#chan}. Accepts every channel prefix (#724) — it used to be
// restricted to `#` "to match Lurker's routing, which treats only `#` as a
// channel", which is the misclassification that has since been fixed. Widening
// is safe here for the reason the old comment already gave: the captured name is
// validated against the JOINED set before use, so a bracketed `[+nope]` in an
// ordinary notice still resolves to nothing.
const CHANNEL_CONTEXT_PREFIX = new RegExp(
  `^\\s*[[(<{]\\s*([${CHANNEL_PREFIX_CLASS}][^\\])>}\\s]+)\\s*[\\])>}]`,
);

// A nick-addressed NOTICE sometimes belongs in a channel rather than a DM with
// the sender: services announce per-channel info to your nick (Atheme ENTRYMSG,
// ChanServ welcome) either via the IRCv3 +channel-context client tag or a
// conventional "[#chan] …" body prefix. Mirrors weechat's notice_welcome_redirect
// and irssi's notice_channel_context: redirect to the referenced channel, but ONLY
// when it's a channel we're currently JOINED to (so a stray tag/prefix can't
// fabricate a buffer), returning its canonical (joined) casing. Every channel
// prefix qualifies since #724 — membership, not the prefix set, is the gate. The tag wins over
// the body prefix. Returns null when there's no usable, joined-channel context.
const CHANNEL_CONTEXT_TAGS = ['+channel-context', '+draft/channel-context'];

// The channel a line's +channel-context tag names, joined or not: the ratified
// name, else the draft one. Null with neither, or with no channel named.
export function channelContextTag(tags: Record<string, string> | undefined): string | null {
  for (const tag of CHANNEL_CONTEXT_TAGS) {
    const name = tags?.[tag];
    if (name && isChannelTarget(name)) return name;
  }
  return null;
}

export function resolveChannelContext(
  tags: Record<string, string> | undefined,
  body: string | undefined,
  channels: Map<string, { name: string }>,
  // The network's own fold of a name (CASEMAPPING): `#help[en]` and `#help{en}`
  // are one channel under rfc1459.
  fold: (name: string) => string,
): string | null {
  const joinedChannel = (name: string | undefined): string | null => {
    if (!name || !isChannelTarget(name)) return null;
    const folded = fold(name);
    for (const known of channels.values()) {
      if (fold(known.name) === folded) return known.name;
    }
    return null;
  };
  // The ratified name, then the draft one that older senders still use
  // (#1614). Each on its own: one that is empty, or names a channel we are not
  // in, does not hide the other.
  const tagged =
    joinedChannel(tags?.['+channel-context']) ?? joinedChannel(tags?.['+draft/channel-context']);
  if (tagged) return tagged;
  const match = typeof body === 'string' ? body.match(CHANNEL_CONTEXT_PREFIX) : null;
  return match ? joinedChannel(match[1]) : null;
}

export function joinRejectionMessage(numeric: string): string | null {
  return JOIN_REJECTION_MESSAGES[numeric] || null;
}

export function joinRejectionMessageByTag(tag: string): string | null {
  return JOIN_REJECTION_TAGS[tag] || null;
}

// Send rejections (an outgoing PRIVMSG/NOTICE the server refused) differ from
// join rejections: the user is sitting in the buffer they sent to, having
// already seen the message optimistically echoed (ircManager.send). So we
// surface these as an inline error line in that buffer — not a "Couldn't join"
// toast and not the easy-to-miss server buffer (#283). irc-framework models
// ERR_CANNOTSENDTOCHAN (404) and ERR_CANNOTSENDTOUSER (531) as 'irc error'
// events with these tags; the value says which buffer the failure belongs in.
const SEND_REJECTION_TAGS: Record<string, 'channel' | 'nick'> = {
  cannot_send_to_channel: 'channel',
  cannot_send_to_user: 'nick',
};

export function sendRejectionTargetKind(tag: string): 'channel' | 'nick' | null {
  return SEND_REJECTION_TAGS[tag] || null;
}

// Command-result errors: a numeric that reports why a channel COMMAND failed —
// a kick, an invite, a mode change, a topic set. A third bucket alongside the
// two already here, and the one that had nowhere to go: join rejections (#260)
// belong on a channel with no buffer yet, send rejections (#283) belong where
// the refused message was typed, and these belong in the channel the command
// was run in. Until now they fell through to the generic server-buffer line, so
// the user sat in #channel, ran /kick, saw nothing happen, and the reason was
// buried somewhere they weren't looking (#434).
//
// Indexes are into the RAW wire params, params[0] being our own nick. We read
// the line ourselves rather than take irc-framework's parsed 'irc error' event
// because its generic map is not reliable here, verified against 4.x:
//   - ERR_USERNOTINCHANNEL (441) is off by one against its own 443 mapping. It
//     reports OUR nick as `nick` and the target NICK as `channel`, so routing on
//     event.channel would publish into a buffer named after a user.
//   - ERR_USERONCHANNEL (443) carries no `reason` at all.
//   - ERR_KEYSET (467) and ERR_BANLISTFULL (478) it doesn't model, so they never
//     reach an 'irc error' event in the first place.
// The 'raw' handler sees every line with its params intact, which makes one
// table cover all of them.
//
// The message is ours rather than the server's trailing text, for the same
// reason JOIN_REJECTION_MESSAGES exists: several of these numerics send a
// sentence FRAGMENT meant to be prefixed by a param ("is already on channel"),
// which reads as nonsense on its own. Each entry reads whatever else it needs
// out of the params itself and returns null to decline, since what those params
// mean differs per numeric. The server's own line is still logged verbatim to
// the server buffer by the 'raw' handler, so nothing is lost by not quoting it.
type WireParams = readonly (string | undefined)[];
const nonEmpty = (v: string | undefined): v is string => typeof v === 'string' && v.length > 0;
// A single letter, so a server that omits the list-mode param and leaves the
// trailing reason in its place can't be interpolated into the sentence.
const isModeChar = (v: string | undefined): v is string =>
  typeof v === 'string' && /^[a-zA-Z]$/.test(v);

const COMMAND_RESULT_ERRORS: Record<
  string,
  { channel: number; message: (params: WireParams) => string | null }
> = {
  // ERR_CHANOPRIVSNEEDED — <client> <channel> :You're not channel operator
  '482': { channel: 1, message: () => "You're not a channel operator." },
  // ERR_USERNOTINCHANNEL — <client> <nick> <channel> :They aren't on that channel
  '441': {
    channel: 2,
    message: (p) => (nonEmpty(p[1]) ? `${p[1]} isn't on this channel.` : null),
  },
  // ERR_USERONCHANNEL — <client> <nick> <channel> :is already on channel
  '443': {
    channel: 2,
    message: (p) => (nonEmpty(p[1]) ? `${p[1]} is already on this channel.` : null),
  },
  // ERR_KEYSET — <client> <channel> :Channel key already set
  '467': { channel: 1, message: () => 'The channel key is already set.' },
  // ERR_BANLISTFULL — <client> <channel> <char> :Channel list is full. The char
  // is the list that filled up, and it is not always +b: hitting the
  // invite-exception (+I) or quiet (+q) limit gets the same numeric, so naming
  // bans unconditionally would tell the user about the wrong list.
  '478': {
    channel: 1,
    message: (p) =>
      isModeChar(p[2]) ? `The channel's +${p[2]} list is full.` : 'That channel list is full.',
  },
};

// Resolve a raw numeric into the channel it concerns and the line to show
// there, or null if it isn't one of these / the params don't hold up. Callers
// still have to check we're actually JOINED to the channel before publishing:
// a command aimed at a channel you're not in has no buffer to land in, and
// fabricating one would be worse than the server buffer.
export function commandResultError(
  numeric: string,
  params: WireParams,
): { channel: string; text: string } | null {
  const spec = COMMAND_RESULT_ERRORS[numeric];
  if (!spec) return null;
  const channel = params[spec.channel];
  // Guards the 441-shaped case above from the other direction too: if a server
  // ever ships these params in a different order, a non-channel value here
  // fails the test and the line stays in the server buffer.
  if (typeof channel !== 'string' || !isChannelTarget(channel)) return null;
  const text = spec.message(params);
  return text ? { channel, text } : null;
}

// The reply to a TOPIC query as the line to show in its channel, or null for
// any other numeric. Callers check we're in the channel, as above.
//   331 <client> <channel> :No topic is set
//   332 <client> <channel> :<topic>
//   333 <client> <channel> <setter> <ts>, or <channel> <ts> alone on some
//       servers (weechat irc-protocol.c:5275 reads both)
// The setter is a nick or a whole nick!user@host; the nick is what we say.
export function topicReplyLine(
  numeric: string,
  params: WireParams,
  stamp: (at: Date) => string,
): { channel: string; text: string } | null {
  if (numeric !== '331' && numeric !== '332' && numeric !== '333') return null;
  const channel = params[1];
  if (typeof channel !== 'string' || !isChannelTarget(channel)) return null;
  if (numeric === '331') return { channel, text: `No topic is set for ${channel}.` };
  if (numeric === '332') {
    const topic = params[2];
    if (typeof topic !== 'string') return null;
    return topic
      ? { channel, text: `Topic for ${channel}: ${topic}` }
      : { channel, text: `No topic is set for ${channel}.` };
  }
  const rest = params.slice(2).filter((p): p is string => typeof p === 'string' && p !== '');
  const ts = rest.length && /^\d+$/.test(rest[rest.length - 1]) ? rest[rest.length - 1] : null;
  const setter = (ts === null ? rest[0] : rest.length > 1 ? rest[0] : undefined)?.split('!')[0];
  const iso = unixSecondsToIso(ts ?? undefined);
  if (!setter && !iso) return null;
  const parts = [setter ? `Set by ${setter}` : 'Set', iso ? stamp(new Date(iso)) : ''];
  return { channel, text: parts.filter(Boolean).join(' · ') };
}

// A line of a channel's ban, exception, invite-exception or quiet list as the
// line to show in that channel, or null for any other numeric (#315). Callers
// check we're in the channel and that the user asked, as for a topic.
//   367 <client> <channel> <mask> [<setter> [<ts>]]            end 368
//   348 <client> <channel> <mask> [<setter> [<ts>]]            end 349
//   346 <client> <channel> <mask> [<setter> [<ts>]]            end 347
//   728 <client> <channel> <letter> <mask> [<setter> [<ts>]]   end 729
// The shapes modeList.ts reads for the channel modal; a 367 can come with the
// mask alone. Which numerics are a list's is the router's table
// (listModeNumerics): a list it cannot track has no asker, and is not said.
// An end's text is what to say when the list had nothing in it.
const MODE_LIST_WORDS: Record<string, { one: string; none: string }> = {
  b: { one: 'Ban', none: 'No bans are set' },
  e: { one: 'Ban exception', none: 'No ban exceptions are set' },
  I: { one: 'Invite exception', none: 'No invite exceptions are set' },
  q: { one: 'Quiet', none: 'No quiets are set' },
};

export function modeListReplyLine(
  numeric: string,
  params: WireParams,
  stamp: (at: Date) => string,
): { channel: string; end: boolean; text: string } | null {
  for (const [letter, words] of Object.entries(MODE_LIST_WORDS)) {
    const numerics = listModeNumerics(letter);
    if (!numerics || (numeric !== numerics.item && numeric !== numerics.end)) continue;
    const channel = params[1];
    if (typeof channel !== 'string' || !isChannelTarget(channel)) return null;
    if (numeric === numerics.end) {
      return { channel, end: true, text: `${words.none} on ${channel}.` };
    }
    const at = numeric === '728' ? 3 : 2;
    const mask = params[at];
    if (typeof mask !== 'string' || !mask) return null;
    const setter = params[at + 1];
    const iso = unixSecondsToIso(params[at + 2]);
    const parts = [
      `${words.one}: ${mask}`,
      typeof setter === 'string' && setter ? `set by ${setter.split('!')[0]}` : '',
      iso ? stamp(new Date(iso)) : '',
    ];
    return { channel, end: false, text: parts.filter(Boolean).join(' · ') };
  }
  return null;
}

// ERR_NOSUCHNICK (401) is the failure you actually hit first — you kick or
// invite a nick that has since left the network, or you fat-finger it — and it
// is the one numeric in this family that names NO channel, so commandResultError
// can't place it. The only thing that knows which buffer it belongs to is the
// command we just sent, and we sent it: every slash command and member-menu
// action goes out through IrcConnection.raw(), so unlike the client the server
// can read the outgoing line and remember what it aimed at.
//
// What gets remembered is INTENT, not just "a channel command happened": the
// last thing we did that names this nick, and whether it had a channel. That
// distinction is the whole design, because a nick's 401 is ambiguous the moment
// you do two different things with it. Kick fartboy in #chan, then open a query
// and message them: both bounce 401, and only the first belongs in the channel.
// Recording the query send as a channel-less intent — and consuming an intent
// when it is used — is what keeps the second one out of #chan.
//
// A `null` channel therefore is not "nothing to record". It is a positive
// statement that the user's last move on this nick was a direct one, and it has
// to overwrite whatever a channel command left behind.
const NICK_ONLY_COMMANDS = new Set(['WHOIS', 'WHOWAS', 'PRIVMSG', 'NOTICE']);

export function outgoingNickIntents(line: string): Array<{ nick: string; channel: string | null }> {
  const parts = line.trim().split(/ +/);
  const verb = (parts[0] || '').toUpperCase();
  const out: Array<{ nick: string; channel: string | null }> = [];
  const add = (nick: string | undefined, channel: string | null) => {
    if (!nick || isChannelTarget(nick)) return;
    if (channel !== null && !isChannelTarget(channel)) return;
    out.push({ nick, channel });
  };
  if (verb === 'KICK') {
    // KICK <channel>[,<channel>] <user>[,<user>] [:reason] — the reason is
    // never read, so a word in it that happens to be a nick is not a target.
    for (const channel of (parts[1] || '').split(',')) {
      for (const nick of (parts[2] || '').split(',')) add(nick, channel);
    }
  } else if (verb === 'INVITE') {
    // INVITE <nick> <channel> — the operand order is the other way round.
    add(parts[1], parts[2] ?? null);
  } else if (verb === 'MODE') {
    // MODE <channel> <modes> [args…]. Which args are nicks depends on the mode
    // string read against CHANMODES/PREFIX, and we deliberately don't work that
    // out: recording a ban mask or a limit as though it were a nick is inert,
    // because it can only ever match a 401 that names that exact string, and a
    // 401 names a bare nick.
    for (const arg of parts.slice(3)) add(arg, parts[1] ?? null);
  } else if (NICK_ONLY_COMMANDS.has(verb)) {
    // Named the nick with no channel in sight — the superseding case above.
    for (const nick of (parts[1] || '').split(',')) add(nick, null);
  }
  return out;
}

// The user-mode change in an outgoing `MODE <nick> <modes>` line (#1181), past
// an IRCv3 tag block a bouncer client may have put in front of it, or null for
// anything else: a channel MODE or a query (`MODE nick`). A line with a
// parameter is an oper's snomask (`-i+s +cF`), the one user mode that takes
// one; `s` is left out of it, since `+s` replayed without its mask would set a
// different one, and the rest of the line still counts.
export function parseUserModeRequest(line: string): { target: string; modes: string } | null {
  const parsed = /^\s*(?:@\S+\s+)?MODE\s+(\S+)\s+:?([+-]\S*)(\s+\S.*)?$/i.exec(line);
  if (!parsed || isChannelTarget(parsed[1])) return null;
  const modes = parsed[3] ? parsed[2].replace(/s/g, '') : parsed[2];
  return { target: parsed[1], modes };
}

// What a stored user_modes value must look like to be sent: `+g`, `+gR-i`.
const USER_MODE_STRING = /^(?:[+-][A-Za-z]+)+$/;

// Each `[sign, letter]` in a mode string, in order.
function userModeEntries(modes: string): Array<['+' | '-', string]> {
  const out: Array<['+' | '-', string]> = [];
  let sign: '+' | '-' = '+';
  for (const ch of modes) {
    if (ch === '+' || ch === '-') sign = ch;
    else if (/[A-Za-z]/.test(ch)) out.push([sign, ch]);
  }
  return out;
}

// Fold a user-mode change into the kept modes, as `+gR-i`, or null when none
// are left. A letter's opposite undoes it, so `-g` after `+g` leaves nothing,
// and `-i` with nothing kept is kept, for a network whose default is +i.
export function mergeUserModes(stored: string | null, change: string): string | null {
  const kept = new Map(userModeEntries(stored ?? '').map(([sign, letter]) => [letter, sign]));
  for (const [sign, letter] of userModeEntries(change)) {
    if (kept.has(letter) && kept.get(letter) !== sign) kept.delete(letter);
    else kept.set(letter, sign);
  }
  let add = '';
  let remove = '';
  for (const [letter, sign] of kept) {
    if (sign === '+') add += letter;
    else remove += letter;
  }
  const merged = (add ? `+${add}` : '') + (remove ? `-${remove}` : '');
  return merged || null;
}

// True for numerics commandResultError owns, keyed by the tag irc-framework
// reports on its 'irc error' event. The routing itself happens on the raw line;
// this exists so the same error doesn't ALSO get written to the server buffer as
// a tag line. That line was always a duplicate of the raw one the 'raw' handler
// logs — routed or not — so suppressing it is not conditional on the routing
// having found a buffer.
const COMMAND_RESULT_ERROR_TAGS = new Set<string>([
  'chanop_privs_needed', // 482
  'user_not_in_channel', // 441
  'user_on_channel', // 443
]);

export function isCommandResultErrorTag(tag: string): boolean {
  return COMMAND_RESULT_ERROR_TAGS.has(tag);
}

// ERR_NEEDREGGEDNICK (477) is overloaded: a server sends it both to refuse a
// JOIN (the channel requires a registered nick, +R) and to refuse a PRIVMSG to
// a channel you are already in (you must identify to speak). irc-framework
// doesn't model 477 at all, so both arrive via the 'unknown command' event with
// no way to tell them apart from the numeric alone. The reliable signal is
// whether we're currently in the channel — if we are, it cannot be a join
// failure, so it's a speak rejection and belongs inline in that channel rather
// than as a misleading "Couldn't join" toast (#283).
export function isOverloadedSpeakRejection(numeric: string, joinedToChannel: boolean): boolean {
  return numeric === '477' && joinedToChannel;
}

// User-facing line for a refused outgoing message. The buffer it lands in makes
// the target obvious, so we lead with the server's own reason (which usually
// names the requirement, e.g. "you need to be identified to a registered
// account to speak") and fall back to a generic hint when the server omits one.
export function sendRejectionText(reason: string | null | undefined): string {
  const r = (reason || '').trim();
  return r
    ? `Message not delivered — ${r}`
    : 'Message not delivered — the server rejected it (you may need to register or identify your nick).';
}

// Why a DM was refused by a user mode (#206), in the words sendRejectionText
// wraps — undefined for a numeric that isn't one. 716 and 494 send a sentence
// fragment ("is in +g mode and must manually allow you…"), so theirs is ours;
// 486 is a whole sentence on solanum and bahamut alike, so it stays the
// server's (and null falls back to the register-or-identify default).
export function dmRefusalReason(
  command: string,
  target: string,
  reason: string | null,
): string | null | undefined {
  switch (command) {
    case '716': // ERR_TARGUMODEG: they have caller ID on (+g, or +G)
      return `${target} has caller ID on and hasn't accepted you.`;
    case '494': // ERR_OWNMODE: we're +g, and they can't be added to answer us
      return `you have caller ID on and your accept list is full, so ${target} couldn't be added to answer you.`;
    case '486': // ERR_NONONREG: they're +R and we aren't identified
      return reason;
    default:
      return undefined;
  }
}

// Who an RPL_UMODEGMSG (718) says tried to message us. solanum, ratbox and
// InspIRCd send `<me> <nick> <user@host> :…`; hybrid packs the two as
// `<me> <nick[user@host]> :…` (doc/features/modeg.txt in solanum).
export function parseCallerIdNotice(
  params: string[],
): { nick: string; userhost: string | null } | null {
  if (params.length >= 4 && params[1]) return { nick: params[1], userhost: params[2] || null };
  // Greedy to the LAST bracket pair: a nick may hold brackets itself (foo[m]).
  const packed = /^(\S+)\[([^[\]\s]+)\]$/.exec(params[1] ?? '');
  if (packed) return { nick: packed[1], userhost: packed[2] };
  return params[1] ? { nick: params[1], userhost: null } : null;
}

// Render an unhandled server numeric into a single server-buffer line. Only
// 3-digit numerics are surfaced (the catch-all should stay quiet on stray
// command words); the first param is always the recipient nick and is dropped,
// and the remaining params — where the human-readable content lives — are
// joined. Returns null for non-numerics and empty bodies.
export function formatUnknownNumeric(
  msg: { command?: string; params?: string[] } | null | undefined,
): string | null {
  if (!msg) return null;
  const command = (msg.command || '').toString();
  if (!/^\d{3}$/.test(command)) return null;
  const params = msg.params || [];
  const body = params
    .slice(1)
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
    .join(' ')
    .trim();
  return body || null;
}
