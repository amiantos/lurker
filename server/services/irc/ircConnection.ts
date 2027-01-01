// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import IRC from 'irc-framework';
import { ircLineParser, type Client as IrcClient, type ConnectOptions } from 'irc-framework';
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
} from '../../db/messages.js';
import { renameBuffer } from '../../db/renameBuffer.js';
import type { RuleScopeMoves } from '../../db/ruleScopeRename.js';
import { CHANNEL_RENAME_CAP } from '../../../shared/channelRename.js';
import { refoldNetworkBuffers } from '../../db/refoldBuffers.js';
import { normalizeCasemapping } from '../../db/casemapping.js';
import {
  METADATA_CAP,
  METADATA_NUMERICS,
  channelMetadataView,
  userMetadataView,
  type MetadataLimits,
  type MetadataRecord,
} from './ircMetadata.js';
import { avatarClientUrl } from '../media/avatarProxy.js';
import {
  type Network,
  getNetwork,
  networkProxy,
  setNetworkUserModes,
  updateNetwork,
} from '../../db/networks.js';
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
} from '../../db/buffers.js';
import { unfavoriteBuffer, isFavoriteDmPeer } from '../../db/favoriteBuffers.js';
import { uncategorizeBuffer } from '../../db/categories.js';
import { clearBufferNumberByName } from '../../db/bufferNumbers.js';
import { joinedChannelBufferId, resolveBufferIdByNetwork } from '../../db/bufferResolve.js';
import { REDACTION_CAP } from '../../../shared/redaction.js';
import { addReaction, findReactionParent, removeReaction } from '../../db/reactions.js';
import { isValidReactionValue } from '../../../shared/reactions.js';
import {
  REPLY_LINE_TYPES,
  replyMsgidFromTags,
  type ReplyContext,
} from '../../../shared/replies.js';
import { evaluateIgnores } from '../../../shared/ignoreMatch.js';
import * as chanlistDb from '../../db/chanlist.js';
import {
  type PeerPresence,
  type PeerState,
  getPeerPresence,
  listPeerPresenceForNetwork,
} from '../../db/peerPresence.js';
import highlightRulesService from '../rules/highlightRulesService.js';
import ignoreRulesService from '../rules/ignoreRulesService.js';
import connectScheduler from './connectScheduler.js';
import restoreGate from '../restoreGate.js';
import type { RestoreSlot } from '../restoreGate.js';
import { envInt as reconnectEnvInt } from '../../utils/envInt.js';
import { relayedBy } from '../../utils/relayMsg.js';
import { decideStamp } from '../insertDecisions.js';
import * as systemLog from '../systemLog.js';
import { cachedSetting, effectiveSetting } from '../settingsService.js';
import { findUserById } from '../../db/users.js';
import { isNodeMode } from '../../utils/edition.js';
import { deriveIdent } from '../../../shared/ident.js';
import { validateClientCertPair, isClientCertProblem } from '../../utils/clientCert.js';
import { getEngineMark, pruneEngineMarks, storeUnderMark } from '../../db/engineMarks.js';
import { isProxyProblem, type ProxyConfig } from '../../../shared/proxy.js';
import { mayUseProxy } from '../networkPolicy.js';
import { ProxyTransport } from './proxyTransport.js';
import { MonitorList, type MonitorSync } from './monitorList.js';
import { ReplyRouter, listModeNumerics, type Asker, type ReplyOwner } from './replyRouter.js';
import {
  servicesLoginFromMessage,
  servicesLoginFromRaw,
  type ServicesLogin,
} from './servicesLogin.js';
import { CommandIssuers, isErrorNumeric } from './commandIssuers.js';
import { ChathistoryBackfill } from './chathistoryBackfill.js';
import { ModeListCollector, type ModeListResult } from './modeList.js';
import { classifyModeChange, modeLetter } from '../../../shared/modes.js';
import { parseModeSpec, sortByRank, type ModeSpec } from '../../../shared/channelModes.js';
import { unixSecondsToIso } from '../../utils/unixTime.js';
import { wallClockStamp } from '../../utils/timeZone.js';
import { registerIdent, unregisterIdent, isIdentConfigured } from '../identd.js';
import { timeIrcEvent, timeIrcLine } from '../syncWork.js';
import { EngineLink, engineConfigured, engineConnectionId } from '../engineLink.js';
import {
  ENGINE_CLOSE,
  EngineTransport,
  engineCloseCode,
  swallowedWhileRestoring,
  type EnginePhase,
  type EnginePhaseInfo,
} from '../engineTransport.js';
import {
  reattachAbandoned,
  reattachGap,
  reattachLive,
  reattachStarted,
  type Reattach,
} from '../engineReattachLog.js';
import {
  MESSAGE_MAX_BYTES,
  hasInteriorNewline,
  partitionMultiline,
  reassembleMultiline,
  splitAction,
  splitSay,
  type MultilineLimits,
  type MultilineWireMessage,
} from './messageSplit.js';
import { DEFAULT_HOSTLEN, MAX_HOSTLEN, textBudget } from '../../../shared/wireBudget.js';
import fishManager from '../fish/manager.js';
import { parseDh1080 } from '../fish/dh1080.js';
import { SendPacer, type SendPriority, type WriteOptions } from './sendPacer.js';
import { installStallAwarePingTimeout, STALL_LATE_MS } from './stallAwarePingTimeout.js';
import type { LineHooks } from './ircManager.js';
import { planChannelRejoins } from './channelRejoins.js';
import type { CtcpAnswerer } from './ctcp.js';
import type { DccTransferRow } from '../../db/dccTransfers.js';
import { randomBytes } from 'node:crypto';
import {
  isChannelTarget,
  channelReadings,
  isDccChatTarget,
  isSinglePeerTarget,
} from '../../../shared/channels.js';
import {
  outgoingAddr,
  DEFAULT_QUIT_MESSAGE,
  type ReconnectGate,
  MAX_CONSECUTIVE_SASL_FAILURES,
  ircPingTiming,
  QUIT_GRACE_MS,
  netSocketOf,
  reconnectBackoffMs,
  classifyServerBan,
  isTerminalSaslFailure,
  LOGIN_ANSWER_MS,
  nickAskedIn,
  computeFallbackNick,
  formatSocketCloseErrorMessage,
  nickRefusalText,
  SERVICES_IDENTIFY_HINT,
} from './connectPolicy.js';
import {
  RESTORE_QUIET_NUMERICS,
  RESTORE_QUIET_MS,
  RESTORE_STEP_DEADLINE_MS,
  RESTORE_STEP_SLOT_CAP_MS,
  type RestoreReply,
  RESTORE_REPLY_OF,
  RESTORE_WHO_MAX_MEMBERS,
  ENGINE_REATTACH_WAIT_MS,
  DETACHED_LOG,
  burstPayload,
} from './restore.js';
import {
  NON_PERSISTED_TYPES,
  IRC_HANDLER_WARN_MS,
  type SendHooks,
  PENDING_ECHO_WAIT_MS,
  type PendingSend,
  type IrcEvent,
  type MovedNotice,
  type EnrichedEvent,
  isDmTargetName,
  normalizeEventTime,
  batchTypeOf,
  isHistoryReplayBatch,
  messageTags,
  extractExtras,
  buildUserhost,
} from './events.js';
import { currentSendKey } from './sendKey.js';
import {
  SEND_REJECTION_ATTRIBUTION_MS,
  TYPING_MIN_GAP_MS,
  TYPING_FORGET_MS,
  TYPING_STATES,
  type TypingOut,
  outgoingNickIntents,
  parseUserModeRequest,
  USER_MODE_STRING,
  userModeEntries,
  mergeUserModes,
} from './outbound.js';
import {
  type ChannelMember,
  type ChannelState,
  type ModeEntry,
  memberSnapshot,
  normalizeAccount,
  sameModeParams,
  resolveKeyModeChange,
  canonicalChannelTarget,
  CHANNEL_CONTEXT_TAGS,
  channelContextTag,
  resolveChannelContext,
} from './channelState.js';
import { type AwayState, monitorLimitFromIsupport } from './presence.js';
import {
  PROFILE_WHOIS,
  PROFILE_WHOIS_REMOTE,
  isProfileWhoisTag,
  WHOIS_MODELLED_NUMERICS,
  whoisLineModelled,
  isServerBufferDeniedNumeric,
  formatWhoReplyLine,
  PERMANENT_JOIN_REJECTION_TAGS,
  PERMANENT_JOIN_REJECTION_REASONS,
  joinRejectionMessage,
  joinRejectionMessageByTag,
  sendRejectionTargetKind,
  commandResultError,
  topicReplyLine,
  modeListReplyLine,
  isCommandResultErrorTag,
  isOverloadedSpeakRejection,
  sendRejectionText,
  dmRefusalReason,
  parseCallerIdNotice,
  formatUnknownNumeric,
} from './replyLines.js';
import { DccController, type DccHost } from './dccController.js';
import { MetadataController, type MetadataHost } from './metadataController.js';
import { PresenceController, type PresenceHost } from './presenceController.js';
import { CtcpController } from './ctcpController.js';
import type { CtcpHost } from './ctcpController.js';

export class IrcConnection {
  network: Network;
  onEvent: (event: EnrichedEvent) => void;
  /** A frame for all of the user's clients that isn't an IRC event (a DCC
   *  transfer row). */
  onUserFrame: (frame: Record<string, unknown>) => void;
  /** Moves the network's XDCC queue on (#1085), on whichever connection is
   *  mapped for it now: a receive can outlive the connection that started it. */
  pumpXdcc: () => void;
  client: IrcClient;
  state: string;
  /** The current socket's membership only (#908): added by our own JOIN echo,
   *  never by a reply that names a channel. Mutate only through setChannel/
   *  deleteChannel/forgetJoinedChannels, which keep joinedFoldedCache in sync. */
  channels: Map<string, ChannelState>;
  /** Folded index over `channels`; null = rebuild on next probe. Also nulled
   *  by a CASEMAPPING change. */
  joinedFoldedCache: Set<string> | null;
  // Join keys awaiting their echo, by lowercased channel. The buffers row is
  // echo-written, so nothing is persisted on the request.
  private pendingJoinKeys = new Map<string, string>();
  // Channels whose JOIN is unanswered, folded. Emptied by the echo, a forward
  // (470), a rejection naming the channel, and the socket dying.
  private pendingJoins = new Set<string>();
  // Channels whose PART is unanswered, folded: a second PART draws a 442
  // (#967). Emptied by deleteChannel and by a JOIN for the same channel.
  private pendingParts = new Set<string>();
  // Channels closed while their JOIN was unanswered (#971), folded → the
  // close's part reason. A PART sent then would trail the JOIN's echo, which
  // reopens the buffer, so the echo sends the PART and opens nothing. A mark
  // counts only for the JOIN it was set against, and has no time limit: an
  // echo can be minutes late behind a bouncer.
  private cancelledJoins = new Map<string, string | undefined>();
  userModes: Set<string>;
  awayState: AwayState;
  // Caps this server has NAKed (#888). irc-framework records none, and the
  // post-restore REQ would ask again on every re-attach. Not cleared per
  // socket: a fresh dial negotiates from CAP LS and never reads it.
  private capsRefused: Set<string>;
  private readonly metadata = new MetadataController(IrcConnection.metadataHost(this));

  private readonly presence = new PresenceController(IrcConnection.presenceHost(this));

  // Accounts by lowercase nick, from a peer's account-tag or a WHOIS: the
  // sources for a DM peer we share no channel with (#646).
  private heardAccounts: Map<string, string>;
  private readonly dcc = new DccController(IrcConnection.dccHost(this));

  useMonitor: boolean;
  monitorLimit: number;
  // The last `mode-spec` frame sent, as JSON (#727).
  private publishedModeSpec: string | null = null;
  // The last `react-support` frame sent, as JSON; null = none yet.
  private publishedTagSupport: string | null = null;
  // The last userhostBytes sent as a `line-budget` frame (#1043).
  private publishedUserhostBytes: number | null = null;
  // By folded channel + letter.
  private readonly modeListFetches = new Map<string, Promise<ModeListResult>>();
  // Lurker's nicks plus those of the IRC clients attached through the bouncer.
  readonly monitor: MonitorList;
  // True once the MOTD (or ERR_NOMOTD) has ended the registration burst, so
  // every 005 has arrived. Reset with the socket.
  isupportComplete: boolean;
  // Our ident and host as the network relays them (our JOIN, a CHGHOST, a 396,
  // our own echo); null until one has, and on each new registration. A stale
  // host after a cloak change overflows the line budget (#1043).
  private selfUser: string | null = null;
  private selfHost: string | null = null;
  // The ident identd answers for this connection (ours, or the engine's when
  // it holds the socket), shown in place of `~username` (#643).
  private identdIdent: string | null = null;
  disposed: boolean;
  lagMs: number | null;
  lagPingTimer: ReturnType<typeof setInterval> | null;
  lagPendingToken: string | null;
  lagPendingSentAt: number;
  preRegistered: boolean;
  nickAttempt: number;
  // Our live nick. irc-framework sets c.user.nick in its own 'registered'
  // listener, which runs after our handler, so it is stale during the
  // 'connected' dispatch and its snapshot (#362).
  currentNick: string;
  regainNick: string | null;
  pendingRegainSetup: boolean;
  // This connection's entry in the identd map, so only it is unregistered:
  // another connection may share the local port.
  identdId: number | null;
  // Targets the server refused our messages to (#283), lowercase. Gates typing
  // TAGMSGs only, never messages. Cleared on RPL_LOGGEDIN, on registration,
  // and when the channel is joined again.
  unsendableTargets: Set<string>;
  // By target, folded.
  private typingOut = new Map<string, TypingOut>();
  // RPL_LOGGEDIN (900) seen on this connection. Decides only whether a join
  // rejection is durable (stopAutojoining).
  identifiedToServices: boolean;
  // joinsAwaitingLogin: autojoin channels refused before the network
  // considered us identified (#917), folded: a 477, or a 473/474 from a channel
  // that admits by account. Without SASL the autojoin and the IDENTIFY go out
  // in the same tick. Rejoined on login, each channel once per socket
  // (loginRejoined).
  // registeredByMode: we hold user mode +r, on a network that says
  // "registered" that way.
  private registeredByMode = false;
  private joinsAwaitingLogin = new Map<string, string>();
  private loginRejoined = new Set<string>();
  // A password the user gave NickServ by hand, and the buffer to answer in,
  // until a 900 says it worked (#1412). Then it is `loginOffer`, which `/save`
  // writes to the network. Both die with the socket.
  private loginAttempt: (ServicesLogin & { where: string; at: number }) | null = null;
  private loginOffer: { account: string; password: string } | null = null;
  // A 900 seen on this socket: a login by hand after one is a second
  // account's, not a saved password gone stale.
  private loggedInOnSocket = false;
  private onNetworkSaved: () => void;
  // Nicks the user asked for with a NICK and not yet answered, folded (#1418).
  // A granted one becomes the network's saved nick; a rename the network makes
  // on its own never matches.
  private nickAsked = new Set<string>();
  // The ident connect() registered with. Null on a socket this process did not
  // dial.
  private identSent: string | null = null;
  // Last user PRIVMSG/NOTICE/ACTION per target (lowercase → epoch ms): a
  // rejection numeric doesn't say which command it refused, so this tells a
  // failed message from a typing TAGMSG bounce (#283). A CTCP probe is not
  // `conversational`, and only a conversational send may open a DM buffer (#817).
  lastUserSendAt: Map<string, { at: number; conversational: boolean; shownIn?: string }>;
  // nick → the user's last raw() command naming them, for placing a 401 (#434).
  // A null channel is a direct command, or a channel command a later DM send
  // superseded. `seq` orders it against outstanding CTCP requests
  // (takeCtcpIssuer).
  lastNickIntent = new Map<string, { channel: string | null; at: number; seq: number }>();
  // The buffer each raw command was typed in, for an error that names no
  // channel or nick (#816).
  readonly commandIssuers = new CommandIssuers(SEND_REJECTION_ATTRIBUTION_MS);
  // Who asked for each reply: Lurker, the user, or a bouncer client. One query
  // of each kind is on the wire at a time.
  readonly replies: ReplyRouter;
  // Who the server line being handled is for (#931). Set in the raw listener
  // and cleared by the same microtask as lineArrivedAt; null outside a line's
  // handlers.
  replyOwner: ReplyOwner | null;
  // Who answers the CTCP request being handled, when it is of a type Lurker
  // can answer (#932); null for any other line. Set in the raw listener before any bouncer client's relay reads it;
  // cleared with replyOwner.
  ctcpAnswerer: CtcpAnswerer | null;
  // The line is a CTCP request from an ignored sender (#430) of a type Lurker
  // doesn't answer: the bouncer's relay keeps it from the attached clients,
  // which would answer it. Cleared with ctcpAnswerer.
  ctcpFromIgnored = false;
  // The command of the server line being handled; null outside a line's
  // handlers. A batch's lines run when the batch ends, so their handlers read
  // the closing BATCH line's.
  lineCommand: string | null;
  // The error numeric being handled, once the raw listener has put it in the
  // server buffer, with its text there. Cleared with replyOwner.
  lineServerError: { command: string; params: string[]; text: string } | null = null;
  // This line refused the profile's `WHOIS nick nick` and the plain form went
  // out in its place: the line is said nowhere. Cleared with replyOwner.
  lineWhoisFallback = false;
  private readonly ctcp = new CtcpController(IrcConnection.ctcpHost(this));

  // In-flight inbound `draft/multiline` batches by batch reference (#381):
  // the first fragment's event plus the text so far. Cleared on socket close.
  multilineBatches: Map<string, { event: Record<string, unknown>; text: string }>;
  // Tags from a `draft/multiline` BATCH start line, by batch reference. The
  // logical message's msgid and time ride that line, and irc-framework
  // discards its tags. Consumed by the first fragment; cleared on socket close.
  multilineBatchTags: Map<
    string,
    {
      time?: string;
      msgid?: string;
      reply?: string;
      context?: Record<string, string>;
      metadata?: Record<string, string>;
      relayBot?: string;
    }
  >;
  // Lines of a PROFILE_WHOIS reply that irc-framework has no field for, by
  // folded nick, until its 318: the whois_result's `other`.
  whoisOther = new Map<string, string[]>();
  // Every line of that reply, less its message tags, by folded nick until its
  // 318: the whois_result's `raw`.
  whoisRaw = new Map<string, string[]>();
  // Folded nicks whose `WHOIS nick nick` drew a 263 and was asked again plain.
  // The 318 after that 263 makes irc-framework report nobody there, which the
  // 'whois' handler drops.
  whoisFellBack = new Set<string>();
  // Nicks from each RPL_ACCEPTLIST (281), said once at RPL_ENDOFACCEPT (282)
  // (#206). Cleared on socket close.
  acceptListNicks: string[] = [];
  // Friends we have sent ACCEPT for on this socket (#1181), folded. The server
  // drops a nick from its accept list when they quit or change nick, so one
  // leaves when seen going offline; emptied on socket close, not on an engine
  // link drop. acceptJudged: every nick already weighed since last seen coming
  // online. acceptListFull: the server said there's no room.
  acceptedFriends = new Set<string>();
  acceptJudged = new Set<string>();
  acceptListFull = false;
  // Friends we've sent `ACCEPT -nick` for, until InspIRCd says it took.
  acceptRevoking = new Set<string>();
  // User-mode letters asked for and not yet confirmed (#1181).
  pendingUserModes = new Map<string, { sign: '+' | '-'; at: number }>();
  // When the server line being handled arrived: the time of an event without
  // server-time and of the bouncer's copy, so a MARKREAD from an attached
  // client finds the stored row (soju does the same, upstream.go:679). Null
  // outside a line's handlers.
  lineArrivedAt: Date | null;
  // The line being read is one the engine kept and delivered again; false
  // between lines.
  lineKept = false;
  // A PRIVMSG to our own nick arrives twice under echo-message with the same
  // msgid (ergo, solanum). The msgid index is non-unique, so the second is
  // dropped by comparing with this.
  lastAdoptedSelfMsgid: string | null;
  // Every outbound line, in order, paced by what the server charges (#1149).
  // `sendQueueWaiting` mirrors its depth for snapshots.
  private readonly sendPacer: SendPacer;
  private safeRateTokens = new Set<string>();
  // A 005 of this socket's reached us live, not in a replay.
  private safeRateHeardLive = false;
  private sendQueueWaiting = 0;
  // The user's messages the queue is holding (#1326), by id, oldest first.
  private readonly pendingSends = new Map<string, PendingSend>();
  // id → the line as sent, for a pending row that reads otherwise (#1174).
  private readonly pendingSentTo = new Map<string, { target: string; text: string }>();
  private pendingSendSeq = 0;
  // Sent messages waiting for their echo's row, oldest first.
  private readonly pendingEchoTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Rows of sent messages held back while a re-attach replays.
  private rowsToStore: Array<() => void> = [];
  // True while the queue is writing a line, so the write hook lets it through.
  private sendingNow = false;
  /** The lane for lines irc-framework itself writes: set around a
   *  client.join() or changeNick() that is Lurker's own doing. */
  private writePriority: SendPriority | undefined;
  // A 001 has been seen on this socket: set as our 'registered' handler
  // starts, ahead of the framework's own flag.
  private sawRegistered = false;
  // The next WAIT-delayed connect command, and a sequence that outdates a run
  // cut short.
  private connectCommandTimer: ReturnType<typeof setTimeout> | null = null;
  private connectCommandSeq = 0;
  // Orders CTCP requests and raw commands on a nick for takeCtcpIssuer. A
  // sequence, not the clock: two moves can share a millisecond and a clock can
  // step backwards.
  moveSeq = 0;
  // The raw 001–005 burst, reset on each 001. The bouncer replays it to IRC
  // clients that attach mid-session, so they get the real ISUPPORT tokens.
  registrationLines: string[];
  // Reconnect policy is ours; irc-framework's auto_reconnect is off.
  // reconnectTimer: cleared on connect, dispose and an intentional stop, so a
  //   socket the caller tore down is never reopened.
  // reconnectAttempt: backoff counter, reset on 'registered'.
  // intentionalDisconnect: the user or system asked, so 'close' must not
  //   reconnect.
  // terminalDisconnect: non-null = stop retrying until a manual reconnect; the
  //   string is the cause shown to the user.
  // pendingSaslFailure (#617), pendingServerBan (#651): seen but not yet
  //   proven fatal.
  // reconnectGate: the manager's policy check before each retry (#616);
  //   absent = no gate.
  private reconnectTimer: ReturnType<typeof setTimeout> | null;
  private reconnectAttempt: number;
  private intentionalDisconnect: boolean;
  private terminalDisconnect: string | null;
  private pendingSaslFailure: string | null;
  private pendingServerBan: string | null;
  // Consecutive SASL rejections. Not reset by connect(), or the retry ladder
  // could never run out; only 'registered' clears it.
  private saslFailureStreak: number;
  private readonly reconnectGate: ReconnectGate | undefined;
  // Engine mode: a newer process took this connection over. The manager drops
  // it from its map so a later /connect builds a fresh IrcConnection.
  private readonly onTakenOver: (() => void) | undefined;
  // A dial was refused for a reason only a config change can fix
  // (clientCertBlockedReason).
  private readonly onNeedsRebuild: (() => void) | undefined;
  // Engine mode: the IRC socket lives in the engine process.
  // restoring: a re-attach is replaying the recorded session. publish() drops
  //   anything that would persist, and 'registered' skips its side effects.
  // engineSocketAlive: what closed was the link (or a takeover), not the IRC
  //   socket, so 'close' re-attaches.
  restoring: boolean;
  // True from the engine's `attached` until its `live`. Hand-over is
  // at-least-once, so a msgid already stored is skipped.
  catchingUp: boolean;
  // A disconnect the user asked for has written its own lines (#1510). Until
  // the next connect, the network's echo of that QUIT and its closing ERROR
  // are dropped.
  ownQuitAnnounced = false;
  // The newest message id when this catch-up began: a re-delivered line's
  // original is at or below it. Null outside a catch-up.
  private catchUpMaxId: number | null = null;
  // This catch-up's line for stdout, written at `live`. Null outside a
  // catch-up.
  private reattachLog: Reattach | null = null;
  // A hole in the backlog the engine handed over: when the last line went, the
  // newest row stored before this attach, and the time of the first row the
  // kept backlog stored. At `live`, every joined channel is asked for the gap.
  // Null when the backlog was whole.
  private backlogGap: { at: number; maxId: number; firstKeptAt: string | null } | null = null;
  // The newest message id when this socket registered: an unasked replay
  // (ZNC's playback at attach) repeats lines at or below it. Null until then.
  private replayMaxId: number | null = null;
  // The engine socket and seq a row was last stored under: a second row under
  // the same seq (the rest of a batch) is this process's own. Null until the
  // first row.
  private storedUnderSeq: { socket: string; seq: number } | null = null;
  private chathistory!: ChathistoryBackfill;
  // Channels our own JOIN just put us in, folded, with the JOIN's time and the
  // buffer's newest line at that moment. Each is asked for its gap once its
  // NAMES is in.
  private pendingBackfill = new Map<string, { at: number; anchor: string | null }>();
  // REDACTs inside a batch, by its reference: the line one deletes reaches
  // its handler only when the batch ends.
  private batchedRedacts = new Map<string, Parameters<IrcConnection['onRedactLine']>[0][]>();
  // The history replay batches being delivered, by reference: a TOPIC or
  // INVITE payload names only the tag.
  private replayBatches = new Set<string>();
  // The engine finished registering this socket with no app attached, so the
  // restore runs the post-registration steps.
  restoreUnattended: boolean;
  private restoredCallbacks: Array<() => void>;
  private restoreQueue: string[];
  private restoreTimer: ReturnType<typeof setTimeout> | null;
  // The restore step in flight: the folded channel and the replies still
  // owed. Null between steps and outside a restore.
  private restoreStep: { key: string; owed: Set<RestoreReply> } | null;
  // The step's turn at the process-wide cap (restoreGate). Null whenever
  // restoreStep is.
  private restoreSlot: RestoreSlot | null;
  private engineTransport: EngineTransport | null;
  private engineSocketAlive: boolean;
  // folded channel → replies still owed to the restore's own requests (MODE →
  // 324/329, TOPIC → 331/332/333; '*' → our umode 221), kept out of the server
  // buffer until they arrive or the deadline passes.
  private restoreQuiet: Map<string, { until: number; mode: boolean; topic: boolean }>;
  // Folded channels whose NAMES has been heard since the last connect or
  // attach.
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
    this.pumpXdcc = pumpXdcc ?? (() => this.dcc.pumpXdccQueue());
    this.reconnectGate = reconnectGate;
    this.onTakenOver = onTakenOver;
    this.onNeedsRebuild = onNeedsRebuild;
    // CTCP is answered by the 'ctcp request' handler. irc-framework's VERSION
    // auto-reply is disabled in the connect() dict, not here: connect()
    // overwrites client.options.
    this.client = new IRC.Client();
    // The ping timeout PINGs and waits for an answer before it QUITs, so an
    // event-loop stall can't close a healthy connection (#1074). Console only:
    // a stall trips it on every network at once.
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
    // handlers and writeLine all end in connection.write. A write with a
    // callback is the QUIT, which skips the pacer.
    const connection = this.client.connection;
    const write = connection.write.bind(connection);
    this.sendPacer = new SendPacer({
      // Refused once a disconnect is under way (#1259): the framework drops
      // lines in silence after its QUIT, and the pacer would report them sent.
      // `intentionalDisconnect` is set before quit(), ahead of the framework's flag.
      // Not gated on `connected`: the wiring tests read client.raw with no socket.
      send: (line) => {
        if (connection.requested_disconnect || this.intentionalDisconnect) return false;
        this.sendingNow = true;
        try {
          this.client.raw(line);
        } finally {
          this.sendingNow = false;
        }
        // Every line passes here, so an error is matched against what went last (#816).
        this.commandIssuers.sent(line);
        return true;
      },
      // The 'registered' handler runs before the framework sets its flag, and
      // what it writes (connect commands, autojoin, MODE, AWAY) must queue.
      ready: () => this.wireReady(),
      // During an engine restore the transport swallows registration commands,
      // so a held NICK waits for the 'restored' phase. Other lines go.
      holding: (line) => this.restoring && line !== undefined && swallowedWhileRestoring(line),
      onDepth: (waiting) => this.publishSendQueue(waiting),
      // Read per line, so turning flood protection off (#1193) applies to what waits.
      // SAFERATE (#1320): the server delays a flooding client instead of dropping
      // it, so only `low` lines stay paced, to let typed lines overtake them.
      paced: (priority) =>
        this.network.flood_protection !== 0 && !(this.safeRate && priority !== 'low'),
    });
    connection.write = (data: string, callback?: () => void) => {
      // A QUIT closes the socket from its write callback, which never comes on
      // a dead route with a full send buffer. The idle timeout is off once
      // connected, so it is set again for the QUIT (#1074).
      if (callback) netSocketOf(this.client)?.setTimeout(QUIT_GRACE_MS);
      return callback || this.sendingNow
        ? write(data, callback)
        : this.sendPacer.write(data, { priority: this.writePriority });
    };
    // Held lines resume here, not in the 'registered' handler: that one runs on
    // 'all', before the framework's named listener marks the connection registered.
    // Not during an engine restore, where a held NICK would be swallowed.
    const registered = connection.registeredSuccessfully.bind(connection);
    connection.registeredSuccessfully = () => {
      registered();
      if (!this.restoring) this.sendPacer.resume();
    };
    this.client.requestCap('message-tags');
    // extended-monitor (IRCv3, #310): away-notify for MONITORed nicks that share
    // no channel. The draft name too, which is all soju offers.
    this.client.requestCap('extended-monitor');
    this.client.requestCap('draft/extended-monitor');
    // draft/multiline (IRCv3, #381) rides message-tags and batch.
    this.client.requestCap('batch');
    this.client.requestCap('draft/multiline');
    // draft/metadata-2 (IRCv3, #607): display names and avatars.
    this.client.requestCap(METADATA_CAP);
    this.client.requestCap(REDACTION_CAP);
    // draft/chathistory (IRCv3, #1283). Requesting it also turns off the replay
    // at JOIN on ergo and soju.
    this.client.requestCap('draft/chathistory');
    // draft/event-playback (IRCv3, #1283): without it ergo renders a history
    // page's events (joins, parts, quits, nick changes, kicks, topics, modes)
    // and reactions as PRIVMSGs from HistServ, which would be stored as chat.
    this.client.requestCap('draft/event-playback');
    // draft/relaymsg (IRCv3, #1700): read only, RELAYMSG is never sent. A
    // network may keep the relay tag for clients that asked.
    this.client.requestCap('draft/relaymsg');
    // draft/channel-rename (#858) is not requested here: it depends on the
    // engine, which has not said hello yet (wantChannelRenameCap).
    this.metadata.loadMetadataCache();
    this.state = 'disconnected';
    this.channels = new Map();
    this.joinedFoldedCache = null;
    this.userModes = new Set();
    this.awayState = { active: false, message: null, since: null, autoSet: false, backAt: null };
    this.capsRefused = new Set();
    this.heardAccounts = new Map();
    // Presence is MONITOR (IRCv3) only: no WHOIS fallback on networks without it.
    this.useMonitor = false;
    this.monitorLimit = 0;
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
    // Counts ERR_NICKNAMEINUSE during registration only: after 'registered' a
    // nick in use is the user's own /nick.
    this.preRegistered = true;
    this.nickAttempt = 0;
    this.currentNick = network.nick;
    // Set while on a fallback nick with a MONITOR watch on the configured one.
    // `pendingRegainSetup` defers the MONITOR + until ISUPPORT (005 follows 001).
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
      // Unpaced: one request in flight at a time, so the server's replies pace
      // it. Still queued behind the lanes, charged and capped.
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
    this.multilineBatches = new Map();
    this.multilineBatchTags = new Map();
    this.lineArrivedAt = null;
    this.lastAdoptedSelfMsgid = null;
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
    // Both timestamps ship after the return too: the client anchors its away
    // and back dividers on `since` and `backAt`.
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

  // Servers relay one channel under differing case (DALnet echoes an own JOIN
  // as sent and relays everyone else's lines under the registered name).
  // Targets take the known case so a channel stays one buffer (#268).
  normalizeChannelTarget(event: IrcEvent): IrcEvent {
    const target = canonicalChannelTarget(event.target, this.channels);
    if (target === event.target) return event;
    return { ...event, target };
  }

  private publishMemberUpdate(target: string, member: ChannelMember): void {
    this.publish({ type: 'member-update', target, member: memberSnapshot(member) });
  }

  // Typed `| void`, not `| undefined`, so `() => void` test spies stay assignable.
  publish(event: IrcEvent): EnrichedEvent | void {
    if (this.disposed) return;
    event = this.statusTargeted(event);
    // Once this row is out, whatever becomes of it below.
    if (event.self && this.pendingEchoTimers.size) {
      queueMicrotask(() => this.settlePendingEcho(event));
    }
    // A replayed session is not new history; its control events (state,
    // channel-joined, own-nick) still go out.
    if (this.restoring && this.shouldPersist(event)) return;
    event = this.normalizeChannelTarget(event);
    const time = normalizeEventTime(event.time ?? this.lineArrivedAt?.getTime());
    if (this.shouldPersist(event) && this.alreadyPersisted(event, time)) return;
    // Read only by the dedupe.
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
    // Internal to this connection; `replay` itself rides the frame (CLIENT_PROTOCOL.md).
    delete enriched.replayAsked;
    // The materialization signal names its buffer by id (CLIENT_PROTOCOL §5.2):
    // a client keys per-buffer state by it from the first frame.
    if (event.type === 'channel-joined') {
      enriched.bufferId = resolveBufferIdByNetwork(this.network.id, event.target as string);
    }

    if (this.shouldPersist(event)) {
      // IRCv3 reply (#993): a reply to an own line is a highlight, so the
      // parent is resolved first. No buffer yet means nothing to answer.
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
        // The top of the reply chain: retention keeps a reply with what it answers.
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
      // Row and catch-up mark are written together (#1068, db/engineMarks.ts)
      // when the line came numbered from an engine that names its socket.
      // Null: a predecessor already stored this seq, so nothing is written or sent.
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
      // The wire's stable identity for the buffer (schema 17).
      enriched.bufferId = bufferId;
      enriched.matched = matchedRuleId != null || replyToSelf;
      enriched.matchedRuleId = matchedRuleId;
      // The wire carries the resolved context, never the bare tag value.
      delete enriched.replyMsgid;
      if (replyTo) enriched.replyTo = replyTo;
      if (replyToSelf) enriched.replyToSelf = true;
      enriched.fromIgnored = fromIgnored;
    }

    this.onEvent(enriched);
    return enriched;
  }

  // A STATUSMSG target (`@#chan`, #1408) as its channel and rank prefix. Null
  // for any other target, or without STATUSMSG. `+room` stays the `+room` channel.
  statusTarget(target: string): { channel: string; prefix: string } | null {
    const parsed = this.client.network?.extractTargetGroup?.(target);
    if (!parsed || !isChannelTarget(parsed.target)) return null;
    return { channel: parsed.target, prefix: parsed.target_group };
  }

  // An own line to `@#chan` is stored in the channel, marked with the rank.
  // Relayed lines arrive with the prefix already off (irc-framework's `group`).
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

  // `opts.log`: false skips the system-buffer line; a string replaces its text.
  // `extra.error`: why a connection attempt failed; ircManager keeps the last
  // one for BOUNCER NETWORK's `error` attribute.
  setState(
    state: string,
    extra: Record<string, unknown> = {},
    opts: { log?: boolean | string } = {},
  ): void {
    const changed = this.state !== state;
    this.state = state;
    this.publish({ type: 'state', state, ...extra });
    // A bot forgets an XDCC request when the client leaves (#1085). Requeued on a
    // fresh registration too: the engine can re-dial without passing 'disconnected'.
    // Not on a re-attach or a lost engine link: the IRC socket, and the bot's slot, live on.
    if (changed && state === 'connected') {
      if (!this.restoring) this.dcc.requeueXdccOnDisconnect();
      // Before the pump's tick: on a re-attach the bot's answers arrive right
      // behind the registration and must find their request.
      this.dcc.armXdccTimers();
      setImmediate(() => this.dcc.pumpXdccQueue());
    }
    if (changed && state === 'disconnected' && !this.engineSocketAlive) {
      this.dcc.requeueXdccOnDisconnect();
    }
    if (opts.log === false) return;
    if (typeof opts.log === 'string') {
      if (changed) this.logNet(opts.log, 'info');
      return;
    }
    // 'socket close' and 'close' both set 'disconnected'; only a real
    // transition is logged (#355). The state publish stays unconditional, which
    // keeps a late-attaching client in sync.
    if (changed) this.logState(state, extra);
  }

  logScope(): string {
    return `net:${this.network.name}`;
  }

  // `fields.networkId` lets the client resolve the current name: the scope
  // string goes stale after a rename (#355). Silent once disposed: close
  // handlers still run, and after a deletion the insert fails its foreign key (#936).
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
    // Handlers are skipped once disposed (#936): a late line would write against rows
    // a deletion already removed, and a throw from a socket event exits the process.
    // 'socket close' and 'close' are exempt: they release the identd entry and restore slot.
    // Not a raw middleware: irc-framework's would catch every handler's exception.
    // Every transport hands its lines to this one method, and irc-framework
    // handles a line synchronously inside it: timed here, a stall line counts
    // the parsing no listener sees (a NAMES burst is cached member by member
    // and emitted once, at its end).
    const connection = (c as unknown as { connection: { addReadBuffer(line: string): void } })
      .connection;
    const readLine = connection.addReadBuffer.bind(connection);
    connection.addReadBuffer = (line: string) =>
      timeIrcLine(this.network.user_id, () => readLine(line));
    const on = (event: string, listener: (payload: never) => void): void => {
      c.on(event, (payload: unknown) => {
        if (this.disposed) return;
        // Timed so a flood that holds the loop is named on the stall line.
        timeIrcEvent(event, this.network.user_id, () => listener(payload as never));
      });
    };

    on('raw', (event) => this.onRaw(event));
    on('unknown command', (cmd) => this.onUnknownCommand(cmd));
    on('nick invalid', (event) => this.onNickInvalid(event));
    on('wallops', (event) => this.onWallops(event));
    on('loggedin', (event) => this.onLoggedin(event));
    on('cap nak', (event) => this.onCapNak(event));
    on('cap ack', (event) => this.onCapAck(event));
    on('cap del', () => this.publishReactSupportIfChanged());
    on('sasl failed', (event) => this.onSaslFailed(event));
    on('registered', (event) => this.onRegistered(event));
    c.on('close', () => timeIrcEvent('close', this.network.user_id, () => this.onClose()));
    on('nick in use', (event) => this.onNickInUse(event));
    on('server options', () => this.onServerOptions());
    on('users online', (event) => this.onUsersOnline(event));
    on('users offline', (event) => this.onUsersOffline(event));
    on('pong', (event) => this.onPong(event));
    c.on('socket close', (err: Record<string, unknown>) =>
      timeIrcEvent('socket close', this.network.user_id, () => this.onSocketClose(err)),
    );
    on('connecting', () => this.onConnecting());
    on('ping timeout', () => this.onPingTimeout());
    on('socket connected', () => this.onSocketConnected());
    on('raw socket connected', (socket) => this.onRawSocketConnected(socket));
    on('user info', (event) => this.onUserInfo(event));
    on('displayed host', (event) => this.onDisplayedHost(event));
    on('user updated', (event) => this.onUserUpdated(event));
    on('account', (event) => this.onAccount(event));
    on('motd', (event) => this.onMotd(event));
    on('message', (event) => this.onMessage(event));
    on('batch start', (info) => this.onBatchStart(info));
    on('batch end', (info) => this.onBatchEnd(info));
    on('batch end draft/multiline', (info) => this.onBatchEndDraftMultiline(info));
    on('ctcp response', (event) => this.ctcp.onCtcpResponse(event));
    on('ctcp request', (event) => this.ctcp.onCtcpRequest(event));
    on('join', (event) => this.onJoin(event));
    on('channel_redirect', (event) => this.onChannelRedirect(event));
    on('part', (event) => this.onPart(event));
    on('kick', (event) => this.onKick(event));
    on('invite', (event) => this.onInvite(event));
    on('invited', (event) => this.onInvited(event));
    on('quit', (event) => this.onQuit(event));
    on('nick', (event) => this.onNick(event));
    on('topic', (event) => this.onTopic(event));
    on('topicsetby', (event) => this.onTopicsetby(event));
    on('mode', (event) => this.onMode(event));
    on('channel info', (event) => this.onChannelInfo(event));
    on('userlist', (event) => this.onUserlist(event));
    on('wholist', (event) => this.onWholist(event));
    on('away', (event) => this.onAway(event));
    on('back', (event) => this.onBack(event));
    on('whois', (event) => this.onWhois(event));
    on('channel list start', () => this.onChannelListStart());
    on('channel list', (channels) => this.onChannelList(channels));
    on('channel list end', () => this.onChannelListEnd());
    on('irc error', (event) => this.onIrcError(event));
    on('tagmsg', (event) => this.onTagmsg(event));
  }

  // A numeric goes to the server buffer unless denied (isServerBufferDeniedNumeric)
  // or withheld below by who asked for it. 'raw' fires for each wire line whether
  // or not irc-framework models it (#342).
  private onRaw(event: { from_server: boolean; line: string }): void {
    if (!event?.from_server || typeof event.line !== 'string') return;
    // Registered before any bouncer client's listener, and irc-framework runs the
    // line's handlers synchronously after raw, so all read this before the microtask clears it.
    this.lineArrivedAt = new Date();
    // A line the engine kept for an open batch and is delivering again (#1286).
    this.lineKept = this.engineTransport?.deliveringKept === true;
    queueMicrotask(() => {
      this.lineArrivedAt = null;
      this.lineKept = false;
      this.replyOwner = null;
      this.ctcpAnswerer = null;
      this.ctcpFromIgnored = false;
      this.lineCommand = null;
      this.lineServerError = null;
      this.lineWhoisFallback = false;
    });
    // A ban-classified ERROR counts only as the link's last line (#651). Raw fires
    // before 'irc error' sets the flag, so a flag seen here means a later line arrived.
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
    this.lineWhoisFallback = false;
    this.replyOwner = this.replies.noteServerLine(
      event.line.replace(/[\r\n]+$/, ''),
      rawCommand,
      msg?.params ?? [],
      msg?.prefix?.split('!')[0],
    );
    // Decided before any bouncer client's relay passes the CTCP request on.
    this.ctcpAnswerer = rawCommand === 'PRIVMSG' && msg ? this.ctcp.ctcpAnswererForLine(msg) : null;
    this.ctcpFromIgnored = rawCommand === 'PRIVMSG' && !!msg && this.ctcp.ctcpLineFromIgnored(msg);
    // A batch's lines reach their handlers only when it ends, after the microtask.
    const batchRef = (msg?.tags as Record<string, string> | undefined)?.batch;
    if (this.ctcpAnswerer && batchRef) this.ctcp.queueBatchedAnswerer(batchRef, this.ctcpAnswerer);
    // ERR_MONLISTFULL: irc-framework's 'irc error' does not name the refused nicks.
    // Kept out of the server buffer: it can name a bouncer client's nick.
    if (rawCommand === '734') {
      const refused = String(msg?.params?.[2] ?? '')
        .split(',')
        .filter(Boolean);
      this.monitor.noteRefused(refused);
      const listLimit = msg?.params?.[1] ?? '?';
      const own = refused.filter((n) => this.presence.isOwnMonitorNick(n));
      if (own.length > 0) {
        this.publish({
          type: 'notice',
          target: this.serverTarget(),
          nick: 'lurker',
          notable: false, // not counted as unread (#470)
          text: `MONITOR limit (${listLimit}) reached; live presence skipped for ${own.join(', ')}.`,
        });
      }
      // A raw MONITOR + (connect command, /quote) for these fails too.
      this.presence.dropRefusedRawMonitors(refused, listLimit);
    }
    // A draft/multiline message's msgid and @time ride the BATCH line, and irc-framework drops
    // them. Capped so a server opening batches it never fills cannot grow the map.
    if (rawCommand === 'BATCH' && msg?.params?.[0]?.startsWith('+')) {
      if (msg.params[1] === 'draft/multiline') {
        const tags = (msg.tags ?? {}) as Record<string, string>;
        const time = tags.time || undefined;
        const msgid = tags.msgid || tags['draft/msgid'] || undefined;
        // A multiline reply's +reply rides the BATCH line too.
        const reply = replyMsgidFromTags(tags);
        // As does the channel context (#1614). Both tag names are kept: which one
        // names a joined channel is resolved when the message is whole.
        const context = channelContextTag(tags)
          ? Object.fromEntries(
              CHANNEL_CONTEXT_TAGS.filter((name) => tags[name]).map((name) => [name, tags[name]]),
            )
          : undefined;
        const metadata = this.keptTags(tags);
        // A multiline RELAYMSG (#1700) names its bot here, read whatever
        // chat.message_tags keeps.
        const relayBot = tags['draft/relaymsg'] || tags.relaymsg || undefined;
        if (time || msgid || reply || context || metadata || relayBot) {
          if (this.multilineBatchTags.size >= 100) this.multilineBatchTags.clear();
          this.multilineBatchTags.set(msg.params[0].slice(1), {
            time,
            msgid,
            reply,
            context,
            metadata,
            relayBot,
          });
        }
      }
    }
    // IRCv3 metadata (#607). Read raw: a batched line reaches its handler after the
    // microtask has cleared replyOwner. Only the echo reads replyOwner.
    if (rawCommand === 'METADATA' || METADATA_NUMERICS.has(rawCommand)) {
      const batched = !!(msg?.tags as Record<string, string> | undefined)?.batch;
      // Not a kept line: its value would replace one a later line has set.
      if (!this.lineKept) this.metadata.onMetadataLine(rawCommand, msg?.params ?? [], batched);
    } else if (rawCommand === 'FAIL' && (msg?.params?.[0] ?? '').toUpperCase() === 'METADATA') {
      this.metadata.onMetadataFail(msg?.params ?? []);
    } else if (rawCommand === 'REDACT') {
      // Message redaction (#1013); irc-framework does not model REDACT. In a batch
      // (#1283) the target may be stored only when the batch ends, so the deletion waits.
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
      // draft/channel-rename (#858). The bouncer's raw listener runs after this one
      // and needs the new name. Not a kept line (#1286), nor one in a batch: a
      // replayed old rename would move whatever holds that name today.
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
      // History gap-fill (#1283). Only Lurker's own: the batch answering a user's
      // CHATHISTORY is not the walk's.
      this.onChathistoryLine(
        rawCommand,
        msg?.params ?? [],
        (msg?.tags as Record<string, string> | undefined) ?? {},
      );
    }
    {
      // Counts lines toward the backfill's page. A nested batch (a multiline message)
      // counts once, at its start; its end line carries the outer tag too and is skipped.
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
    // CASEMAPPING (#707) is read from the raw 005 tokens: irc-framework pre-seeds
    // options.CASEMAPPING to 'rfc1459', so the options bag cannot tell a declared
    // value from none.
    if (rawCommand === '005') {
      for (const param of msg?.params ?? []) {
        if (typeof param === 'string' && param.startsWith('CASEMAPPING=')) {
          this.adoptDeclaredCasemapping(param.slice('CASEMAPPING='.length));
        }
      }
      // Raw tokens here too (#1320): the options bag is never emptied between
      // sockets, so its SAFERATE may be the last server's.
      this.noteSafeRate(msg?.params ?? []);
    }
    const burstLine = event.line.replace(/[\r\n]+$/, '');
    if (rawCommand === '001') {
      this.registrationLines = [burstLine];
    } else if (
      this.registrationLines.length > 0 &&
      (rawCommand === '002' || rawCommand === '003' || rawCommand === '004' || rawCommand === '005')
    ) {
      // Servers repeat these (solanum resends ISUPPORT after every VERSION). A
      // repeat moves to the end so the newest copy lands last on replay: a token
      // that went A → B → A ends at A.
      const payload = burstPayload(burstLine);
      const at = this.registrationLines.findIndex((l) => burstPayload(l) === payload);
      if (at !== -1) this.registrationLines.splice(at, 1);
      this.registrationLines.push(burstLine);
    }
    // Command-result errors also show in the channel they name (#434). Read from the
    // raw params: the parsed 'irc error' mis-maps some (see COMMAND_RESULT_ERRORS).
    // channelState folds through the server's CASEMAPPING for both membership and
    // name; publish() canonicalizes with toLowerCase, which differs on rfc1459.
    // Not for a reply to a bouncer client's query.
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
    // The topic the user asked for (/topic), for a joined channel, is said there as
    // a status line, not history (#1270). The 332/333 a JOIN volunteers is `unasked`.
    if (this.replyOwner === 'user') {
      const topicReply = topicReplyLine(rawCommand, msg?.params ?? [], (at) =>
        wallClockStamp(at, effectiveSetting(this.network.user_id, 'system.timezone')),
      );
      const topicChannel = topicReply ? this.channelState(topicReply.channel) : undefined;
      if (topicReply && topicChannel) {
        this.publishEphemeral({ type: 'motd', target: topicChannel.name, text: topicReply.text });
      }
    }
    // Likewise a ban, exception, invite-exception or quiet list the user asked
    // for (#315). The end line is said only for an empty list, not after a refusal
    // (a non-op's 482, then the 349 some servers still send).
    if (this.replyOwner === 'user') {
      const listReply = modeListReplyLine(rawCommand, msg?.params ?? [], (at) =>
        wallClockStamp(at, cachedSetting(this.network.user_id, 'system.timezone')),
      );
      const listChannel = listReply ? this.channelState(listReply.channel) : undefined;
      if (listReply && listChannel && (!listReply.end || this.replies.endedEmpty)) {
        this.publishEphemeral({ type: 'motd', target: listChannel.name, text: listReply.text });
      }
    }
    // A reply to the restore step in flight releases the next channel's requests.
    // Before the denylist, which drops 366. Only the restore's own: a bouncer
    // client's NAMES must not advance the step.
    if (this.replyOwner === 'lurker') this.noteRestoreReply(rawCommand, msg?.params?.[1]);
    // A reply to Lurker's own query or a bouncer client's stays out of the server
    // buffer (#931).
    if (!this.replyForUser()) {
      // The restore's own replies still retire their channel's quiet mark, so
      // the user's /topic or /mode a moment later renders.
      if (this.replyOwner === 'lurker' && RESTORE_QUIET_NUMERICS.has(rawCommand)) {
        this.isRestoreQuiet(rawCommand, rawCommand === '221' ? '*' : msg?.params?.[1]);
      }
      return;
    }
    // RPL_AWAY for a message to an away peer: the DM already shows it. Only for a
    // peer whose presence is kept; any other 301 has nowhere else to be read.
    if (
      rawCommand === '301' &&
      this.replyOwner !== 'user' &&
      this.presence.eligiblePeer(msg?.params?.[1])
    ) {
      return;
    }
    // The 402 or 263 that refused `WHOIS nick nick`: the plain form retried in
    // its place answers (see raw()).
    if (this.lineWhoisFallback) return;
    // A WHOIS the profile asked for goes to whois_result, not the server buffer;
    // lines irc-framework has no field for ride it as `other`, unless the server
    // buffer denies them. Errors still print.
    if (
      this.replyOwner === 'user' &&
      isProfileWhoisTag(this.replies.lineTag) &&
      (!isErrorNumeric(rawCommand) || WHOIS_MODELLED_NUMERICS.has(rawCommand))
    ) {
      if (
        !whoisLineModelled(rawCommand, msg?.params ?? []) &&
        !isServerBufferDeniedNumeric(rawCommand)
      ) {
        this.noteWhoisOther(msg?.params ?? []);
      }
      this.noteWhoisRaw(msg?.params?.[1], event.line);
      return;
    }
    // NAMES replies are denied because the nicklist shows them. A channel not
    // joined has no nicklist, so its NAMES prints.
    const namesChannel =
      rawCommand === '353' ? msg?.params?.[2] : rawCommand === '366' ? msg?.params?.[1] : null;
    const namesElsewhere = typeof namesChannel === 'string' && !this.isChannelJoined(namesChannel);
    // The accept list (#206) as one line: solanum packs every nick into one 281,
    // InspIRCd sends one per nick. Only with CALLERID: ircu's 281 and 282 are
    // G-line and jupe replies.
    const callerId = !!this.client.network?.supports('CALLERID');
    if (rawCommand === '281' && callerId) {
      for (const param of (msg?.params ?? []).slice(1)) {
        this.acceptListNicks.push(...String(param).split(' ').filter(Boolean));
      }
      return;
    }
    // A friend already on the accept list (a re-attached socket keeps its list).
    // Not added by Lurker, so removing the friend must not remove the entry.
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
        notable: false, // not counted as unread (#470)
        text: nicks.length ? `Accept list: ${nicks.join(', ')}` : 'Your accept list is empty.',
      });
      return;
    }
    // A /nick refused after registration is also said where it was typed (#816).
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
    // The topic a JOIN volunteers for a joined channel shows in the topic bar; one
    // the user asked for keeps its line.
    if (
      (rawCommand === '332' || rawCommand === '333') &&
      this.replyOwner === 'unasked' &&
      this.isChannelJoined(String(msg?.params?.[1] ?? ''))
    ) {
      return;
    }
    // formatUnknownNumeric renders only 3-digit numerics.
    const text = formatUnknownNumeric(msg);
    if (!text) return;
    this.publish({ type: 'motd', target: this.serverTarget(), text });
    // The server buffer has this error's only copy so far: later handlers place
    // it or leave it for sayWhereAsked.
    if (isErrorNumeric(rawCommand) && !(cmdError && cmdErrorChannel)) {
      this.lineServerError = { command: rawCommand, params: msg?.params ?? [], text };
    }
  }

  // Routes numerics that belong on a channel or DM surface instead of, or as
  // well as, the server buffer.
  private onUnknownCommand(cmd: { command?: string; params?: string[] }): void {
    const command = (cmd?.command || '').toString();
    const params = Array.isArray(cmd?.params) ? (cmd.params as string[]) : [];
    // Handled on the raw line (onRedactLine).
    if (command === 'REDACT') return;
    // Read raw too (onChathistoryLine).
    if (command === 'CHATHISTORY') return;
    if (command === 'FAIL' && (params[0] ?? '').toUpperCase() === 'CHATHISTORY') return;
    // Params are [nick, target, reason]; the target is usually a channel.
    const channel = typeof params[1] === 'string' ? params[1] : '';
    const reason = params[params.length - 1] || null;
    // Join rejections irc-framework does not model (476, 477, 403) arrive here,
    // not on 'irc error'. A rejection ends the JOIN, so its pending mark goes.
    if (
      channel &&
      isChannelTarget(channel) &&
      (joinRejectionMessage(command) || command === '403')
    ) {
      this.pendingJoins.delete(foldTargetFor(this.network.id, channel));
    }
    // Caller ID (#206): a DM refused by the recipient's +g/+G (716), +R (486), or
    // our own +g with a full accept list (494). The ircd discards it without an echo.
    // Three params required: a 486 that names nobody would have its sentence
    // taken for a nick.
    if (channel && !isChannelTarget(channel) && params.length >= 3) {
      const refusal = dmRefusalReason(command, channel, reason);
      if (refusal !== undefined) {
        this.handleSendRejection(channel, refusal, { command, params });
        return;
      }
      // RPL_TARGNOTIFY follows a 716 when the recipient was told. Only after a
      // message the user sent: a typing TAGMSG or a /ctcp draws it too.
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
    // RPL_UMODEGMSG: our +g discarded someone's message. The ircd sends at most
    // one a minute.
    if (command === '718') {
      const caller = parseCallerIdNotice(params);
      if (caller) this.surfaceBlockedCaller(caller.nick, caller.userhost);
      return;
    }
    // ERR_NEEDREGGEDNICK (477) for a channel already joined is a speak rejection,
    // not a join failure (#283).
    if (channel && isOverloadedSpeakRejection(command, this.isChannelJoined(channel))) {
      this.handleSendRejection(channel, reason, { command, params });
      return;
    }
    // 477 also answers a DM to a +R recipient, naming the nick (ergo 2.18, #821):
    // a send rejection, not a join failure.
    if (channel && !isChannelTarget(channel) && joinRejectionMessage(command)) {
      this.handleSendRejection(channel, reason, { command, params });
      return;
    }
    // Join rejections toast in the channel (#260): the client opens no buffer
    // until channel-joined. The raw line is already in the server buffer.
    const joinMsg = joinRejectionMessage(command);
    if (joinMsg && channel && isChannelTarget(channel)) {
      // Perhaps refused before NickServ answered IDENTIFY: retried once logged in (#917).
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
  }

  // ERR_ERRONEUSNICKNAME (432) for a /nick after registration (#816).
  private onNickInvalid(event: Record<string, unknown>): void {
    if (this.preRegistered) return;
    this.publish({
      type: 'notice',
      target: this.serverTarget(),
      nick: 'lurker',
      notable: false, // status line, not counted as unread (#470)
      text: nickRefusalText('432', String(event?.nick ?? ''), String(event?.reason ?? '')),
    });
    this.sayWhereAsked();
  }

  // WALLOPS (#1437) has no target, so it goes to the server buffer, as a
  // notice so search finds it. An ignored sender's is dropped.
  private onWallops(event: Record<string, unknown>): void {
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
      // The server relays our own back.
      ...(this.isSelfNick(from) ? { notable: false } : {}),
      userhost: buildUserhost(event),
      time: tags?.time || undefined,
    });
  }

  // RPL_LOGGEDIN (900): identified to services mid-session, which +R/+M
  // channels were waiting on (#283).
  private onLoggedin(event: Record<string, unknown>): void {
    this.loginConfirmed(typeof event?.account === 'string' ? event.account : '');
  }

  private onCapNak(event: Record<string, unknown>): void {
    const caps = (event?.capabilities as Record<string, unknown> | undefined) || {};
    for (const name of Object.keys(caps)) this.capsRefused.add(name);
  }

  // cap-notify can grant or withdraw message-tags and echo-message, which
  // reacting needs, mid-session.
  private onCapAck(event: Record<string, unknown>): void {
    this.publishReactSupportIfChanged();
    // The cap ACKed mid-session (a held socket REQd it, #888, or CAP NEW):
    // registration already passed, so SUB now.
    const caps = (event?.capabilities as Record<string, unknown> | undefined) || {};
    if (METADATA_CAP in caps && this.sawRegistered) {
      this.metadata.subscribeMetadata();
      this.metadata.startOwnMetadataReconcile();
    }
    // The cap ACKed after a restore's `live`: a backlog hole the engine
    // reported waited for it.
    if ('draft/chathistory' in caps && !this.catchingUp) this.fillBacklogGap();
  }

  private onSaslFailed(event: Record<string, unknown>): void {
    const reason = (event?.reason as string | undefined) || undefined;
    if (isTerminalSaslFailure(reason)) {
      // Pending, not terminal on sight (#617): where SASL is optional the server
      // keeps the connection, and an unrelated later drop must not inherit the
      // flag. Promoted at 'close' (maybePromoteSaslFailure).
      this.saslFailureStreak += 1;
      // Under EXTERNAL there is no password to check; the fingerprint has to
      // be registered with NickServ (#459).
      const usingCert = !!this.network.client_cert && !this.network.sasl_password;
      // Not "register it while connected": where SASL is required this
      // rejection is what blocks connecting.
      const advice = usingCert
        ? " — this network doesn't recognise your client certificate. Register its fingerprint with NickServ (CERT ADD); if that means getting in first, remove the certificate here"
        : " — check the network's account credentials";
      this.pendingSaslFailure = `SASL authentication failed${
        reason && reason !== 'fail' ? ` (${reason})` : ''
      }${advice}`;
    }
  }

  private onRegistered(event: Record<string, unknown>): void {
    const c = this.client;
    // First, before anything here writes: the send queue reads sawRegistered.
    this.sawRegistered = true;
    this.replayMaxId = this.quietly(() => maxMessageId(), null);
    this.userModes.clear();
    this.lagMs = null;
    this.selfUser = null;
    this.selfHost = null;
    this.publishLineBudgetIfChanged();
    // Only a registered connection proves the network reachable.
    this.reconnectAttempt = 0;
    // Registered anyway, so a flagged SASL failure or ban was not fatal; a
    // later transient drop must still auto-reconnect.
    this.terminalDisconnect = null;
    this.pendingSaslFailure = null;
    this.pendingServerBan = null;
    this.saslFailureStreak = 0;
    // Speak permission is re-probed per connection (#283).
    this.resetSendState();
    // From here 'nick in use' answers a /nick, not registration.
    this.preRegistered = false;
    // irc-framework fires its 'all' proxy before its own listener updates
    // c.user.nick, so take the nick from the RPL_WELCOME payload.
    const registeredNick = (event?.nick as string | undefined) || c.user.nick;
    // Before setState: its publish triggers a synchronous snapshot, which
    // must report this nick (#362).
    this.currentNick = registeredNick;
    const fallbackUsed = this.nickAttempt > 0 && registeredNick !== this.network.nick;
    this.startLagPinger();
    this.presence.forgetTrackedPeers();
    try {
      for (const buf of listOpenDms(this.network.id)) {
        // A notice-only buffer (NickServ/ChanServ, #439) is not a DM and would
        // take a MONITOR slot. Empty just-opened DMs are seeded.
        if (
          !hasConversationForTarget(this.network.id, buf.target) &&
          hasMessageForTarget(this.network.id, buf.target)
        ) {
          continue;
        }
        // listOpenDms reads `kind = 'dm'` rows; a `=nick` row older than the
        // 'dcc' kind must not reach MONITOR.
        if (isDccChatTarget(buf.target)) continue;
        this.presence.addPeerReason(buf.target.toLowerCase(), 'dm');
      }
      this.presence.sweepUntrackedPresenceRows();
    } catch (e) {
      console.warn('[presence] hydrate failed:', (e as Error)?.message || e);
    }
    // On a restore the replayed 001 carries the nick the socket registered
    // with, which the NICK behind it may change; the engine hook already logged
    // the live one, so this transition goes to clients only.
    this.setState('connected', { nick: registeredNick }, { log: !this.restoring });
    // IRCv3 metadata (#607). On a restore too: a repeated SUB is the sync.
    this.metadata.subscribeMetadata();
    // Own profile (#1189): set again on a fresh registration only, since a
    // re-attached socket kept it. It is still LISTed.
    this.metadata.startOwnMetadataReconcile(!this.restoring);
    // Waits for ISUPPORT (005 follows 001). Without MONITOR there is no
    // presence tracking; no WHOIS fallback.
    this.presence.armMonitorSeed();
    if (fallbackUsed) {
      this.publish({
        type: 'notice',
        target: this.serverTarget(),
        nick: 'lurker',
        notable: false, // status line, not counted as unread (#470)
        text: `Connected as ${registeredNick} (configured nick ${this.network.nick} was unavailable).`,
      });
      this.regainNick = this.network.nick;
      this.pendingRegainSetup = true;
    }
    // irc-framework doesn't re-emit the CAP lines; the negotiated set is
    // final by 'registered'.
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
    // Re-assert manual or auto away on a new socket. Not on a restore: that
    // socket was already told, and changes go out at 'restored'.
    if (this.awayState.active && this.awayState.message && !this.restoring) {
      this.sendAwayState();
    }
    // Connect commands run after 001 on every reconnect, but not on a
    // re-attach: the socket already ran them. User modes go first, so a
    // connect command can override them.
    if (!this.restoring) {
      this.replayUserModes();
      this.runConnectCommands();
    }
  }

  private onClose(): void {
    // A clean disconnect may not emit 'socket close'; unregisterIdent is
    // idempotent.
    unregisterIdent(this.identdId);
    this.identdId = null;
    this.userModes.clear();
    // A bouncer client still waiting on a query is sent its end numeric.
    this.replies.reset();
    // Engine link lost: the walk waits for the re-attach. Socket lost: the
    // walk went with it.
    if (this.engineSocketAlive) this.chathistory.suspend();
    else this.chathistory.reset();
    this.pendingBackfill.clear();
    this.batchedRedacts.clear();
    this.replayBatches.clear();
    this.multilineBatches.clear();
    this.multilineBatchTags.clear();
    this.whoisOther.clear();
    this.whoisRaw.clear();
    this.whoisFellBack.clear();
    // Records stay as last known (#1246); the next registration's SYNCs
    // refresh them (#607).
    this.metadata.markAllMetadataAbsent();
    this.metadata.resetForSocket();
    this.acceptListNicks = [];
    this.lastAdoptedSelfMsgid = null;
    // A stale entry would mis-route a reply on the new socket, and a drained
    // limiter would drop its first probes (#263).
    this.ctcp.resetForSocket();
    // Queued lines are dropped and their senders told, unless the engine
    // still holds the socket: then they wait for the re-attach, and a redial
    // drops them (onEnginePhase 'dialing').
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
    this.preRegistered = true;
    this.nickAttempt = 0;
    // MONITOR state is server-side and dies with the connection; no
    // `MONITOR -` is needed.
    this.regainNick = null;
    this.pendingRegainSetup = false;
    // peer_presence_state stays in the DB so a reconnect can render
    // offline-since markers.
    this.useMonitor = false;
    this.monitorLimit = 0;
    this.monitor.reset();
    this.isupportComplete = false;
    // Flood-kill tolerance is per server; a socket the engine still holds
    // has already reported it (noteSafeRate).
    if (!this.engineSocketAlive) {
      this.safeRateTokens.clear();
      this.safeRateHeardLive = false;
    }
    // The next snapshot sends a null spec (clientModeSpec), so the burst's end
    // must send a frame even if the network's spec hasn't changed.
    this.publishedModeSpec = null;
    this.publishedTagSupport = null;
    this.publishedUserhostBytes = null;
    this.presence.resetForSocket();
    if (this.engineSocketAlive) {
      // Only our side ended. Back to CONNECT: the engine answers ATTACH if it
      // still holds the socket and dials if it doesn't. Not after a takeover.
      this.engineSocketAlive = false;
      this.reattachSoon();
      return;
    }
    this.presence.markAllPeersOffline();
    this.setState('disconnected');
    // Safety net, as is markAllPeersOffline above: 'socket close' has
    // usually run both, and a second call is a no-op.
    this.forgetJoinedChannels();
    // Decides whether an earlier SASL rejection (#617) or ban-classified
    // ERROR (#651) is what killed the socket.
    this.maybePromoteSaslFailure();
    this.maybePromoteServerBan();
    // irc-framework's auto_reconnect is off, so 'close' is the one terminal
    // event. After the cleanup above, so a reconnect starts from a swept slate.
    this.scheduleReconnectIfWarranted();
  }

  // ERR_NICKNAMEINUSE (433). Before registration, climb the fallback ladder
  // (nick1..nick9); after, it answers a /nick.
  private onNickInUse(event: Record<string, unknown>): void {
    const requested = (event?.nick as string) || '';
    if (!this.preRegistered) {
      this.publish({
        type: 'notice',
        target: this.serverTarget(),
        nick: 'lurker',
        notable: false, // status line, not counted as unread (#470)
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
  }

  // ISUPPORT (005), emitted once per line. MONITOR setup waits for the
  // MONITOR token (its value is the watch limit): a blind `MONITOR +` draws
  // 421 on older ircds.
  private onServerOptions(): void {
    this.publishModeSpecIfChanged();
    this.publishReactSupportIfChanged();
    // A HOSTLEN changes the worst case while our own host is unknown.
    this.publishLineBudgetIfChanged();
    // The MONITOR token is not necessarily in the first 005 line; act once,
    // when it first appears.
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
    if (this.presence.takeMonitorSeed()) {
      const seedCount = this.presence.monitoredNicks().length;
      if (seedCount > 0) {
        this.logNet(
          `Seeding MONITOR with ${seedCount} nick${seedCount === 1 ? '' : 's'} (DM peers)`,
        );
      }
    }
    this.presence.seedMonitorWatch();
  }

  // RPL_MONONLINE (730): on the initial seed and when a watched peer connects.
  private onUsersOnline(event: Record<string, unknown>): void {
    // irc-framework raises this for ISON's 303 too. ISON is a poll and nothing
    // marks the peer offline again, so presence is MONITOR's alone (#933).
    if (this.lineCommand === '303') return;
    const nicks: string[] = Array.isArray(event?.nicks) ? (event.nicks as string[]) : [];
    this.monitor.noteStatus(
      nicks.filter((n) => typeof n === 'string'),
      true,
    );
    // The list also holds bouncer clients' nicks; log only Lurker's own.
    const own = nicks.filter((n) => this.presence.isOwnMonitorNick(n));
    if (own.length > 0) {
      this.logNet(`Presence: ${own.join(', ')} online`);
    }
    for (const nick of nicks) {
      if (typeof nick === 'string') this.presence.markPeerEvent(nick, 'online');
    }
  }

  // RPL_MONOFFLINE (731).
  private onUsersOffline(event: Record<string, unknown>): void {
    const nicks: string[] = Array.isArray(event?.nicks) ? (event.nicks as string[]) : [];
    this.monitor.noteStatus(
      nicks.filter((n) => typeof n === 'string'),
      false,
    );
    const own = nicks.filter((n) => this.presence.isOwnMonitorNick(n));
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
      if (typeof nick === 'string') this.presence.markPeerEvent(nick, 'offline');
    }
  }

  private onPong(event: Record<string, unknown>): void {
    const token = event?.message as string | undefined;
    if (!token || token !== this.lagPendingToken) return;
    this.lagMs = Math.max(0, Date.now() - this.lagPendingSentAt);
    this.lagPendingToken = null;
    this.lagPendingSentAt = 0;
    this.publishLag();
  }

  // irc-framework's transport hands socket-level errors (DNS, ECONNREFUSED,
  // TLS) to the close handler instead of emitting 'error', so this is the
  // only place they surface.
  private onSocketClose(err: Record<string, unknown>): void {
    const engineCode = engineCloseCode(err);
    if (
      engineCode === ENGINE_CLOSE.LINK_LOST ||
      engineCode === ENGINE_CLOSE.TAKEN_OVER ||
      engineCode === ENGINE_CLOSE.DETACHED
    ) {
      // Not the IRC socket: the engine link dropped, another process took over,
      // or this one detached at shutdown. No error row and no presence sweep,
      // which would push "came online" for every favorited peer on re-attach.
      this.engineSocketAlive = true;
      if (engineCode === ENGINE_CLOSE.TAKEN_OVER) {
        this.intentionalDisconnect = true;
        this.setState('disconnected');
        this.logNet('Another Lurker process took over this connection', 'warn');
        this.onTakenOver?.();
      } else if (engineCode === ENGINE_CLOSE.DETACHED) {
        this.setState('disconnected', {}, { log: DETACHED_LOG });
      } else {
        // engineLink: the IRC socket is up, so bouncer clients hear nothing
        // (services/bouncer/bouncer.ts).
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
    this.forgetJoinedChannels();
    // Without MONITOR a QUIT during the outage is never seen, so every peer
    // goes offline here. A reconnect re-lights those still observable, and
    // their "came online" is not suppressed.
    this.presence.markAllPeersOffline();
    // The server's caller-ID accept list went with the socket (#1181).
    this.resetAcceptState();
    unregisterIdent(this.identdId);
    this.identdId = null;
    if (errorText) {
      this.publish({
        type: 'error',
        target: this.serverTarget(),
        text: errorText,
      });
      // 'warn': this fires on every dropped socket, and the error row already
      // marks the server buffer unread (#1036). Giving up logs at 'error'.
      this.logNet(errorText, 'warn');
    }
  }

  // On an attach the state still transitions, but the system buffer stays
  // quiet: the manager said "Attaching…" and the engine hook says
  // "Re-attached".
  private onConnecting(): void {
    // engineLink keeps bouncer clients silent too.
    const held = this.engineHoldsUs();
    this.setState('connecting', held ? { engineLink: true } : {}, { log: !held });
  }

  // Fires only after a probe PING went unanswered, so a stalled event loop
  // does not trip it (#1074). No publish(): a server outage trips this on
  // every network on that server at once, and each would store a row and fan out.
  private onPingTimeout(): void {
    const text = `Ping timeout — ${this.network.host} went silent and didn't answer a PING; reconnecting.`;
    this.logNet(text, 'warn');
    console.warn(`[irc] ping timeout on network ${this.network.id} (${this.network.host})`);
  }

  // The ping timeout owns a silent server once the socket is up. The socket's
  // idle timeout bounded the dial and handshake; after them it only fires on
  // an event-loop stall, and closes without a probe (#1074).
  private onSocketConnected(): void {
    netSocketOf(this.client)?.setTimeout(0);
  }

  // Registers the connection's 4-tuple with identd. On the bare TCP connect,
  // not 'socket connected' (after TLS): the server sends its ident query on
  // accept, and a post-handshake registration loses that race.
  private onRawSocketConnected(socket?: {
    localAddress?: string;
    localPort?: number;
    remoteAddress?: string;
    remotePort?: number;
  }): void {
    // The in-process identd and the oidentd mode both use the registration.
    if (!isIdentConfigured()) return;
    // In engine mode the engine holds the socket and registered the ident.
    if (engineConfigured()) return;
    // Through a proxy the ircd queries the proxy's address, so the query never
    // arrives and the 4-tuple could not match it (#303).
    if (this.proxyConfig()) return;
    const localPort = socket?.localPort;
    const remotePort = socket?.remotePort;
    if (!localPort || !remotePort) return;
    // From the account, not the network's username or nick: an ident the user
    // can choose attributes nothing (#643).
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
  }

  // RPL_UMODEIS, which irc-framework emits as 'user info' with the raw mode
  // string ('+iwx').
  private onUserInfo(event: Record<string, unknown>): void {
    if (!this.isSelfNick(event.nick as string)) return;
    this.userModes = new Set(((event.raw_modes as string) || '').replace(/^[+-]/, '').split(''));
    this.publishUserModes();
  }

  // 396 RPL_HOSTHIDDEN / RPL_VISIBLEHOST: a cloak or vhost applied after
  // connect, without CHGHOST. The line budget (#1043) follows the host.
  private onDisplayedHost(event: Record<string, unknown>): void {
    if (this.isSelfNick(event.nick as string)) {
      this.learnSelf(undefined, event.hostname as string | undefined);
    }
  }

  // 'user updated' is CHGHOST or SETNAME. With the chghost cap the server
  // sends no fake QUIT/rejoin, so a host change is fanned out to each shared
  // channel as one line, as other clients do (#591).
  private onUserUpdated(event: Record<string, unknown>): void {
    if (!event || !event.nick) return;
    if (!event.new_hostname && !event.new_ident) return; // SETNAME
    const eventNick = event.nick as string;
    const lower = eventNick.toLowerCase();
    const isSelf = this.isSelfNick(lower);
    // Some ircds send only the half that changed; fall back to the previous
    // value so the mask is complete.
    const newIdent = (event.new_ident as string) || (event.ident as string) || '';
    const newHost = (event.new_hostname as string) || (event.hostname as string) || '';
    const mask = newIdent ? `${newIdent}@${newHost}` : newHost;
    if (!mask) return;

    if (isSelf) {
      this.learnSelf(newIdent, newHost);
      // In the server buffer: it confirms the SASL cloak when no channel is
      // shared.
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
      // The stored mask too, or the nicklist host goes stale (#591).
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
  }

  // account-notify. No channel line: on most Atheme networks identifying fires
  // ACCOUNT and CHGHOST back to back, which would be two lines per identify.
  private onAccount(event: Record<string, unknown>): void {
    if (!event || !event.nick) return;
    const eventNick = event.nick as string;
    const lower = eventNick.toLowerCase();
    const account = normalizeAccount(event.account);
    // Our own login, on a network that sends no 900 for a NickServ login:
    // ergo sends a notice and this (#1412). `ACCOUNT *` is the logout.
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
    // Under extended-monitor this also arrives for a peer sharing no channel.
    this.noteHeardAccount(eventNick, event.account, true);
  }

  private onMotd(event: Record<string, unknown>): void {
    // The MOTD, or its absence, ends the registration burst after every 005.
    this.isupportComplete = true;
    // History gap-fill (#1283), once per registration, after the 005 named the
    // limit. Not on a restore's replayed MOTD: the engine held the lines.
    if (!this.restoring && this.capEnabled('draft/chathistory')) {
      this.chathistory.registered(
        Date.now(),
        this.quietly(() => newestConversationTimes(this.network.id), new Map()),
      );
    }
    this.publishModeSpecIfChanged();
    this.publishReactSupportIfChanged();
    // irc-framework also fires 'motd' for ERR_NOMOTD, with `error` instead of
    // `motd`; an empty MOTD file gives ''.
    const text = (event.motd as string) || (event.error as string) || '';
    if (!text.trim()) return;
    this.publish({ type: 'motd', target: this.serverTarget(), text });
  }

  private onMessage(event: Record<string, unknown>): void {
    // A history replay (#1283): a requested CHATHISTORY batch, or a network's
    // own playback (ZNC's `znc.in/playback`; ergo and soju without the history
    // cap). Stored like a live line, deduped, and marked `replay`: not news.
    const batchType = batchTypeOf(event);
    const replay = isHistoryReplayBatch(batchType);
    // Requested by the gap-fill rather than pushed by the network: decides
    // which rows the dedupe may match (alreadyPersisted).
    const replayAsked =
      replay && this.chathistory.isOurs((event.batch as { id?: string } | undefined)?.id);
    const replayFlags = replay
      ? { replay: true, ...(replayAsked ? { replayAsked: true } : {}) }
      : {};
    // A `draft/multiline` batch is one message split across N PRIVMSGs (#381),
    // flushed as one on batch end.
    if (batchType === 'draft/multiline') {
      this.accumulateMultiline(event);
      return;
    }
    // FiSH (#1607): a `+OK` line under a keyed name is decrypted here, so
    // everything below sees the plaintext.
    const fish = this.readFish(event, replay);
    if (fish === null) return;
    const me = this.currentNick;
    const eventNick = event.nick as string | undefined;
    const eventTarget = event.target as string | undefined;
    const eventHostname = event.hostname as string | undefined;
    const eventMessage = event.message as string | undefined;
    const eventType = event.type as string | undefined;
    const tags = event.tags as Record<string, string> | undefined;
    // IRCv3 msgid (#450). Tag keys arrive lowercased; draft/msgid covers
    // pre-ratification servers.
    const msgid = tags?.msgid || tags?.['draft/msgid'] || undefined;
    const replyMsgid = replyMsgidFromTags(tags);
    const metadata = this.keptTags(tags);
    const targetIsChannel = isChannelTarget(eventTarget);
    // STATUSMSG (`@#chan`): irc-framework strips the prefix from the target
    // and passes it as `group` (#1408).
    const statusmsg =
      targetIsChannel && typeof event.group === 'string' && event.group
        ? { statusmsg: event.group }
        : {};
    const type = eventType === 'action' ? 'action' : eventType === 'notice' ? 'notice' : 'message';

    // Any private line from a bot asked for a pack means it has the request
    // (#1085).
    if (eventNick && !targetIsChannel && !replay && this.dcc.awaitsXdcc()) {
      this.dcc.noteXdccBotSpoke(eventNick, typeof eventMessage === 'string' ? eventMessage : '');
    }
    // A +g user accepts whoever they message, so a message from them may lift
    // the refusal of ours (#206). Not a NOTICE: solanum lets it through
    // without accepting anyone.
    if (
      eventNick &&
      !targetIsChannel &&
      !replay &&
      type !== 'notice' &&
      eventNick.toLowerCase() !== me?.toLowerCase()
    ) {
      this.unsendableTargets.delete(eventNick.toLowerCase());
    }
    // Self-echoes: without echo-message the send path already published the
    // local copy, so a reflection is dropped. With it the echo is the message,
    // and the only source of the msgid of our own sends (#450).
    if (eventNick && me && eventNick.toLowerCase() === me.toLowerCase()) {
      // The echo's prefix keeps up with an unannounced host change. Not from
      // history: an old prefix may predate a cloak (#1283).
      if (!replay) this.learnSelf(event.ident as string | undefined, eventHostname);
      // Without echo-message own lines were stored without a msgid, so a
      // replayed one is published without its msgid and matched by content
      // (alreadyPersisted).
      if (!this.echoActive() && !replay) return;
      if (!eventTarget || typeof eventMessage !== 'string') return;
      // Under echo-message a PRIVMSG to our own nick arrives twice with the
      // same msgid (ergo, solanum). Drop the twin.
      if (msgid && msgid === this.lastAdoptedSelfMsgid) return;
      if (msgid) this.lastAdoptedSelfMsgid = msgid;
      // Route by recipient: the echo's nick is ours. DMs fold to the existing
      // buffer row's casing (#289).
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
        ...(metadata ? { tags: metadata } : {}),
        ...fish,
        ...statusmsg,
        ...replayFlags,
      });
      // No closed-buffer mirror or peer tracking for ourselves.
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
      // A +channel-context tag or a leading "[#chan]" naming a joined channel
      // routes a notice there. One not addressed to our nick (`$$*`, a mask) has
      // no DM home and goes to the server buffer.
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
        // An ignored sender keeps their own buffer, where the ignore hides the
        // line; the server buffer is past the ignore list.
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
      // A private PRIVMSG or /me naming its channel: a bot answering a command
      // there. By the tag alone; a leading "[#chan]" here is just text.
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
      // Filed in the channel or the DM by whether the channel was joined at
      // the time, so a replayed copy is looked for in the other too
      // (alreadyPersisted).
      const named = channelContextTag(event.tags as Record<string, string> | undefined);
      if (replay && named && this.isSelfNick(eventTarget)) {
        replayAlso = ctx ? this.canonicalDmTarget(eventNick as string) : named;
      }
    }

    const nick = eventNick || eventHostname || 'server';
    // IRCv3 draft/relaymsg (#1700): the stored nick stays as sent
    // (`alice/web`); `relay` names the user and the carrying bot. Only when the
    // cap is advertised: its value reserves the separator.
    const relay =
      type === 'notice'
        ? null
        : relayedBy(
            eventNick,
            tags,
            this.client.network.cap.available?.get('draft/relaymsg') as string | undefined,
          );

    const published = this.publish({
      type,
      target,
      nick,
      text: eventMessage,
      ...(relay ? { relay } : {}),
      kind: eventType,
      self: false,
      userhost: buildUserhost(event),
      time: event.time,
      msgid,
      replyMsgid,
      ...(metadata ? { tags: metadata } : {}),
      ...fish,
      ...(target === eventTarget ? statusmsg : {}),
      ...(aside ? { private: true } : {}),
      ...(replayAlso ? { replayAlso } : {}),
      ...replayFlags,
    }) as EnrichedEvent | undefined;
    // A notice whose home buffer is closed gets no live delivery, so a durable
    // copy goes to the server buffer, which search excludes. Not for an ignored
    // sender: the mirror would bypass the ignore list. Not for an unstored repeat.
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
        text: eventMessage,
        kind: eventType,
        self: false,
        mirrored: true,
        ...(metadata ? { tags: metadata } : {}),
        ...(aside ? { private: true } : {}),
        // No msgid: it names the copy in the home buffer, and a react/reply
        // lookup must not resolve to the mirror.
        time: event.time,
        ...replayFlags,
      });
    }
    // Only a PRIVMSG makes the sender a tracked DM peer: notice senders are
    // mostly services and bots, which should not take MONITOR slots.
    // A replayed line says nothing about who is here now.
    if (replay) return;
    if (eventNick && !isServer && !targetIsChannel && !isNotice && !aside) {
      this.presence.trackDmPeer(eventNick);
      this.noteHeardAccount(eventNick, event.account, this.capEnabled('account-tag'));
    }
    if (eventNick) this.presence.markPeerEvent(eventNick, 'online');
  }

  // Handlers store a history replay's events (replayBatchRef) and need the
  // batch type, which a TOPIC or INVITE payload does not carry (#1283).
  private onBatchStart(info: Record<string, unknown>): void {
    const ref = info?.id as string | undefined;
    if (ref && isHistoryReplayBatch(info?.type as string | undefined)) {
      this.replayBatches.add(ref);
    }
  }

  // Every batch's end, after irc-framework ran the lines it held: REDACTs read
  // raw inside the batch apply now that their lines are stored.
  private onBatchEnd(info: Record<string, unknown>): void {
    const ref = info?.id as string | undefined;
    if (!ref) return;
    this.replayBatches.delete(ref);
    const queued = this.batchedRedacts.get(ref);
    if (!queued) return;
    this.batchedRedacts.delete(ref);
    for (const msg of queued) this.onRedactLine(msg);
  }

  private onBatchEndDraftMultiline(info: Record<string, unknown>): void {
    // irc-framework replays the batch's PRIVMSGs through 'message' before
    // emitting this, so every fragment is already accumulated (#381).
    const id = info?.id as string | undefined;
    if (id) this.flushMultiline(id);
  }

  get ctcpOutstanding(): CtcpController['ctcpOutstanding'] {
    return this.ctcp.ctcpOutstanding;
  }

  get batchedCtcpAnswerers(): CtcpController['batchedCtcpAnswerers'] {
    return this.ctcp.batchedCtcpAnswerers;
  }

  private static ctcpHost(conn: IrcConnection): CtcpHost {
    return {
      get network() {
        return conn.network;
      },
      get client() {
        return conn.client;
      },
      get disposed() {
        return conn.disposed;
      },
      get currentNick() {
        return conn.currentNick;
      },
      get ctcpAnswerer() {
        return conn.ctcpAnswerer;
      },
      get moveSeq() {
        return conn.moveSeq;
      },
      set moveSeq(value) {
        conn.moveSeq = value;
      },
      get lastUserSendAt() {
        return conn.lastUserSendAt;
      },
      get sendPacer() {
        return conn.sendPacer;
      },
      get dcc() {
        return conn.dcc;
      },
      publish: (event) => conn.publish(event),
      publishEphemeral: (event) => conn.publishEphemeral(event),
      serverTarget: () => conn.serverTarget(),
      isSelfNick: (nick) => conn.isSelfNick(nick),
      logNet: (...args) => conn.logNet(...args),
      wireLine: (command, target, text, tags) => conn.wireLine(command, target, text, tags),
      noteUserSend: (target, conversational, shownIn) =>
        conn.noteUserSend(target, conversational, shownIn),
    };
  }

  surfaceCtcp(target: string, text: string): void {
    this.ctcp.surfaceCtcp(target, text);
  }

  takeCtcpIssuer(nick: string, newerMoveSeq: number | null = null): string | null {
    return this.ctcp.takeCtcpIssuer(nick, newerMoveSeq);
  }

  handleInboundCtcpRequest(event: Record<string, unknown>): void {
    this.ctcp.handleInboundCtcpRequest(event);
  }

  sendCtcpRequest(issuingTarget: string, target: string, type: string, args: string): void {
    this.ctcp.sendCtcpRequest(issuingTarget, target, type, args);
  }

  private onJoin(event: Record<string, unknown>): void {
    const c = this.client;
    const eventChannel = event.channel as string;
    const eventNick = event.nick as string;
    // Replayed from history: stored as a row, not a membership change.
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
    const isSelf = this.isSelfNick(eventNick);
    // Only our own JOIN creates the channel (#908); someone else's JOIN for a
    // channel we are not in creates nothing.
    const ch = isSelf ? this.upsertChannel(eventChannel) : this.channelState(eventChannel);
    if (isSelf) this.learnSelf(event.ident as string, event.hostname as string);
    // History gap-fill (#1283), requested once NAMES is in ('userlist'): a
    // server answers the JOIN whole before reading what follows it. A restore's
    // synthesised JOIN missed nothing.
    if (isSelf && !this.restoring && this.capEnabled('draft/chathistory')) {
      const at = typeof event.time === 'number' ? event.time : Date.now();
      // Anchor read here: a line delivered before NAMES would become the newest
      // and hide the outage before it.
      const anchor = this.quietly(
        () => newestConversationTime(this.network.id, eventChannel),
        null,
      );
      this.pendingBackfill.set(foldTargetFor(this.network.id, eventChannel), { at, anchor });
    }
    // extended-join: irc-framework omits the key when the cap is off (#508).
    const joinAccount = normalizeAccount(event.account);
    // Shared a channel before this JOIN (#1246), so the server has been
    // relaying their changes. A watched DM peer's record outlived their QUIT.
    const wasFriend = !isSelf && this.inSharedChannel(eventNick);
    if (ch) this.metadata.noteNickPresent(eventNick.toLowerCase());
    ch?.members.set(eventNick.toLowerCase(), {
      nick: eventNick,
      modes: [],
      away: false,
      user: (event.ident as string) || null,
      host: (event.hostname as string) || null,
      account: joinAccount,
    });
    if (ch) this.presence.syncPeerAccount(eventNick);
    // The server tells the room nothing of a joiner's metadata (#1246), so ask,
    // unless a channel was already shared. A restore runs its own sync.
    if (!isSelf && ch && !wasFriend && !this.restoring) this.metadata.syncPeerMetadata(eventNick);
    // A close found this JOIN unanswered (#971). Read before the join line
    // below, which mints an open row.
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
      // Omitted when unknown, to keep it out of the persisted `extra` JSON.
      ...(joinAccount ? { account: joinAccount } : {}),
    });
    if (!isSelf) {
      // Does not clear an away mark: away-notify's 'back' is the authoritative
      // signal.
      this.presence.markPeerEvent(eventNick, 'online');
    }
    // Before the restoring return below: a replayed self-JOIN also answers the
    // JOIN sent. A mark left behind would make every later close of the channel
    // send a PART and draw a 442.
    const answersOurJoin = isSelf && this.pendingJoins.delete(selfFolded);
    if (isSelf && this.restoring) {
      // Synthesised JOIN from the engine's replay. autojoin=0 on a channel the
      // socket is still in means the user left while the link was away and the
      // PART never went out; send it here.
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
      // The buffer was closed while this JOIN was in flight (#971). No
      // channel-joined: it would reopen the closed buffer (wsHub's
      // reopensClosedBuffer).
      this.takeStashedJoinKey(eventChannel);
      this.pendingBackfill.delete(selfFolded);
      // A PART sent since the close already follows this JOIN; otherwise send the
      // close's PART. Channel removed first so the NAMES that follows starts no
      // WHO. Queued, not sent ahead: it would overtake a second queued JOIN.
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
      // The echo is the only proof the join landed, so the buffers row is written
      // here; a forwarded (470) or refused join leaves no row. The open/closed
      // flip is left to wsHub (reopensClosedBuffer): flipping here hides the reopen.
      const stashedKey = this.takeStashedJoinKey(eventChannel);
      try {
        const { record } = ensureBufferExists(this.network.user_id, this.network.id, eventChannel, {
          kind: 'channel',
        });
        if (!record.autojoin) {
          setBufferAutojoin(this.network.user_id, this.network.id, eventChannel, true);
        }
        if (stashedKey !== undefined) {
          setBufferChannelKey(this.network.user_id, this.network.id, eventChannel, stashedKey);
        }
        // Adopt the wire spelling when the row's name differs beyond ASCII case
        // (#707), as a refold merge can leave it. Otherwise the id-less control
        // frames fork a ghost buffer client-side.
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
      // Rejoining clears the can't-speak mark; a bounce re-learns it (#283).
      this.unsendableTargets.delete(eventChannel.toLowerCase());
      // Not every server volunteers 324 on join. The reply is Lurker's own, so no
      // bouncer client sees it (#931).
      this.replies.send('lurker', `MODE ${eventChannel}`);
    }
  }

  // ERR_LINKCHANNEL (470): the server forwarded the JOIN elsewhere (Libera:
  // #apple → ##apple). A pre-existing row for `from` would replay the forwarded
  // JOIN on every reconnect, so it is evicted.
  private onChannelRedirect(event: Record<string, unknown>): void {
    const from = event?.from as string | undefined;
    if (!from) return;
    this.takeStashedJoinKey(from);
    this.pendingJoins.delete(foldTargetFor(this.network.id, from));
    this.evictChannel(from, { forget: true });
  }

  private onPart(event: Record<string, unknown>): void {
    const eventChannel = event.channel as string;
    const eventNick = event.nick as string;
    // Replayed from history: stored as a row, not a membership change.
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
    // Joined-case name, resolved before the self-part deletes the channel (#268).
    const channel = canonicalChannelTarget(eventChannel, this.channels) ?? eventChannel;
    const ch = this.channels.get(eventChannel.toLowerCase());
    if (ch) ch.members.delete(eventNick.toLowerCase());
    this.metadata.forgetUserMetadata(eventNick);
    this.presence.syncPeerAccount(eventNick);
    this.publish({
      type: 'part',
      target: channel,
      nick: eventNick,
      text: event.message as string | undefined,
      userhost: buildUserhost(event),
      time: event.time,
    });
    if (this.isSelfNick(eventNick)) {
      this.deleteChannel(eventChannel.toLowerCase(), true);
      this.metadata.sweepUserMetadata();
      // The echo lowers autojoin, so a PART Lurker did not originate (/quote,
      // another bouncer client, a forced part) is not rejoined on reconnect.
      // Update-only: no row is created.
      try {
        setBufferAutojoin(this.network.user_id, this.network.id, channel, false);
      } catch (_) {
        /* ignore */
      }
      this.publish({ type: 'channel-parted', target: channel });
    }
  }

  private onKick(event: Record<string, unknown>): void {
    const eventChannel = event.channel as string;
    const eventNick = event.nick as string;
    const eventKicked = event.kicked as string;
    // Replayed from history: stored as a row, not a membership change.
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
    // Joined-case name, resolved before the self-kick deletes the channel (#268).
    const channel = canonicalChannelTarget(eventChannel, this.channels) ?? eventChannel;
    const ch = this.channels.get(eventChannel.toLowerCase());
    if (ch) ch.members.delete(eventKicked.toLowerCase());
    this.metadata.forgetUserMetadata(eventKicked);
    this.presence.syncPeerAccount(eventKicked);
    // Decided here, against the nick held at this moment. Not `self`, which
    // means the line's sender (#968). currentNick, not c.user.nick: the
    // framework updates its copy after routing the event (#362).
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
    // Handled like a self-PART. Lowering autojoin stops the reconnect rejoin,
    // which reads as ban evasion to ops.
    if (selfKicked) {
      this.deleteChannel(eventChannel.toLowerCase());
      this.metadata.sweepUserMetadata();
      try {
        setBufferAutojoin(this.network.user_id, this.network.id, channel, false);
      } catch (_) {
        /* ignore */
      }
      this.publish({ type: 'channel-parted', target: channel });
    }
  }

  private onInvite(event: Record<string, unknown>): void {
    // Replayed from a DM's history: already answered, and not a row.
    if (this.replayBatchRef(event) !== null) return;
    // irc-framework: { nick: inviter, invited: target nick, channel } (#261).
    const inviter = event.nick as string | undefined;
    const invited = event.invited as string | undefined;
    const rawChannel = event.channel as string | undefined;
    if (!inviter || !rawChannel || !invited) return;
    const me = this.currentNick;
    const meLower = me?.toLowerCase();
    const channel = canonicalChannelTarget(rawChannel, this.channels) ?? rawChannel;

    // Invited: sent to the server buffer, since wsHub drops an ephemeral
    // targeted at a closed buffer. The client toast reads `channel`/`from`,
    // not `target`.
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

    // Own invite echoed by invite-notify; RPL_INVITING (341) already rendered it.
    if (meLower && inviter.toLowerCase() === meLower) return;

    // invite-notify: a third party's invite to a channel we are in.
    this.publish({ type: 'invite', target: channel, nick: inviter, invited, time: event.time });
  }

  private onInvited(event: Record<string, unknown>): void {
    // RPL_INVITING (341): the server relayed our /invite. event.nick is the
    // invited nick (#261).
    const invited = event.nick as string | undefined;
    const rawChannel = event.channel as string | undefined;
    const me = this.currentNick;
    if (!invited || !rawChannel || !me) return;
    const channel = canonicalChannelTarget(rawChannel, this.channels) ?? rawChannel;
    this.publish({ type: 'invite', target: channel, nick: me, invited, time: event.time });
  }

  private onQuit(event: Record<string, unknown>): void {
    const eventNick = event.nick as string;
    const lower = eventNick.toLowerCase();
    const userhost = buildUserhost(event);
    // Replayed from a channel's history: a row there, neither a departure nor
    // offline.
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
    this.presence.markPeerEvent(eventNick, 'offline');
    this.metadata.forgetUserMetadata(eventNick);
  }

  private onNick(event: Record<string, unknown>): void {
    const c = this.client;
    const eventNick = event.nick as string;
    const eventNewNick = event.new_nick as string;
    // Replayed from a channel's history: a row there, not a change.
    // irc-framework still moves its user.nick for a replayed change away from
    // our nick; nothing here trusts that copy.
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
    // currentNick is the authority, not c.user.nick: irc-framework refuses a
    // digit-leading nick (the UID a collision SAVE forces), so its copy goes
    // stale, and a stranger taking the freed nick would then read as us.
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
      // Any self-nick change ends a regain watch: reclaimed, or the user chose
      // another nick.
      if (this.regainNick) {
        const reclaimed = newLower === this.regainNick.toLowerCase();
        if (reclaimed) {
          this.publish({
            type: 'notice',
            target: this.serverTarget(),
            nick: 'lurker',
            notable: false, // not counted as unread (#470)
            text: `Reclaimed nick ${this.regainNick}.`,
          });
        }
        this.regainNick = null;
        this.pendingRegainSetup = false;
        // syncMonitor sends nothing without MONITOR (#384) and keeps the nick
        // listed if a bouncer client watches it.
        this.presence.syncMonitor();
      }
      this.currentNick = eventNewNick;
      // After currentNick, which the bouncer's network attributes read.
      this.keepAskedNick(eventNewNick);
      // Resync the framework's copy, which ircManager uses to name self-messages.
      // A digit-leading UID is still not stored there.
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
          // account-notify fires only on an account change, so carry it across (#508).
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
    this.metadata.renameUserMetadata(eventNick, eventNewNick);
    this.metadata.rekeyPeerSync(eventNick, eventNewNick);
    if (!isSelfNick) {
      // 'offline' below drops the heard account with the old nick (#646).
      const heardAccount = this.heardAccounts.get(oldLower);
      this.presence.markPeerEvent(eventNick, 'offline');
      this.presence.markPeerEvent(eventNewNick, 'online');
      this.ctcp.rekeyCtcpOutstanding(eventNick, eventNewNick);
      // A FiSH key follows its peer on every rename, DM or not (#1607).
      fishManager.rename(this.network.user_id, this.network.id, eventNick, eventNewNick);
      this.renameDmForNickChange(eventNick, eventNewNick, userhost, event.time);
      if (heardAccount && this.presence.isTracked(newLower)) {
        this.heardAccounts.set(newLower, heardAccount);
      }
      this.presence.syncPeerAccount(eventNick);
      this.presence.syncPeerAccount(eventNewNick);
      // The server dropped the old nick from the accept list, and the 'online'
      // above ran before the new nick counted as a friend.
      this.acceptFriend(eventNewNick);
    }
  }

  private onTopic(event: Record<string, unknown>): void {
    const eventChannel = event.channel as string;
    // A FiSH-encrypted topic (#1607), live TOPIC or 332; left as is when unreadable.
    const rawTopic = event.topic as string | undefined;
    const readTopic =
      typeof rawTopic === 'string'
        ? fishManager.incoming(this.network.user_id, this.network.id, eventChannel, rawTopic)
        : null;
    const eventTopic = readTopic?.kind === 'decrypted' ? readTopic.text : rawTopic;
    // Replayed from history: the row only; the 332 at the rejoin has the topic.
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
    // A topic for a channel not joined answers a query, not membership (#908).
    const ch = this.channelState(eventChannel);
    if (!ch) return;
    ch.topic = eventTopic ?? null;
    if (event.nick) {
      // A live TOPIC names its setter and time; the row carries both, so no
      // channel-topic frame is needed.
      ch.topicSetBy = event.nick as string;
      ch.topicSetAt = normalizeEventTime(event.time ?? this.lineArrivedAt?.getTime());
      this.publish({
        type: 'topic',
        target: ch.name,
        nick: event.nick as string,
        text: eventTopic,
        time: event.time,
      });
    } else {
      // RPL_TOPIC on join: no row, so a rejoin doesn't repeat the topic line.
      // The 333 behind it restates setter and time; the held ones may be stale.
      ch.topicSetBy = null;
      ch.topicSetAt = null;
      this.publishTopic(ch);
    }
  }

  // RPL_TOPICWHOTIME (333): `<setter> <ts>`, or `<ts>` alone on some servers,
  // which irc-framework puts in `nick` with `when` unset.
  private onTopicsetby(event: Record<string, unknown>): void {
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
  }

  private onMode(event: Record<string, unknown>): void {
    const target = event.target as string | undefined;

    const eventModes = (event.modes as ModeEntry[] | undefined) || [];
    const eventRawModes = event.raw_modes as string | undefined;
    const eventRawParams = (event.raw_params as string[] | undefined) || [];
    const eventNick = event.nick as string | undefined;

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
          // +r means "registered nick" only where no account-notify says it
          // (DALnet); elsewhere +r can mean other things (#917).
          if (letter === 'r' && !this.capEnabled('account-notify')) {
            // Not identifiedToServices: +r is not always a login, and that flag
            // lets a 473 end an autojoin for good.
            this.registeredByMode = true;
            this.rejoinAfterLogin();
          }
        } else if (sign === '-' && this.userModes.delete(letter)) {
          changed = true;
          // Logged out or renamed: the next +r is a new login.
          if (letter === 'r') this.registeredByMode = false;
        }
        if (this.takePendingUserMode(sign, letter)) confirmed += sign + letter;
      }
      if (changed) this.publishUserModes();
      if (confirmed) this.storeUserModes(mergeUserModes(this.network.user_modes, confirmed));
      // Solanum (Libera) sends self-modes as a MODE after the MOTD instead of
      // RPL_UMODEIS (221).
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
    const ch = this.channelState(target);
    let memberModesChanged = false;
    let chanModesChanged = false;
    const spec = this.modeSpec();
    const listModes = new Set(spec.list);
    const prefixModes = new Set(spec.prefix.map((p) => p.mode));
    // Clients never see ISUPPORT, so this stamp is how they tell op/voice churn
    // from a ban. Stamped before the `ch` guard: the class depends on the letters
    // and the 005, not on whether the channel is tracked.
    const stampedModes: ModeEntry[] = eventModes
      .filter((m) => m && m.mode)
      .map((m) => ({ ...m, kind: classifyModeChange(m, prefixModes, listModes) }));
    // Replayed from history: the row only; the 324 at the rejoin has the modes.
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
        if (m.kind === 'prefix') {
          // classifyModeChange returns 'prefix' only for a change with a param.
          const member = ch.members.get(m.param!.toLowerCase());
          if (!member) continue;
          const set = new Set(member.modes);
          if (sign === '+') set.add(letter);
          else set.delete(letter);
          // Rank order, highest first, like a multi-prefix NAMES reply; not grant order.
          member.modes = sortByRank([...set], spec.prefix);
          memberModesChanged = true;
          continue;
        }
        // List modes (bans, exceptions, quiets) are not 'chan', so their masks
        // stay out of the status bar.
        if (m.kind === 'chan') {
          if (sign === '+' && !ch.modes.has(letter)) {
            ch.modes.add(letter);
            chanModesChanged = true;
          } else if (sign === '-' && ch.modes.delete(letter)) {
            chanModesChanged = true;
          }
          // Param values (`+l 50`) for the channel modal; never the key.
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
        // Persist a live +k change so it survives a reconnect; resolveKeyModeChange
        // rejects the value-less and masked keys of an on-join mode burst.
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
  }

  // RPL_CHANNELMODEIS (324) is the whole state, so letters and params replace
  // rather than merge (as weechat, soju and ZNC do). It never writes the stored
  // key: a 324 can show a mask (`*`, InspIRCd's `<key>` to a non-member), and one
  // without `k` may be about a key still needed. Only a live MODE ±k does.
  private onChannelInfo(event: Record<string, unknown>): void {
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
  }

  private onUserlist(event: Record<string, unknown>): void {
    const tHandler = Date.now();
    const eventChannel = event.channel as string;
    const eventUsers = (event.users as Record<string, unknown>[]) || [];
    // A NAMES reply for a channel not joined (/names #elsewhere, a restore step
    // answered after a KICK) must not create one (#908).
    const ch = this.channelState(eventChannel);
    if (!ch) return;
    // NAMES carries no away state and, on most ircds, no ident/host: carry
    // forward what is known.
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
      this.metadata.noteNickPresent(lc);
      ch.members.set(lc, {
        nick,
        modes: (u.modes as string[]) || [],
        away: carry.away || false,
        user: (u.ident as string) || carry.user || null,
        host: (u.hostname as string) || carry.host || null,
        // NAMES never carries an account; carried forward (#508).
        account: carry.account,
      });
    }
    // Members missing from the list left unseen (#1246): forget their metadata.
    // Members held but never confirmed get one SYNC of the room.
    let unconfirmed = false;
    for (const lc of prev.keys()) {
      if (!ch.members.has(lc)) this.metadata.forgetUserMetadata(this.metadata.nickSpelling(lc));
    }
    // A DM peer's account may have come from this room's members.
    this.presence.syncAllPeerAccounts();
    for (const lc of ch.members.keys()) {
      if (this.metadata.awaitsConfirmation(lc)) unconfirmed = true;
    }
    if (unconfirmed && this.metadata.metadataLimits())
      this.metadata.scheduleMetadataSync(ch.name, 0);
    this.namesHeard.add(foldTargetFor(this.network.id, eventChannel));
    this.publishNames(ch);
    const pending = this.pendingBackfill.get(foldTargetFor(this.network.id, eventChannel));
    if (pending) {
      this.pendingBackfill.delete(foldTargetFor(this.network.id, eventChannel));
      this.chathistory.channelJoined(ch.name, pending.at, pending.anchor);
    }
    // WHO for the initial away state; away-notify keeps it live after. Not for a
    // NAMES the user or a bouncer client asked for. On a restore, a channel over
    // RESTORE_WHO_MAX_MEMBERS skips it: 352-per-member is the heaviest part of the burst.
    const owner = this.replyOwner;
    const syncAway = owner === null || owner === 'unasked' || owner === 'lurker';
    const rq = this.restoreQuiet.get(eventChannel.toLowerCase());
    const inRestore = owner === 'lurker' || (!!rq && Date.now() < rq.until);
    const whoMax = reconnectEnvInt('LURKER_RESTORE_WHO_MAX_MEMBERS', RESTORE_WHO_MAX_MEMBERS);
    if (syncAway && inRestore && ch.members.size > whoMax) {
      // Log only, not a server-buffer row: can fire per channel on a big restore.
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
  }

  private onWholist(event: Record<string, unknown>): void {
    const tHandler = Date.now();
    const eventTarget = event.target as string | undefined;
    const targetKey = eventTarget?.toLowerCase() ?? '';
    const users = (event.users as Record<string, unknown>[]) || [];

    // A user-typed /who renders to the server buffer (#342); Lurker's auto-WHO
    // and a bouncer client's (#931) do not. Before the channel lookup, so
    // /who <nick> and /who <unjoined-chan> still render.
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
      // away-notify doesn't fire on join, and existing occupants arrive via NAMES,
      // not JOIN, so this is where a DM peer sharing a channel comes back online
      // after a reconnect. Each call is gated on its prior state; at most one writes.
      if (next) {
        this.presence.markPeerEvent(u.nick as string, 'away');
      } else {
        this.presence.markPeerEvent(u.nick as string, 'online');
        this.presence.markPeerEvent(u.nick as string, 'back');
      }
      if (m.away !== next) {
        m.away = next;
        changed = true;
      }
      // WHO carries ident/host (352) for members whose join was never seen.
      if (u.ident && m.user !== (u.ident as string)) {
        m.user = u.ident as string;
        changed = true;
      }
      if (u.hostname && m.host !== (u.hostname as string)) {
        m.host = u.hostname as string;
        changed = true;
      }
      // WHOX carries the account (#646), the only source for a member who was
      // here first. A plain WHO has no such field and leaves it alone.
      const account = normalizeAccount(u.account);
      if (account !== undefined && m.account !== account) {
        m.account = account;
        changed = true;
        this.presence.syncPeerAccount(m.nick);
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
  }

  // away-notify drives other users; self comes from RPL_NOWAWAY/RPL_UNAWAY.
  private onAway(event: Record<string, unknown>): void {
    if (!event || !event.nick) return;
    this.applyMemberAway(event.nick as string, true);
    this.presence.markPeerEvent(
      event.nick as string,
      'away',
      (event.message as string | null) || null,
    );
  }

  private onBack(event: Record<string, unknown>): void {
    if (!event || !event.nick) return;
    this.applyMemberAway(event.nick as string, false);
    this.presence.markPeerEvent(event.nick as string, 'back');
  }

  // irc-framework aggregates RPL_WHOIS* into one 'whois' event at RPL_ENDOFWHOIS.
  // `error: 'not_found'` is synthesized at the 318 when nothing was filled in, not
  // at ERR_NOSUCHNICK: a 401 with no 318 after it produces no event.
  // When the profile asked (PROFILE_WHOIS), the raw lines stay out of the server
  // buffer and those irc-framework has no field for ride as `other`.
  private onWhois(event: Record<string, unknown>): void {
    if (!event || !event.nick) return;
    // Whoever asked, a DM peer's account is news (#646).
    if (!event.error) this.noteHeardAccount(event.nick as string, event.account, false);
    // A bouncer client's /whois is its own (#931).
    if (!this.replyForUser()) return;
    const otherKey = foldTargetFor(this.network.id, String(event.nick));
    // The 318 closing a `WHOIS nick nick` the server refused as too soon
    // (263): the plain form is already out, and its answer is the one shown.
    const fellBack = this.whoisFellBack.delete(otherKey);
    if (fellBack && event.error && this.replies.lineTag === PROFILE_WHOIS_REMOTE) {
      this.whoisRaw.delete(otherKey);
      return;
    }
    const other = this.whoisOther.get(otherKey);
    this.whoisOther.delete(otherKey);
    // A miss has nothing to copy: its 401 went to the server buffer.
    const raw = event.error ? undefined : this.whoisRaw.get(otherKey);
    this.whoisRaw.delete(otherKey);
    this.publishEphemeral({
      type: 'whois_result',
      whois: { ...event, ...(other ? { other } : {}), ...(raw ? { raw } : {}) },
    });
  }

  // irc-framework batches RPL_LIST every 50 rows and at RPL_LISTEND. Rows go to
  // the per-network SQLite cache; clients get progress counts and search the
  // cache. Only the user's LIST touches it, not a bouncer client's (#931).
  private onChannelListStart(): void {
    if (!this.replyForUser()) return;
    const nid = this.network.id;
    try {
      chanlistDb.clearChannels(nid);
      chanlistDb.setMeta(nid, { inProgress: true, totalCount: 0, fetchedAt: null });
    } catch (e) {
      console.warn(`[chanlist:${nid}] start failed:`, (e as Error)?.message || e);
    }
    this.publishEphemeral({ type: 'chanlist-start' });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private onChannelList(channels: any): void {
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
  }

  private onChannelListEnd(): void {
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
  }

  private onIrcError(event: Record<string, unknown>): void {
    // irc-framework maps the ERROR command and ERR_* numerics here. `error` is a
    // short tag ('irc', 'no_such_nick'); `reason` is the server's trailing text.
    const tag = (event?.error as string) || 'irc error';
    const reason = event?.reason as string | undefined;
    const eventNick = event?.nick as string | undefined;
    // The 402 that refused the profile's `WHOIS nick nick` (see raw()).
    if (this.lineWhoisFallback) return;
    // The ERROR closing the link after a quit the user asked for is no error;
    // announceOwnQuit already said "Disconnected".
    if (tag === 'irc' && this.ownQuitAnnounced) return;
    // A server ban (K/G/Z/D-line) stops auto-reconnect. A channel ban (474)
    // carries a channel, so gate on its absence. Pending, not terminal (#651):
    // 'close' promotes it, and any later server line discards it, since a line
    // after the ERROR proves the link survived (maybePromoteServerBan).
    const banChannel = event?.channel as string | undefined;
    if (!banChannel) {
      const banned = classifyServerBan(reason);
      if (banned) this.pendingServerBan = `banned by the server (${banned})`;
    }
    // A 401 for a nick just named in a channel command belongs in that channel
    // (#434); more specific than the DM fallback below, so checked first.
    // A 401 answering a bouncer client's WHOIS is that client's (#931).
    if (tag === 'no_such_nick' && !this.replyForUser()) return;
    if (tag === 'no_such_nick' && eventNick) {
      // `seq` is for the CTCP gate below: a nick-only command (/whois, /whowas) is
      // not a send, so lastUserSendAt alone cannot see it.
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
      // An outstanding /ctcp to this nick: the failure goes where the attempt was
      // announced (#821), ahead of the DM-miss route. Ephemeral like the rest of
      // the exchange; a persisted row would outlive the echo that explains it.
      const ctcpIssuer = this.ctcp.takeCtcpIssuer(eventNick, command?.seq ?? null);
      if (ctcpIssuer) {
        this.ctcp.surfaceCtcp(ctcpIssuer, `${eventNick} isn't on this network.`);
        return;
      }
    }
    const isDmMiss = tag === 'no_such_nick' && eventNick && isDmTargetName(eventNick);
    // A 401 for a nick just messaged, or with DM history, goes to that DM buffer.
    // History alone misses the first message under echo-message: there is no
    // optimistic row, and the server answers 401 instead of echoing (#817).
    // The persisted error row keeps the query across a reload.
    // recentConversationalSend, not recentUserSend or lastNickIntent: a /whois or
    // /ctcp must not open a DM buffer.
    if (
      isDmMiss &&
      (this.recentConversationalSend(eventNick as string) ||
        hasMessageForTarget(this.network.id, eventNick as string))
    ) {
      // Same sentence as the channel-routed 401 (#815) and the profile modal
      // (#818), in place of the ircd's raw reason. For a notice kept in the server
      // buffer (#1174), the raw handler's line there is the report.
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
    // An unclaimed 401 is already in the server buffer from the raw handler; an
    // 'error' row here would be a second copy and badge the server tab (#904).
    if (tag === 'no_such_nick') return;
    // Join rejections carry the channel and go there as an ephemeral toast (#260).
    // No buffer exists yet: the client opens it on channel-joined.
    const rejectChannel = event?.channel as string | undefined;
    // A join rejection ends the pending join (see pendingJoins), retried or not.
    // Only tags that can answer a JOIN: `event.channel` is also set on a 404 or
    // 482, and clearing on those drops the mark of a JOIN in flight, so a close
    // sends no PART and the echo reopens the buffer.
    if (rejectChannel && joinRejectionMessageByTag(tag)) {
      this.pendingJoins.delete(foldTargetFor(this.network.id, rejectChannel));
    }
    // ERR_NOTONCHANNEL (442): no PART echo is coming, so evict here. Otherwise the
    // stale joined entry outranks the user's closed flag and the buffer cannot
    // be closed.
    if (tag === 'not_on_channel' && rejectChannel) {
      this.evictChannel(rejectChannel);
      // Falls through to the generic server-buffer line: the eviction is silent.
    }
    // A durable rejection stops the autojoin, which would otherwise retry on every
    // reconnect with nothing on screen to cancel it. Not 471 or 405 (states of
    // the moment) nor 477 (races SASL/NickServ identification; it arrives on
    // another event). The next join echo raises autojoin again.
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
    // ERR_CANNOTSENDTOCHAN (404) / ERR_CANNOTSENDTOUSER (531): the optimistically
    // echoed message never landed, so the error goes inline in the channel or DM
    // sent to (#283).
    const sendRejectKind = sendRejectionTargetKind(tag);
    const sendRejectTarget =
      sendRejectKind === 'channel' ? rejectChannel : sendRejectKind === 'nick' ? eventNick : null;
    if (sendRejectKind && sendRejectTarget) {
      this.handleSendRejection(sendRejectTarget, reason, event);
      return;
    }
    // Command-result errors are routed off the raw line, which also logged them
    // in the server buffer (#434). One naming a channel not joined is said where
    // its command was typed (#816).
    if (isCommandResultErrorTag(tag)) {
      this.sayWhereAsked();
      return;
    }
    // ERR_MONLISTFULL is handled off the raw line, which says which nicks.
    if (tag === 'monitor_list_full') return;
    // ERR_UNKNOWNCOMMAND (421) carries the command name in event.command.
    const ctx = [eventNick, event?.channel, event?.command, event?.server]
      .filter(Boolean)
      .join(' ');
    const parts = [tag];
    if (ctx) parts.push(ctx);
    if (reason) parts.push(`— ${reason}`);
    const text = parts.join(' ');
    console.warn(`[irc:${this.network.id}] ${text}`);
    // Said where its command was typed (#816); the raw handler's line is the
    // server buffer's record, and this row would badge it.
    if (this.sayWhereAsked()) return;
    this.publish({
      type: 'error',
      target: this.serverTarget(),
      text,
      raw: event,
      // An unknown slash command is forwarded as raw IRC, so this 421 is the
      // first sign it was bad. Tagged so the client can toast where the user is.
      ...(tag === 'unknown_command' && event?.command
        ? { unknownCommand: event.command as string }
        : {}),
    });
  }

  private onTagmsg(event: Record<string, unknown>): void {
    // Replayed TAGMSG (#1283): typing is stale, and a reaction is kept only
    // from a batch this connection asked for. An unrequested replay could bring
    // back a reaction since removed: ergo's history keeps reacts, not unreacts.
    const replay = isHistoryReplayBatch(batchTypeOf(event));
    if (replay && !this.chathistory.isOurs((event.batch as { id?: string } | undefined)?.id)) {
      return;
    }
    const me = this.currentNick;
    const eventNick = event.nick as string | undefined;
    // Case-folded: under echo-message a server may relay a case variant of
    // our own nick.
    const isSelf = !!eventNick && !!me && eventNick.toLowerCase() === me.toLowerCase();
    const tags = event.tags as Record<string, string> | undefined;
    // Our own reaction is recorded from its echo; sendReaction writes nothing.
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
  }

  // IRCv3 reaction on a TAGMSG. An unreact is stored as a tombstone (#1009).
  // A reaction sent on a PRIVMSG (the spec's fallback) renders as a message.
  private handleReaction(
    event: Record<string, unknown>,
    tags: Record<string, string>,
    isSelf: boolean,
  ): void {
    // A replayed session is not new history.
    if (this.restoring) return;
    const react = tags['+draft/react'];
    const unreact = tags['+draft/unreact'];
    // The spec forbids both on one message.
    if (react !== undefined && unreact !== undefined) return;
    const value = react ?? unreact;
    if (!isValidReactionValue(value)) return;
    const parentMsgid = tags['+reply'] || tags['+draft/reply'];
    if (!parentMsgid) return;
    const nick = event.nick as string | undefined;
    const eventTarget = event.target as string | undefined;
    if (!nick || !eventTarget) return;
    // A DM is keyed by the other party: the recipient for our own echo,
    // otherwise the sender.
    const target = isChannelTarget(eventTarget)
      ? eventTarget
      : this.canonicalDmTarget(isSelf ? eventTarget : nick);
    const bufferId = resolveBufferIdByNetwork(this.network.id, target);
    if (bufferId === undefined) return;
    const parent = findReactionParent(this.network.id, bufferId, parentMsgid);
    if (!parent) return;
    const userhost = buildUserhost(event);
    const remove = unreact !== undefined;
    // Ignored senders cannot react, judged as the message it would have been.
    // An unreact always passes, so a reaction that predates the ignore can
    // still be removed.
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

  // `<nick> REDACT <target> <msgid> [:reason]` (#1013). Our own delete is
  // applied from its echo. An unknown msgid is ignored, as the spec requires.
  // A replayed REDACT applies too: deleting is idempotent.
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
    // (chat.notice_buffer, #1174): matched by msgid, and only if it is that
    // nick's.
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
    // The server-buffer mirror of a notice to a closed DM is redacted with it.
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

  // `FAIL REDACT <code> <target> [<msgid> …] :<text>`. Reported in the buffer
  // the line is in, not the server buffer (#816).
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

  /** Requests draft/channel-rename (#858) when the engine can follow it.
   *  An engine below protocol minor 9 replays the old name after a RENAME sent
   *  without a reason (ergo's form). The minor is unknown until the engine's
   *  hello, so this is called again at dial and at each re-attach (#888). */
  private wantChannelRenameCap(): boolean {
    // irc-framework copies the list to its command handler at connect() and
    // answers CAP LS from that copy, so a later change is made in both.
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
      // The engine was replaced by an older one: the next socket must not ask.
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

  /** `:who RENAME <old> <new> [:<reason>]`. The buffer keeps its id and
   *  history. ergo omits the reason; the spec sends it empty.
   *
   *  Membership is judged by the buffer, not only the live map: a rename that
   *  happened with no app attached arrives in the engine's backlog after the
   *  replay has joined the new name, and renameBuffer merges the two rows.
   *
   *  Known limit: if a closed buffer already holds the new name, the replay's
   *  JOIN is PARTed before this line arrives, and the user has to rejoin. */
  private onRenameLine(msg: { prefix?: string; nick?: string; params?: string[] } | undefined) {
    const params = msg?.params ?? [];
    const from = params[0] ?? '';
    const to = params[1] ?? '';
    // A channel name holds no space and no comma.
    if (!isChannelTarget(from) || !isChannelTarget(to) || /[\s,]/.test(to)) return;
    // A line the engine redelivers after a lost ack was already applied. A
    // second pass could merge a channel that has since taken the old name.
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
      // Neither a row nor a live entry: not ours, or a redelivered line.
      if (!row && !live) return;
      result = row ? renameBuffer(this.network.user_id, this.network.id, from, to) : undefined;
    } catch (e) {
      console.warn('[rename] channel rename failed:', (e as Error)?.message || e);
      return;
    }
    // The FiSH key belongs to the channel and moves with it (#1607).
    fishManager.rename(this.network.user_id, this.network.id, from, to);
    this.rekeyChannel(from, to);
    if (result?.renamed) {
      this.applyRuleScopeMoves(result.rulesMoved);
      // Closed everywhere: a frame would put a row back in every sidebar.
      if (result.open) this.announceBufferRenamed(result);
      // A merge absorbed the row clients held as joined (the engine replay's),
      // so the surviving buffer's state is sent again.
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
  }

  /** Not moved: maps keyed by the name as sent on the wire and answered under
   *  it (pendingJoins, pendingParts, pendingJoinKeys, a mode-list fetch in
   *  flight). */
  private rekeyChannel(from: string, to: string): void {
    const fold = (name: string) => foldTargetFor(this.network.id, name);
    const fromFolded = fold(from);
    const toFolded = fold(to);
    // Matched by each entry's name, not its key: keys are a plain lowercase,
    // which on an ascii network is not the fold (`#Ärger` sits under `#ärger`).
    let oldKey: string | undefined;
    let newTaken = false;
    for (const [key, entry] of this.channels) {
      const folded = fold(entry.name);
      if (folded === fromFolded) oldKey = key;
      else if (folded === toFolded) newTaken = true;
    }
    const ch = oldKey === undefined ? undefined : this.channels.get(oldKey);
    // An entry already under the new name means the engine's replay got here
    // first. An entry under the old name is then another channel, renamed to
    // that name later in the same backlog, and it stays.
    if (ch && oldKey !== undefined && !newTaken) {
      this.channels.delete(oldKey);
      ch.name = to;
      this.channels.set(to.toLowerCase(), ch);
      this.joinedFoldedCache = null;
    }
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
    moveKey(this.restoreQuiet, fromLower, toLower);
    moveIn(this.namesHeard, fromFolded, toFolded);
    moveKey(this.pendingBackfill, fromFolded, toFolded);
    // Outgoing typing state is dropped, not moved: its timers hold the old
    // name. The indicator others see expires on its own timeout.
    const typing = this.typingOut.get(fromFolded);
    if (typing) {
      if (typing.gapTimer) clearTimeout(typing.gapTimer);
      if (typing.forgetTimer) clearTimeout(typing.forgetTimer);
      this.typingOut.delete(fromFolded);
    }
  }

  /** Rule scopes followed a buffer to its new name (#719). Highlight rules
   *  announce themselves on invalidate; wsHub owns the ignore-lists frame. */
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

  /** `FAIL RENAME <code> [<old> <new>] :<text>`. Reported in the channel when
   *  joined, as a refused kick is (#434), otherwise in the server buffer. */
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

  private static metadataHost(conn: IrcConnection): MetadataHost {
    return {
      get network() {
        return conn.network;
      },
      get client() {
        return conn.client;
      },
      get state() {
        return conn.state;
      },
      get disposed() {
        return conn.disposed;
      },
      get currentNick() {
        return conn.currentNick;
      },
      get channels() {
        return conn.channels;
      },
      get monitor() {
        return conn.monitor;
      },
      get replies() {
        return conn.replies;
      },
      get replyOwner() {
        return conn.replyOwner;
      },
      get sawRegistered() {
        return conn.sawRegistered;
      },
      publish: (event) => conn.publish(event),
      publishEphemeral: (event) => conn.publishEphemeral(event),
      serverTarget: () => conn.serverTarget(),
      inSharedChannel: (nick) => conn.inSharedChannel(nick),
      channelState: (name) => conn.channelState(name),
      replyForUser: () => conn.replyForUser(),
      isSelfNick: (nick) => conn.isSelfNick(nick),
      isTrackedPeer: (lower) => conn.presence.isTracked(lower),
    };
  }

  metadataLimits(): MetadataLimits | null {
    return this.metadata.metadataLimits();
  }

  addMetadataKeys(keys: string[], holder: object): { accepted: string[]; refused: string[] } {
    return this.metadata.addMetadataKeys(keys, holder);
  }

  removeMetadataKeys(keys: string[], holder: object): void {
    this.metadata.removeMetadataKeys(keys, holder);
  }

  releaseMetadataHolder(holder: object): void {
    this.metadata.releaseMetadataHolder(holder);
  }

  userMetadataRecord(nick: string): MetadataRecord | null {
    return this.metadata.userMetadataRecord(nick);
  }

  canSetOwnMetadata(): boolean {
    return this.metadata.canSetOwnMetadata();
  }

  ownMetadataOnServer(): Record<string, string> | null {
    return this.metadata.ownMetadataOnServer();
  }

  ownMetadataRefusal(): string | null {
    return this.metadata.ownMetadataRefusal();
  }

  reconcileOwnMetadata(asker: 'user' | 'lurker' = 'lurker'): void {
    this.metadata.reconcileOwnMetadata(asker);
  }

  pruneAbsentMetadata(): void {
    this.metadata.pruneAbsentMetadata();
  }

  flushMetadataCache(): void {
    this.metadata.flushMetadataCache();
  }

  private inSharedChannel(nick: string): boolean {
    const lower = nick.toLowerCase();
    for (const ch of this.channels.values()) if (ch.members.has(lower)) return true;
    return false;
  }

  private static presenceHost(conn: IrcConnection): PresenceHost {
    return {
      get network() {
        return conn.network;
      },
      get client() {
        return conn.client;
      },
      get state() {
        return conn.state;
      },
      get disposed() {
        return conn.disposed;
      },
      get restoring() {
        return conn.restoring;
      },
      get currentNick() {
        return conn.currentNick;
      },
      get regainNick() {
        return conn.regainNick;
      },
      get channels() {
        return conn.channels;
      },
      get heardAccounts() {
        return conn.heardAccounts;
      },
      get monitor() {
        return conn.monitor;
      },
      get useMonitor() {
        return conn.useMonitor;
      },
      get monitorLimit() {
        return conn.monitorLimit;
      },
      get isupportComplete() {
        return conn.isupportComplete;
      },
      get metadata() {
        return conn.metadata;
      },
      publish: (event) => conn.publish(event),
      publishEphemeral: (event) => conn.publishEphemeral(event),
      serverTarget: () => conn.serverTarget(),
      statusTarget: (target) => conn.statusTarget(target),
      inSharedChannel: (nick) => conn.inSharedChannel(nick),
      logNet: (text, level) => conn.logNet(text, level),
      withPriority: (priority, fn) => conn.withPriority(priority, fn),
      noteSeenOnline: (nick) => conn.noteSeenOnline(nick),
      forgetAccepted: (nick) => conn.forgetAccepted(nick),
    };
  }

  eligiblePeer(nick: string | undefined | null): string | null {
    return this.presence.eligiblePeer(nick);
  }

  markPeerEvent(nick: string, state: PeerState, awayMessage: string | null = null): void {
    this.presence.markPeerEvent(nick, state, awayMessage);
  }

  markAllPeersOffline(): void {
    this.presence.markAllPeersOffline();
  }

  syncMonitor(): MonitorSync | null {
    return this.presence.syncMonitor();
  }

  sweepUntrackedPresenceRows(): void {
    this.presence.sweepUntrackedPresenceRows();
  }

  trackDmPeer(nick: string | undefined | null): boolean {
    return this.presence.trackDmPeer(nick);
  }

  untrackDmPeer(nick: string | undefined | null): void {
    this.presence.untrackDmPeer(nick);
  }

  probePresence(nick: string | undefined | null): void {
    this.presence.probePresence(nick);
  }

  // `absentMeansOut`: no account means logged out. True of a line under
  // account-tag, never of a WHOIS, which many networks answer without a 330.
  private noteHeardAccount(nick: string, raw: unknown, absentMeansOut: boolean): void {
    const lower = nick.toLowerCase();
    if (!this.presence.isTracked(lower)) return;
    const account = raw === undefined || raw === '' ? null : normalizeAccount(raw);
    if (typeof account === 'string') this.heardAccounts.set(lower, account);
    else if (absentMeansOut) this.heardAccounts.delete(lower);
    this.presence.syncPeerAccount(nick);
  }

  // A CASEMAPPING token from a raw 005 line (#707), so a declaration and never
  // irc-framework's default. No latch: a later line of the burst may correct
  // an earlier token. Unknown values store nothing.
  // The refold stores the mapping and rewrites the registry in one
  // transaction, so a failed refold is retried on the next 005.
  private adoptDeclaredCasemapping(rawValue: string): void {
    const declared = normalizeCasemapping(rawValue);
    if (!declared) return;
    try {
      const stored = networkCasemapping(this.network.id);
      if (stored === declared) return;
      // Synchronous and bounded: each merge moves one chunk of the absorbed
      // row's history; the background drain takes the rest (#1307).
      const startedAt = Date.now();
      const merges = refoldNetworkBuffers(this.network.user_id, this.network.id, declared);
      this.logNet(
        `CASEMAPPING ${declared}${stored ? ` (was ${stored})` : ''}` +
          (merges.length
            ? `; merged ${merges.length} case-colliding buffer${merges.length === 1 ? '' : 's'}`
            : '') +
          ` (refold ${Date.now() - startedAt}ms)`,
      );
      // Before the merge frames: a client folds the names in them by the new
      // rule.
      this.publishEphemeral({
        type: 'casemapping',
        target: this.serverTarget(),
        casemapping: declared,
      });
      for (const m of merges) {
        this.applyRuleScopeMoves(m.rulesMoved);
        // A closed survivor is not announced: a merged frame would make
        // clients materialize a sidebar row for a closed conversation.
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
        // The presence seed ran at 001 against pre-refold rows, so the
        // absorbed spelling holds a MONITOR slot for a row that no longer
        // exists. A closed survivor gets no watch. Both trackers refcount.
        // Per-target maps are left alone: they key by the wire name, which a
        // refold does not change.
        if (kindForTarget(m.absorbedTarget) === 'dm') {
          this.presence.untrackDmPeer(m.absorbedTarget);
          if (m.survivorOpen) this.presence.trackDmPeer(m.survivorTarget);
        }
      }
      this.joinedFoldedCache = null;
    } catch (e) {
      console.warn('[casemapping] capture/refold failed:', (e as Error)?.message || e);
    }
  }

  /** `to` is always the surviving buffer's final name. Clients identify the
   *  absorbed side by `mergedFromBufferId`, never by from/to (docs §9.7). */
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

  // weechat/irssi parity (#695): a DM buffer follows the person through a
  // /nick, with no setting. Closed DMs rename too and stay closed. The "is now
  // known as" row is published after the rename so it lands under the new name.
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
      // Per-target state is keyed by the folded target and follows the buffer.
      // The outstanding-CTCP queue keys on the nick as addressed and re-keys
      // from the 'nick' handler instead (rekeyCtcpOutstanding).
      if (this.unsendableTargets.delete(oldLower)) this.unsendableTargets.add(newLower);
      const lastSend = this.lastUserSendAt.get(oldLower);
      if (lastSend !== undefined) {
        this.lastUserSendAt.delete(oldLower);
        this.lastUserSendAt.set(newLower, lastSend);
      }
      // lastNickIntent is not re-keyed: it is keyed by the nick as addressed
      // on the wire, which is the nick a 401 names.
      // Untrack first so the shared-watch refcount can't strand the old nick.
      this.presence.untrackDmPeer(oldNick);
      this.presence.trackDmPeer(newNick);
    }
    // Before the announcement: wsHub re-serves the DM's counts on it, and a
    // mute that followed the buffer must be in the compiled set by then.
    this.applyRuleScopeMoves(result.rulesMoved);
    // A closed DM renames silently: clients hold no state for it, and a
    // merged frame would make them materialize a sidebar row for it.
    if (result.open) this.announceBufferRenamed(result);
    this.publish({
      type: 'nick',
      target: result.to,
      nick: oldNick,
      newNick,
      userhost,
      time,
    });
  }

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

  /** Cancels the reconnect rejoin for a channel the server durably refuses
   *  (#868). Acts only on a row that is already autojoin: a refused manual
   *  /join persisted nothing. Leaves the buffer's open state and history. */
  private stopAutojoining(name: string, tag: string): void {
    // A 473/474 before RPL_LOGGEDIN may only mean services have not caught up:
    // account-based access (+I $a:, +e $a:) matches once identified, and
    // connect_commands and the autojoin batch fire in the same tick.
    if (!this.identifiedToServices && this.awaitingIdentification()) {
      // Kept for the login, where an account is what grants access (#917). No
      // login mends a wrong key.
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
    // +k needs a key in the retry: a bare /join repeats the JOIN that just
    // failed.
    const retry = tag === 'bad_channel_key' ? `/join ${canonical} <key>` : `/join ${canonical}`;
    this.publish({
      type: 'notice',
      target: this.serverTarget(),
      nick: 'lurker',
      notable: false,
      text: `Stopped auto-joining ${canonical} because ${why}. Use ${retry} to try again.`,
    });
  }

  /** Whether this connection is configured to identify to services but is
   *  not yet confirmed. connect_commands is a general script, so it counts
   *  only when it holds identification vocabulary. A false positive costs a
   *  channel that keeps retrying; a false negative unsubscribes mid-race. */
  private awaitingIdentification(): boolean {
    // sasl_password too: connect() attempts SASL whenever a password is set,
    // falling back to the nick as authcid. A server may answer SASL with 903
    // and no 900, and identifiedToServices is set by 900 alone.
    if (this.network.sasl_account || this.network.sasl_password) return true;
    // CertFP: SASL EXTERNAL leaves sasl_account empty, and NickServ may
    // recognise the fingerprint with no account field (#459).
    if (this.network.client_cert) return true;
    const commands = this.network.connect_commands;
    return !!commands && SERVICES_IDENTIFY_HINT.test(commands);
  }

  // Forgets a channel the server says is not joined, outside the PART echo: a
  // forward (470) or a refused part (442). The DB write is not gated on
  // this.channels: a stale autojoin row can outlive the in-memory entry.
  // `forget` (470): with history the buffer stays and loses autojoin and key;
  // without, the row is deleted. Writes are update-or-delete only.
  private evictChannel(name: string, { forget = false }: { forget?: boolean } = {}): void {
    const canonical = canonicalChannelTarget(name, this.channels) ?? name;
    this.deleteChannel(name.toLowerCase());
    let favoritesChanged = false;
    let categoriesChanged = false;
    let numbersChanged = false;
    try {
      if (forget && !hasMessageForTarget(this.network.id, canonical)) {
        // Unfavorite before the delete: the FK cascade would skip the renumber
        // and leave clients a ghost favorites entry.
        favoritesChanged = unfavoriteBuffer(this.network.user_id, this.network.id, canonical);
        // A category row cascades cleanly, but clients still hold it (#1531).
        categoriesChanged = uncategorizeBuffer(this.network.user_id, this.network.id, canonical);
        // So is its number (#1734).
        numbersChanged = clearBufferNumberByName(this.network.user_id, this.network.id, canonical);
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
      ...(numbersChanged ? { numbersChanged: true } : {}),
    });
  }

  /** Whether `name` is a joined channel under the network's CASEMAPPING
   *  (#707). The channels map is keyed by the legacy-lowercased wire name, so
   *  a raw `.has(x.toLowerCase())` misses fold variants and over-folds Unicode
   *  on an ascii network. The folded index is cached for per-buffer loops. */
  isChannelJoined(name: string): boolean {
    if (!this.joinedFoldedCache) {
      const set = new Set<string>();
      for (const ch of this.channels.values()) set.add(foldTargetFor(this.network.id, ch.name));
      this.joinedFoldedCache = set;
    }
    return this.joinedFoldedCache.has(foldTargetFor(this.network.id, name));
  }

  /** Whether `name` is joined or about to be: membership, plus a JOIN whose
   *  echo has not landed, minus a PART whose echo has not landed. For deciding
   *  whether a close owes a PART; a second PART draws a 442 (#967).
   *  `restoring` is excluded: the replayed self-JOIN itself PARTs a channel
   *  whose row is closed or autojoin=0. */
  mayBeJoined(name: string): boolean {
    const folded = foldTargetFor(this.network.id, name);
    if (this.pendingParts.has(folded)) return false;
    return this.isChannelJoined(name) || this.pendingJoins.has(folded);
  }

  /** If a JOIN for `name` is unanswered, has its echo send the PART and
   *  returns true. False means the caller's own PART is owed. */
  cancelPendingJoin(name: string, reason?: string): boolean {
    const folded = foldTargetFor(this.network.id, name);
    if (!this.pendingJoins.has(folded)) return false;
    this.cancelledJoins.set(folded, reason);
    return true;
  }

  /** A PART sent for `name` is unanswered. Until its echo the channel
   *  still delivers lines, which must not reopen a closed buffer. */
  isLeaving(name: string): boolean {
    return this.pendingParts.has(foldTargetFor(this.network.id, name));
  }

  /** The live ChannelState for `name`, by the same fold as isChannelJoined
   *  (#707). A scan: joined channels are few and callers are one-shot. */
  channelState(name: string): ChannelState | undefined {
    const folded = foldTargetFor(this.network.id, name);
    for (const ch of this.channels.values()) {
      if (foldTargetFor(this.network.id, ch.name) === folded) return ch;
    }
    return undefined;
  }

  // setChannel and deleteChannel invalidate joinedFoldedCache along with the
  // channels-map write.
  private setChannel(key: string, ch: ChannelState): void {
    this.channels.set(key, ch);
    this.joinedFoldedCache = null;
  }

  private deleteChannel(key: string, partEcho = false): boolean {
    const folded = foldTargetFor(this.network.id, key);
    // Unconditional: the mark must go even with no entry to delete, or a PART
    // for a channel already left would leave one behind.
    const ownPart = this.pendingParts.delete(folded);
    // Lines queued for the channel would bounce, so they are withdrawn (#1322;
    // irssi does the same). Not at the echo of a PART sent here, nor with a JOIN
    // in flight: those lines went before the PART or wait behind the JOIN.
    if (!(partEcho && ownPart) && !this.pendingJoins.has(folded)) {
      this.withdrawQueued('no longer in the channel', key);
    }
    // Fold-aware (#707): callers pass a `.toLowerCase()` of the server's
    // spelling, while the map is keyed by the name joined under. Missing a fold
    // variant leaves stale membership and a second PART (#967).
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
      this.metadata.sweepUserMetadata();
      // A DM peer's account, where that room was its source (#646).
      this.presence.syncAllPeerAccounts();
    }
    return deleted;
  }

  // The joined set belongs to one socket and dies with it (#908); otherwise a
  // channel whose rejoin was refused reads as joined. autojoin is untouched:
  // the reconnect's rejoin reads it.
  private forgetJoinedChannels(): void {
    // No echo comes for a JOIN sent on a dead socket; a leftover key would be
    // taken by the next echo for that name and stored as the channel's key.
    // Cleared even with no channels joined.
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
    this.metadata.markAllMetadataAbsent();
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

  /** Marks a JOIN put on the wire, for every channel in a comma list. A JOIN
   *  supersedes a PART in flight and is tracked even though the map still says
   *  joined. Otherwise only an unjoined channel is tracked: a JOIN for a
   *  joined one gets no echo, so its mark would never clear (#967). */
  private noteJoinSent(channelList: string): void {
    for (const one of channelList.split(',')) {
      if (!one) continue;
      const folded = foldTargetFor(this.network.id, one);
      const supersededPart = this.pendingParts.delete(folded);
      // A new JOIN takes back a close that cancelled the previous one.
      this.cancelledJoins.delete(folded);
      if (supersededPart || !this.isChannelJoined(one)) this.pendingJoins.add(folded);
    }
  }

  /** Marks a PART as sent for each channel in a comma list. Also clears the
   *  pending join: an unanswered JOIN's mark would make the next close PART
   *  again. */
  private notePartSent(channelList: string): void {
    for (const one of channelList.split(',')) {
      if (!one) continue;
      const folded = foldTargetFor(this.network.id, one);
      this.pendingJoins.delete(folded);
      this.pendingParts.add(folded);
    }
  }

  /** The same marks for a JOIN or PART sent as a raw line: `/quote` and `/raw`
   *  bypass part() and join(). */
  private noteRawMembership(line: string): void {
    // Skips an IRCv3 tag block and a `:prefix` before the verb.
    const parsed = /^\s*(?:@\S+\s+)?(?::\S+\s+)?(JOIN|PART)\s+(\S+)/i.exec(line);
    if (!parsed) return;
    const targets = parsed[2];
    if (parsed[1].toUpperCase() === 'PART') return this.notePartSent(targets);
    // `JOIN 0` parts every channel (RFC 2812 3.2.1).
    if (targets === '0') {
      for (const ch of this.channels.values()) this.notePartSent(ch.name);
      // Channels whose JOIN is in flight are not in the map yet. Moved, not
      // dropped, so the mark holds once their JOIN echo lands.
      for (const folded of this.pendingJoins) this.pendingParts.add(folded);
      this.pendingJoins.clear();
      return;
    }
    this.noteJoinSent(targets);
  }

  stashJoinKey(channel: string, key: string): void {
    this.pendingJoinKeys.set(channel.toLowerCase(), key);
  }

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

  private publishTopic(ch: ChannelState): void {
    this.publishEphemeral({
      type: 'channel-topic',
      target: ch.name,
      topic: ch.topic,
      setBy: ch.topicSetBy,
      setAt: ch.topicSetAt,
    });
  }

  /** Two requests for the same list while one is in flight share it. */
  fetchModeList(channel: string, letter: string): Promise<ModeListResult> {
    // The router tracks `MODE <target> +b` only for a channel target; for
    // anything else nothing answers and the promise never settles.
    if (!isChannelTarget(channel)) return Promise.resolve({ ok: false, error: 'not-a-channel' });
    if (!this.modeSpec().list.includes(letter)) {
      return Promise.resolve({ ok: false, error: 'not-a-list-mode' });
    }
    // Lists whose numerics the router does not know (InspIRCd's +g, +w) would
    // go out untracked.
    const numerics = listModeNumerics(letter);
    if (!numerics) return Promise.resolve({ ok: false, error: 'unsupported-list-mode' });
    if (this.state !== 'connected') return Promise.resolve({ ok: false, error: 'not-connected' });
    const name = this.channelState(channel)?.name ?? channel;
    const key = `${foldTargetFor(this.network.id, name)} ${letter}`;
    const inFlight = this.modeListFetches.get(key);
    if (inFlight) return inFlight;
    let resolve!: (result: ModeListResult) => void;
    const promise = new Promise<ModeListResult>((r) => (resolve = r));
    // Set before the send: a query that cannot go out is aborted
    // synchronously, and its settle must find this entry.
    this.modeListFetches.set(key, promise);
    const collector = new ModeListCollector(numerics, (result) => {
      if (this.modeListFetches.get(key) === promise) this.modeListFetches.delete(key);
      resolve(result);
    });
    this.raw(`MODE ${name} +${letter}`, collector);
    return promise;
  }

  /** Channel-mode vocabulary from ISUPPORT (#727). */
  modeSpec(): ModeSpec {
    return parseModeSpec(this.client.network?.options);
  }

  // Null until the registration burst ends: before then modeSpec() is the RFC
  // defaults or a half-read 005.
  clientModeSpec(): ModeSpec | null {
    return this.isupportComplete ? this.modeSpec() : null;
  }

  // irc-framework fires 'server options' once per 005 line, so most calls
  // change nothing.
  private publishModeSpecIfChanged(): void {
    const spec = this.clientModeSpec();
    if (!spec) return;
    const json = JSON.stringify(spec);
    if (json === this.publishedModeSpec) return;
    this.publishedModeSpec = json;
    this.publishEphemeral({ type: 'mode-spec', target: this.serverTarget(), modeSpec: spec });
  }

  // `canReact` means both reaction directions, for clients that predate the
  // add/remove split (#1101). All false until the registration burst ends:
  // CLIENTTAGDENY rides a 005 that follows the 001.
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
      // Only that the cap was negotiated (#1013); the network may still
      // refuse a given line with a FAIL.
      canRedact: known && this.supportsRedaction(),
    };
  }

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

  // CHANMODES group A: modes with a mask param (bans, exceptions, quiets),
  // not shown in the status bar. A declared empty group A stays empty.
  private listModes(): Set<string> {
    return new Set(this.modeSpec().list);
  }

  // From ISUPPORT PREFIX, not a fixed q/a/o/h/v set: on solanum +q is a quiet
  // list mode, not an owner prefix. A declared empty PREFIX stays empty.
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

  // Lines waiting in the outbound queue (#1149). The queue reports empty only
  // after staying empty 2 s (EMPTY_HOLD_MS).
  publishSendQueue(waiting: number): void {
    this.sendQueueWaiting = waiting;
    this.publish({
      type: 'send-queue',
      target: this.serverTarget(),
      waiting,
    });
  }

  // The user's line to NickServ carried a password (#1412): held until the
  // network says whether it worked. `where` is the buffer it was typed in,
  // else the one the line went to.
  private noteLoginAttempt(login: ServicesLogin | null, where?: string): void {
    if (!login) return;
    this.loginAttempt = { ...login, where: where || this.serverTarget(), at: Date.now() };
  }

  // A NICK for the nick already held draws no reply, and marks it as the one
  // to stay on. Any other waits for the network to grant it.
  private noteNickAsked(nick: string | null, typed: boolean): void {
    if (!nick) return;
    // Typed only: an attached IRC client naming the nick it was just told it
    // has is not a choice.
    if (nick !== this.currentNick || !typed) {
      this.nickAsked.add(foldTargetFor(this.network.id, nick));
      return;
    }
    if (this.regainNick) {
      this.regainNick = null;
      this.pendingRegainSetup = false;
      this.presence.syncMonitor();
    }
    this.saveNick(nick);
  }

  private keepAskedNick(nick: string): void {
    if (this.nickAsked.delete(foldTargetFor(this.network.id, nick))) this.saveNick(nick);
  }

  // Saved so the next connect asks for it (#1418). Compared against the row:
  // `this.network` is this connection's copy and may be stale.
  private saveNick(nick: string): void {
    const { id, user_id: userId } = this.network;
    try {
      const saved = getNetwork(id, userId);
      if (!saved || saved.nick === nick) return;
      const fields: { nick: string; sasl_account?: string } = { nick };
      // A login with no account logs in as the nick; name the old nick as the
      // account before the nick changes.
      if (saved.sasl_password && !saved.sasl_account) fields.sasl_account = saved.nick;
      if (!updateNetwork(id, userId, fields)) return;
      Object.assign(this.network, fields);
    } catch (e) {
      console.warn(`[network ${id}] nick not saved:`, (e as Error)?.message || e);
      return;
    }
    this.onNetworkSaved();
  }

  // Login state is per socket.
  private forgetLogin(): void {
    this.nickAsked.clear();
    this.loginAttempt = null;
    this.loginOffer = null;
    this.loggedInOnSocket = false;
    // Left set, a rejoin refused before the next socket's login would be
    // taken as durable and not kept for a retry (#917).
    this.identifiedToServices = false;
    this.registeredByMode = false;
    this.joinsAwaitingLogin.clear();
    this.loginRejoined.clear();
  }

  // An autojoin channel refused before login is held for the login (#917).
  // Only channels not joined: a 477 also refuses a line to a joined channel.
  // Held whatever the settings say: PASS or a typed NickServ line logs in too.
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
      // Kept for the next login confirmation.
      return;
    }
    const waiting = this.joinsAwaitingLogin;
    this.joinsAwaitingLogin = new Map();
    const rejoin: Array<{ name: string; key: string | null }> = [];
    for (const [folded, name] of waiting) {
      // Joined or joining since, or no longer autojoin.
      if (this.mayBeJoined(name) || !keys.has(folded)) continue;
      this.loginRejoined.add(folded);
      rejoin.push({ name, key: keys.get(folded) ?? null });
    }
    if (rejoin.length === 0) return;
    // Batched: one JOIN per channel floods a network that counts lines.
    for (const op of planChannelRejoins(rejoin)) this.join(op.channels, op.keys, 'high');
    this.publish({
      type: 'notice',
      target: this.serverTarget(),
      nick: 'lurker',
      notable: false,
      text: `Logged in: joining ${rejoin.map((c) => c.name).join(', ')} again.`,
    });
  }

  // On a 900 or an ACCOUNT of our own. A network may send both; the second
  // finds no attempt left.
  private loginConfirmed(account: string): void {
    // Account-based channel access (+I/+e $a:) only matches once identified,
    // so a join rejection before this point is not durable.
    this.identifiedToServices = true;
    // What +R/+M channels were waiting on (#283).
    this.unsendableTargets.clear();
    const already = this.loggedInOnSocket;
    this.loggedInOnSocket = true;
    this.rejoinAfterLogin();
    this.offerLoginSave(account, already);
  }

  // Offers to save a password given by hand. Replaces a saved one only if it
  // differs and did not log this socket in (`already`): after a saved login,
  // a hand login is a second account's. Never with a client
  // certificate: a saved password would switch the mechanism to PLAIN. Read
  // from the row: `this.network` is this connection's copy and may be stale.
  private offerLoginSave(account: string, already: boolean): void {
    const attempt = this.loginAttempt;
    this.loginAttempt = null;
    if (!attempt) return;
    // An IDENTIFY is answered at once; one this old was refused and the login
    // came another way. A REGISTER may wait on an email.
    if (!attempt.registering && Date.now() - attempt.at > LOGIN_ANSWER_MS) return;
    // The saved login is only used for SASL.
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

  // Goes to `where` if that buffer is open (a notice does not reopen a closed
  // one), else to the server buffer.
  private sayAboutLogin(where: string | undefined, text: string): void {
    const { id, user_id: userId } = this.network;
    const open = !!where && getBufferState(userId, id, where) === 'open';
    this.publish({
      type: 'notice',
      target: open ? where : this.serverTarget(),
      nick: 'lurker',
      notable: false, // status line, not counted as unread (#470)
      text,
    });
  }

  // Also updates this connection's copy, which its reconnects read. False
  // when nothing was on offer.
  saveLoginOffer(where?: string): boolean {
    const offer = this.loginOffer;
    const fields = offer && { sasl_account: offer.account, sasl_password: offer.password };
    if (!fields || !updateNetwork(this.network.id, this.network.user_id, fields)) {
      const { id, user_id: userId } = this.network;
      // Only an open buffer: the client creates a buffer for any target it is
      // sent a line for.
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

  // The PING carries a `lurker-lag-<sent>` token so the PONG handler can tell
  // it from PONGs to unrelated PINGs.
  startLagPinger(): void {
    this.stopLagPinger();
    const sendOne = () => {
      if (this.disposed || this.state !== 'connected') return;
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
    // The attempt counter is not reset here, only on 'registered', so backoff
    // keeps growing across failed retries.
    this.clearReconnectTimer();
    this.intentionalDisconnect = false;
    this.terminalDisconnect = null;
    this.pendingSaslFailure = null;
    this.pendingServerBan = null;
    const { sasl_password, sasl_account, nick } = this.network;
    const account = sasl_password
      ? { account: sasl_account || nick, password: sasl_password }
      : undefined;
    // CertFP (#459): an attached certificate is always presented. The password
    // decides the SASL mechanism: PLAIN with one, EXTERNAL (no account name)
    // without.
    const blocked = this.proxyBlockedReason() ?? this.clientCertBlockedReason();
    if (blocked) {
      // No fallback dial: without the certificate the user arrives as a
      // different identity, and EXTERNAL fails with a misleading SASL error.
      const text = `Not connecting: ${blocked}.`;
      this.publish({ type: 'error', target: this.serverTarget(), text });
      // 'error' marks the system buffer unread, since nothing retries (#1036).
      this.logNet(`Connect blocked: ${blocked}`, 'error');
      this.setState('disconnected', { error: text });
      // No socket opened, so no 'close' schedules a retry. Dropped so the
      // manager does not keep a connection that startNetwork would treat as
      // existing and /connect would no-op on (#616).
      this.onNeedsRebuild?.();
      return;
    }
    const clientCert = this.clientCertificate();
    const saslMechanism = clientCert && !sasl_password ? ('EXTERNAL' as const) : undefined;
    // In engine mode the notice waits for the engine to say it is dialing
    // (see onEnginePhase).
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
      // Lurker owns reconnects (scheduleReconnectIfWarranted). max_retries: 0
      // would not disable irc-framework's: it coerces 0 back to 3.
      auto_reconnect: false,
      // Silent for 5 minutes is dead, as in irssi and WeeChat (#1146). With no
      // TCP keepalive this is the only dead-link and stalled-registration bound.
      // It PINGs and waits 30 s first, so an event-loop stall is survivable (#1074).
      ping_timeout: ircPingTiming.timeoutS,
      ping_interval: ircPingTiming.intervalS,
      // Our own handler owns CTCP VERSION (#263). Must be in the connect() dict:
      // connect() overwrites client.options, so a constructor value is lost.
      version: false,
      // SASL-cloaked vhost changes (Libera) arrive as CHGHOST events. Same
      // connect()-dict rule as `version`.
      enable_chghost: true,
      // echo-message (#450): the echo becomes the persisted self row (see
      // echoActive). Only requested where the server advertises it.
      enable_echomessage: true,
      // Binds to LURKER_OUTGOING_ADDR when set, so the network's RFC 1413
      // callback reaches the built-in identd.
      outgoing_addr: outgoingAddr(),
      // Proxy (#303). Spread before engineConnectOptions: in engine mode the
      // engine dials, so its transport must win.
      ...this.proxyConnectOptions(),
      ...this.engineConnectOptions(),
    });
  }

  /** Why this network's proxy cannot be used, or null. Never falls back to a
   *  direct dial, which would silently expose the address the user is hiding.
   *  Checked on every connect: archive import writes the columns unvalidated. */
  private proxyBlockedReason(): string | null {
    const proxy = networkProxy(this.network);
    if (!proxy) return null;
    if (isProxyProblem(proxy)) {
      return `this network's proxy is unusable (${proxy.error})`;
    }
    // Checked on connect too, so a lockdown closes connections that already exist.
    if (!mayUseProxy(this.network.user_id)) {
      return 'this server does not allow connecting through a proxy of your own';
    }
    // An engine below protocol minor 5 ignores the proxy and dials direct. Its
    // minor is unknown before hello; the transport checks again at frame build.
    const link = EngineLink.shared();
    if (engineConfigured() && link.engineMinor !== null && !link.supportsProxy()) {
      return 'the IRC engine this deployment connects through cannot route a connection via a proxy — update the engine, or remove the proxy';
    }
    return null;
  }

  /** Valid only after proxyBlockedReason() has passed. */
  private proxyConfig(): ProxyConfig | undefined {
    const proxy = networkProxy(this.network);
    return proxy && !isProxyProblem(proxy) ? proxy : undefined;
  }

  private static dccHost(conn: IrcConnection): DccHost {
    return {
      get network() {
        return conn.network;
      },
      get client() {
        return conn.client;
      },
      get state() {
        return conn.state;
      },
      get disposed() {
        return conn.disposed;
      },
      get currentNick() {
        return conn.currentNick;
      },
      get engineSocketAlive() {
        return conn.engineSocketAlive;
      },
      onUserFrame: (frame) => conn.onUserFrame(frame),
      pumpXdcc: () => conn.pumpXdcc(),
      publish: (event) => conn.publish(event),
      publishEphemeral: (event) => conn.publishEphemeral(event),
      serverTarget: () => conn.serverTarget(),
      trackDmPeer: (nick) => conn.trackDmPeer(nick),
      proxyConfig: () => conn.proxyConfig(),
      holdSend: (target, kind, text, row, sentTo) => conn.holdSend(target, kind, text, row, sentTo),
      reportNotSent: (target, text, why) => conn.reportNotSent(target, text, why),
      writeLine: (command, target, text, tags, opts) =>
        conn.writeLine(command, target, text, tags, opts),
      isSelfNick: (nick) => conn.isSelfNick(nick),
      ctcpPeerKey: (event) => conn.ctcp.ctcpPeerKey(event),
      surfaceCtcp: (target, text) => conn.ctcp.surfaceCtcp(target, text),
      routeCtcpStatus: (event, text) => conn.ctcp.routeCtcpStatus(event, text),
      writeCtcp: (target, type, payload, opts) => conn.ctcp.writeCtcp(target, type, payload, opts),
      echoActive: () => conn.echoActive(),
      noteUserSend: (target, conversational, shownIn) =>
        conn.noteUserSend(target, conversational, shownIn),
    };
  }

  queueXdcc(bot: string, packs: readonly number[]): number[] {
    return this.dcc.queueXdcc(bot, packs);
  }

  unqueueXdcc(bot: string, packs: readonly number[] | null): number {
    return this.dcc.unqueueXdcc(bot, packs);
  }

  retryXdcc(row: DccTransferRow): number | null {
    return this.dcc.retryXdcc(row);
  }

  pumpXdccQueue(): void {
    this.dcc.pumpXdccQueue();
  }

  acceptPendingDcc(row: DccTransferRow): void {
    this.dcc.acceptPendingDcc(row);
  }

  rejectDcc(transferId: number): void {
    this.dcc.rejectDcc(transferId);
  }

  cancelDcc(transferId: number): void {
    this.dcc.cancelDcc(transferId);
  }

  offerDccSend(
    file: { id: number; path: string; name: string; size: number },
    nick: string,
    opts: { passive?: boolean; secure?: boolean } = {},
  ): { transferId: number } | { status: number; error: string } {
    return this.dcc.offerDccSend(file, nick, opts);
  }

  hasDccChat(nick: string): boolean {
    return this.dcc.hasDccChat(nick);
  }

  liveDccChatPeers(): string[] {
    return this.dcc.liveDccChatPeers();
  }

  liveSecureDccChatPeers(): string[] {
    return this.dcc.liveSecureDccChatPeers();
  }

  offerDccChat(nick: string, opts: { passive?: boolean; secure?: boolean } = {}): void {
    this.dcc.offerDccChat(nick, opts);
  }

  dccChatSend(nick: string, text: string, opts: { action?: boolean } = {}): boolean {
    return this.dcc.dccChatSend(nick, text, opts);
  }

  closeDccChat(nick: string): boolean {
    return this.dcc.closeDccChat(nick);
  }

  closeAllDccChats(reason: string): void {
    this.dcc.closeAllDccChats(reason);
  }

  pendingDccChatOffers(): string[] {
    return this.dcc.pendingDccChatOffers();
  }

  /** Why the attached CertFP pair cannot be presented, or null. Checked on
   *  every connect: archive import writes the columns unvalidated, and an
   *  unparseable key throws synchronously out of client.connect(). */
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
      // An engine below protocol minor 2 ignores the certificate, so SASL
      // EXTERNAL would run over a socket that presented nothing. Its minor is
      // unknown before hello; the transport checks again at frame build.
      return 'the IRC engine this deployment connects through cannot present a client certificate — update the engine, or remove the certificate';
    }
    return null;
  }

  /** Valid only after clientCertBlockedReason() has passed. */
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
      notable: false, // status line, not counted as unread (#470)
      text: `Connecting to ${this.network.host}:${this.network.port}${proto}…`,
    };
    // Reconnect attempts are not persisted: a long outage would write a row per retry.
    if (this.reconnectAttempt > 0) this.publishEphemeral(connectingNotice);
    else this.publish(connectingNotice);
  }

  /** The proxy goes out in both modes (#303). In engine mode the engine dials
   *  through it and engineConnectOptions sets the transport. */
  private proxyConnectOptions(): Partial<ConnectOptions> {
    const proxy = this.proxyConfig();
    if (!proxy) return {};
    if (engineConfigured()) return { proxy };
    return { transport: ProxyTransport as unknown as ConnectOptions['transport'], proxy };
  }

  // The ident rides along because identd is answered where the socket is, and
  // it comes from the account (#643), which the engine never sees.
  private engineConnectOptions(): Partial<ConnectOptions> {
    if (!engineConfigured()) return {};
    const account = findUserById(this.network.user_id);
    return {
      transport: EngineTransport,
      engineConnId: engineConnectionId(this.network.user_id, this.network.id),
      // Also kept for the line budget: the network shows it in place of `~username` (#1043).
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
        // The engine has said hello by now, so its minor is known, which
        // connect() could not count on.
        // Ahead of the server's CAP LS, so the cap is in the registration burst
        // and every replay of it. Asked later, it would follow the replayed 001
        // on each re-attach and an attached client would see it lost and found.
        this.wantChannelRenameCap();
        this.resetRestoreState();
        this.forgetLogin();
        this.pruneCatchUpMarks(null);
        this.storedUnderSeq = null;
        this.chathistory.reset();
        // The old socket died while the engine link was down, so 'socket close'
        // never ran for it.
        this.resetAcceptState();
        this.sendPacer.drop();
        this.clearTyping();
        this.forgetJoinedChannels();
        this.presence.forgetPeerAccounts();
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
        // The engine's channel set is the truth. A channel it lacks must not get
        // NAMES/TOPIC requests, whose replies would resurrect it.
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
        // Held lines go now: the transport has stopped swallowing registration commands.
        this.sendPacer.resume();
        // A synthesised JOIN draws no 353/366 or 332, and the join handler's MODE
        // is skipped on a restore, so each channel is asked in turn
        // (drainRestoreQueue). Own umodes were set after the burst and are not in
        // the replay either.
        this.restoreQuiet.set('*', {
          until: Date.now() + reconnectEnvInt('LURKER_RESTORE_QUIET_MS', RESTORE_QUIET_MS),
          mode: true,
          topic: false,
        });
        this.requestOwnModes(() => this.refreshRestoreQuiet('*', false));
        // This socket missed any away change made while the link was down or no
        // process was attached.
        this.sendAwayState();
        this.wantChannelRenameCap();
        this.requestUnnegotiatedCaps();
        // The held socket kept its metadata subscriptions, so ergo answers the
        // SUB the replayed 001 drew with no 774. Ask for everything outright (#607).
        this.metadata.syncMetadataAfterRestore();
        this.restoreQueue = [...this.channels.values()].map((ch) => ch.name);
        // Marked quiet up front: the last process may have left a step in flight,
        // and its replies sit in the engine backlog, unrequested by this process.
        for (const name of this.restoreQueue) {
          this.restoreQuiet.set(name.toLowerCase(), {
            until: Date.now() + reconnectEnvInt('LURKER_RESTORE_QUIET_MS', RESTORE_QUIET_MS),
            mode: true,
            topic: true,
          });
        }
        this.drainRestoreQueue();
        // A socket the engine registered unattended never ran its
        // post-registration steps. The manager's rejoin covers autojoin.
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
          notable: false,
          text: `Lurker was away longer than the engine's buffer covers — ${dropped} line${dropped === 1 ? '' : 's'} received before ${new Date(g.at).toISOString()} could not be kept.`,
        });
        break;
      }
      case 'live':
        this.catchingUp = false;
        this.catchUpMaxId = null;
        if (this.reattachLog) reattachLive(this.reattachLog, info.backlog ?? 0);
        this.reattachLog = null;
        // Callbacks wait for the backlog too: a backlog KICK lowers that
        // channel's autojoin.
        for (const cb of this.restoredCallbacks.splice(0)) {
          try {
            cb();
          } catch (e) {
            console.warn('[engine] restored callback failed:', (e as Error)?.message || e);
          }
        }
        this.storeSentRows();
        // The lines the engine's buffer dropped come from the network's history (#1283).
        this.fillBacklogGap();
        this.chathistory.resume();
        break;
    }
  }

  // Runs after both replay and backlog, or at once when no restore is in progress.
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

  // Releases the step's turn at the cap, whether held or still queued.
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

  // True until NAMES has been heard for the channel since the last connect or
  // attach (#863). Not derived from the restore queue: a channel waiting at
  // restoreGate is in neither the queue nor the in-flight step.
  membersPending(name: string): boolean {
    return !this.namesHeard.has(foldTargetFor(this.network.id, name));
  }

  // Flagged membersPending while NAMES is unheard, so a client keeping the real
  // list does not take a partial republish for the truth. The userlist handler
  // records the NAMES before it publishes, so that one is never flagged.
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

  // For the hub when a socket first hydrates the buffer (#1292). Undefined for
  // a channel not joined.
  namesEventFor(target: string): IrcEvent | undefined {
    const ch = this.channelState(target);
    return ch ? this.namesEvent(ch) : undefined;
  }

  // One channel in flight. The next goes out when NAMES → 366, TOPIC → 331/332
  // and MODE → 324 are all in, or at the step deadline. Reply-gated because
  // solanum allows 5 lines then 2 per second and kills at 20 unprocessed.
  // The WHO that NAMES triggers is outside the gate: a lost 315 would stall
  // every channel after it. Each step also takes a turn at the process-wide
  // restoreGate (#842), which spreads a mass re-attach across the event loop.
  private drainRestoreQueue(): void {
    this.endRestoreStep();
    // A backlog KICK may have arrived. Membership folds through CASEMAPPING (#707).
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

  // Membership is rechecked: a KICK may have landed while the turn was queued.
  // A throw moves on to the next channel, since nothing else would resume the walk.
  private sendRestoreStep(name: string): void {
    if (!this.isChannelJoined(name)) {
      this.drainRestoreQueue();
      return;
    }
    try {
      // The replies spell the channel the server's way; fold by its CASEMAPPING.
      const step = {
        key: foldTargetFor(this.network.id, name),
        owed: new Set<RestoreReply>(['names', 'topic', 'mode']),
      };
      this.restoreStep = step;
      // The deadline starts when the last request has gone (#1149), which behind
      // a backlog is later than now: counted from here it would move the walk on
      // with nothing asked. Until then the slot is held for at most
      // RESTORE_STEP_SLOT_CAP_MS; the step itself stays.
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

  // The quiet window runs from when the request goes out, not from when the
  // restore began.
  private refreshRestoreQuiet(key: string, topic: boolean): void {
    if (!this.restoreQuiet.has(key)) return;
    this.restoreQuiet.set(key, {
      until: Date.now() + reconnectEnvInt('LURKER_RESTORE_QUIET_MS', RESTORE_QUIET_MS),
      mode: true,
      topic,
    });
  }

  // A WHOIS line irc-framework has no field for, minus its two leading nicks.
  // Bounded: a WHOIS that never ends leaves its lines here until the socket closes.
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

  // A WHOIS line as it arrived, without message tags. Bounded against a reply
  // that never ends.
  private noteWhoisRaw(nick: string | undefined, line: string): void {
    const text = line.replace(/[\r\n]+$/, '').replace(/^@\S* +/, '');
    if (!nick || !text) return;
    if (this.whoisRaw.size >= 50) this.whoisRaw.clear();
    const key = foldTargetFor(this.network.id, nick);
    const lines = this.whoisRaw.get(key) ?? [];
    if (lines.length < 1000) lines.push(text);
    this.whoisRaw.set(key, lines);
  }

  // 403/442: the channel will answer nothing at all.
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

  // Caps asked for through requestCap() that a re-attached socket never
  // negotiated: the engine holds sockets across deploys, so a newly added cap
  // would otherwise wait for a real reconnect (#888). A CAP REQ after
  // registration is legal under CAP 302, and no CAP END is owed.
  private requestUnnegotiatedCaps(): void {
    const cap = this.client.network?.cap;
    if (!cap) return;
    const enabled = new Set(cap.enabled || []);
    // A NAKed cap stays advertised but not enabled for the life of the socket;
    // without the refusal set the same REQ would go out on every re-attach.
    const missing = (this.client.request_extra_caps || []).filter(
      (name) => cap.available?.has(name) && !enabled.has(name) && !this.capsRefused.has(name),
    );
    if (missing.length === 0) return;
    // One REQ per cap: a REQ is all-or-nothing, so a batched NAK would put a
    // grantable cap in the refusal set for good.
    for (const name of missing) {
      try {
        this.client.raw(`CAP REQ :${name}`);
      } catch (_) {
        /* ignore */
      }
    }
  }

  // The restore's own request: its reply reaches neither the server buffer nor
  // a bouncer client (replyRouter.ts). Unpaced (sendPacer.ts): the walk is
  // already paced by the server's replies, one channel at a time.
  private rawQuiet(command: string, arg: string, onSent?: () => void): void {
    this.replies.send('lurker', `${command} ${arg}`, undefined, { onSent, unpaced: true });
  }

  // Built with the nick held when it goes: a NICK goes ahead of it (sendPacer.ts,
  // the high lane), and the old nick would ask about someone else and get a 502.
  private requestOwnModes(onSent?: () => void): void {
    // Unpaced like rawQuiet: first in the low lane at `restored`, a wait on the
    // clock would hold every step behind it.
    this.replies.send('lurker', `MODE ${this.currentNick}`, () => `MODE ${this.currentNick}`, {
      onSent,
      unpaced: true,
    });
  }

  // The away-sync WHO as irc-framework's who() sends it. The WHOX token is taken
  // when the WHO goes out, not when it is queued, so a client's WHOX can't use
  // the number first; irc-framework drops a 354 whose token it didn't hand out.
  // Not who() itself: its queue moves on at any WHO's end, a client's included,
  // and stops for good at one that never comes.
  // Unpaced only on a restore, where the router sends one WHO per 315. On a
  // fresh connect an uncounted WHO would put the send count under the server's.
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

  // False for a reply to Lurker's own query, to a bouncer client's, or to one
  // nobody is waiting on (#931). True outside a line's handlers.
  private replyForUser(): boolean {
    const owner = this.replyOwner;
    return owner === null || owner === 'user' || owner === 'unasked';
  }

  // Whether the numeric answers the restore's own request for this channel (221:
  // for us). Each reply retires its half of the entry, so a later /topic or
  // /mode from the user renders.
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

  // By msgid, always. In the catch-up window the msgid matches anywhere on the
  // network: a later backlog line can have moved the row (a NICK renames the DM
  // buffer). Without a msgid, only in the catch-up window or for a replay, by
  // buffer, kind, sender and text within a few seconds: on a live line that
  // drops real repeats.
  private alreadyPersisted(event: IrcEvent, time: string): boolean {
    const target = event.target as string;
    const type = event.type;
    if (!target || !type) return false;
    // A line at or below the engine's mark has its row written (#1068). Read per
    // line: a predecessor that outlived its claim can still be raising the mark
    // while this backlog arrives. A live line's seq is above any mark.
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
    // A replayed line may already be stored (#1283). An unasked replay (ZNC's
    // playback at attach) repeats rows from before this socket, so the probe
    // stops at `replayMaxId`; a window Lurker asked for overlaps rows this socket
    // stored, so the probe reads the whole tail.
    if (event.replay) {
      // A notice's row can be in the peer's buffer or the server buffer
      // (chat.notice_buffer, #1174), and which can have changed since.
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
      // An event row carries the server's time live and in the page alike, so
      // only the same time is the same event: a quick part and rejoin is two
      // joins. A line's time can differ (ZNC stamps a playback itself).
      const conversation = type === 'message' || type === 'action' || type === 'notice';
      const probe = {
        maxId: event.replayAsked ? undefined : (this.replayMaxId ?? undefined),
        ...(conversation ? {} : { toleranceMs: 0 }),
      };
      if (hasRecentMessageLike(this.network.id, target, type, nick, text, time, probe)) return true;
      if (
        typeof event.replayAlso === 'string' &&
        hasRecentMessageLike(this.network.id, event.replayAlso, type, nick, text, time, probe)
      ) {
        return true;
      }
      if (between === null) return false;
      const like = (home: string) =>
        hasRecentMessageLike(this.network.id, home, type, nick, between.text, time, probe);
      // In the server buffer an own notice reads `→ bob: hi`, so it is matched by
      // the line as sent, kept with the row.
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

  // 0 when there is no mark or the read fails: the mark is a shortcut past the
  // probes, and a failed read must not lose a line.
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

  // A leftover row is harmless; the frame this runs in must not fail over it.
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

  // Null only when a predecessor already stored the line. A batch's lines all
  // arrive under the seq of the line that closed it; once this process has stored
  // one row under a seq, the rest of that batch are its own (db/engineMarks.ts).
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

  // Engine mode shutdown: the IRC socket stays in the engine for the next app
  // process, so no QUIT is sent.
  detach(): void {
    this.intentionalDisconnect = true;
    this.clearReconnectTimer();
    // Queued lines die with this process, and are dropped here so their senders
    // are told: the 'close' keeps the queue for a re-attach (#1149). Not flushed:
    // the engine would write it all at once, a flood.
    this.sendPacer.drop();
    this.clearTyping();
    // The write-behind the 'close' schedules may not get to run.
    this.metadata.flushMetadataCache();
    const t = this.engineTransport;
    if (t && t.isConnected()) t.detach();
    else this.setState('disconnected', {}, { log: DETACHED_LOG });
  }

  // True means a CONNECT will be an attach, not a dial.
  private engineHoldsUs(): boolean {
    if (!engineConfigured()) return false;
    return EngineLink.shared().holds(engineConnectionId(this.network.user_id, this.network.id));
  }

  // After an engine-link loss. Held: CONNECT, which the engine answers with
  // ATTACH (not a dial, so not throttled). Not held, or the link never returns:
  // an ordinary reconnect with backoff, stagger (#236) and policy gate (#616).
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

  /** `priority` is `high` for the autojoin's JOIN, which goes ahead of whatever
   *  chat waits (sendPacer.ts). */
  join(channel: string, key?: string, priority?: SendPriority): void {
    // A non-string key from an untrusted ws/HTTP payload would throw in
    // irc-framework's serialiser and take the process down.
    // One JOIN can carry `#a,#b,#c`; an echo names one, so the mark is per channel.
    // Only where the outcome is unknown: a JOIN for a channel already joined draws
    // no echo to clear the mark, and a later close would PART a channel left (#967).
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
  // line budget (#1043), and irc-framework's 350-byte split would move the
  // boundaries so lines and echoes no longer match (#1041).
  // `hooks.onDropped`: lost with its socket (#1149), or taken back from the
  // queue (#1322), which alone comes with a reason.
  // `shown`: the user's row text when it differs from the wire (FiSH, #1607).
  say(
    target: string,
    text: string,
    tags?: Record<string, string> | null,
    hooks?: SendHooks,
    shown: string = text,
  ): void {
    if (isDmTargetName(target)) this.presence.trackDmPeer(target);
    this.writeUserLine('PRIVMSG', target, text, tags, 'privmsg', shown, hooks, true);
  }
  action(
    target: string,
    text: string,
    tags?: Record<string, string> | null,
    hooks?: SendHooks,
    shown: string = text,
  ): void {
    if (isDmTargetName(target)) this.presence.trackDmPeer(target);
    this.writeUserLine('PRIVMSG', target, `\x01ACTION ${text}\x01`, tags, 'action', shown, hooks);
  }
  notice(
    target: string,
    text: string,
    hooks?: SendHooks,
    // Where its row goes; the caller's own row uses the same.
    moved: MovedNotice | null = this.ownNoticeElsewhere(target, text),
    shown: string = text,
  ): void {
    // No trackDmPeer: as inbound, a NOTICE does not establish a tracked DM peer,
    // so notice-ing a service starts no presence tracking.
    // Its row may be the server buffer's (#1174): the wait is shown where the
    // row will be, with the row's text, so the echo ends it.
    this.writeUserLine('NOTICE', target, text, null, 'notice', shown, hooks, false, moved);
  }

  // The send is noted when the line goes, so a rejection numeric is attributed
  // by the wire's clock.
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
      // Lets the line be taken back while it waits.
      target,
      onSent: () => {
        this.noteUserSend(target, true, moved?.target);
        if (kind === 'privmsg')
          this.noteLoginAttempt(servicesLoginFromMessage(target, shown), target);
        // An `xdcc send` arms its request once the bot has been asked (#1149).
        if (armDcc) {
          try {
            this.dcc.maybeArmDcc(target, shown);
          } catch {
            /* arming is best-effort */
          }
        }
        // The sender's hook first: the bouncer keys its echo there, ahead of the row.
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

  // A user's message entering the send queue (#1326). Still unsent at `wrote()`,
  // it is announced as `send-pending`; one that goes at once never is, unless
  // it was sent under a key: its client shows it from the keypress and waits
  // on the end of this to know its row has landed.
  // With no `row` the server's echo is the row: the wait ends as that echo is
  // published (settlePendingEcho), or after PENDING_ECHO_WAIT_MS.
  // The frames go to the server buffer and name the message's buffer inside:
  // the hub drops what is addressed to a closed buffer, and a dropped end would
  // leave the row dimmed on every device.
  private holdSend(
    target: string,
    kind: PendingSend['kind'],
    text: string,
    row?: () => void,
    // The line as sent, where the row is not it (a notice kept in the server
    // buffer): what its echo is known by.
    sentTo?: { target: string; text: string },
  ): { wrote(): void; sent(): void; dropped(): void } {
    // A `@#chan` line's row is the channel's.
    target = this.statusTarget(target)?.channel ?? target;
    let state: 'writing' | 'waiting' | 'over' = 'writing';
    let id = '';
    const key = currentSendKey();
    const announce = () => {
      state = 'waiting';
      id = `${Date.now().toString(36)}-${++this.pendingSendSeq}`;
      const pending: PendingSend = {
        id,
        target,
        kind,
        text,
        at: new Date().toISOString(),
        ...(key ? { key } : {}),
      };
      this.pendingSends.set(id, pending);
      if (sentTo) this.pendingSentTo.set(id, sentTo);
      this.publish({ type: 'send-pending', target: this.serverTarget(), pending });
    };
    if (key && !this.disposed) announce();
    const end = (sent: boolean) => {
      if (state === 'over') return;
      const waited = state === 'waiting';
      state = 'over';
      if (sent && row) {
        // The row, then the end of the wait, in that order.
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
        announce();
      },
      sent: () => end(true),
      dropped: () => end(false),
    };
  }

  // Stored at once, except during a re-attach: publish() stores nothing while
  // one replays. Not onceRestored: an abandoned re-attach discards those
  // callbacks, and the message has reached the channel either way.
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

  // Ends the wait of the oldest pending send with this text to this buffer.
  // Failing that, of the oldest keyed one of its kind to this buffer: a server
  // that rewrote the text (colours stripped under +c) still echoes in order,
  // and every keyed line is pending, so one left to the timer would sit under
  // its own echo on each such line. An unkeyed one is left to the timer.
  private settlePendingEcho(event: IrcEvent): void {
    const kind = event.type === 'message' ? 'privmsg' : event.type;
    const target = typeof event.target === 'string' ? event.target : '';
    // A notice matches on the line as sent: its pending row and its echo's can
    // land in different buffers, server or nick (#1174).
    const echoSentTo = event.sentTo as { target: string; text: string } | undefined;
    const sentFolded = foldTargetFor(this.network.id, echoSentTo?.target ?? target);
    const sentText = echoSentTo?.text ?? event.text;
    let rewritten: string | undefined;
    for (const id of this.pendingEchoTimers.keys()) {
      const pending = this.pendingSends.get(id);
      if (!pending || pending.kind !== kind) continue;
      const sent = this.pendingSentTo.get(id) ?? pending;
      if (foldTargetFor(this.network.id, sent.target) !== sentFolded) continue;
      if (sent.text !== sentText) {
        if (pending.key) rewritten ??= id;
        continue;
      }
      this.endPending(id, true);
      return;
    }
    if (rewritten) this.endPending(rewritten, true);
  }

  // 005 SAFERATE / soju.im/SAFERATE: the server never disconnects for flooding
  // (#1320); `-SAFERATE` takes it back. A re-attach replays the registration
  // 005s, which are stale once this process has heard 005s live.
  private noteSafeRate(params: readonly unknown[]): void {
    if (this.restoring) {
      if (this.safeRateHeardLive) return;
    } else {
      this.safeRateHeardLive = true;
    }
    const was = this.safeRate;
    // params[0] is our nick.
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

  // A line the user was told went out, lost with its socket or withdrawn (#1149).
  private reportNotSent(target: string, text: string, why = 'connection dropped'): void {
    if (this.disposed) return;
    // `@#chan` reports in the channel's buffer.
    target = this.statusTarget(target)?.channel ?? target;
    // After a re-attach: publish() stores nothing while one replays.
    this.onceRestored(() => {
      if (!this.disposed)
        this.publish({ type: 'error', target, text: `not sent (${why}): ${text}` });
    });
  }

  // Withdraws the user's queued messages (#1322): all, or one channel's.
  // Lurker's own lines stay, as does a message partly sent (SendPacer.withdraw).
  // `@#chan` counts as #chan (channelReadings); the whole line goes.
  private withdrawQueued(why: string, channel?: string): number {
    if (channel === undefined) return this.sendPacer.withdraw(() => true, why);
    const fold = (name: string) => foldTargetFor(this.network.id, name);
    const folded = fold(channel);
    return this.sendPacer.withdraw(
      (t) => t.split(',').some((one) => channelReadings(one).some((r) => fold(r) === folded)),
      why,
    );
  }

  flushSendQueue(): number {
    return this.withdrawQueued('send queue cleared');
  }

  // CR/LF/NUL are stripped (wireLine): irc-framework writes a line verbatim, so
  // a newline in a /me body would start a second command (#1044).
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

  /** Bytes of the user@host the network prefixes to our lines: each half the
   *  real one once seen, else the longest it could be. */
  userhostBytes(): number {
    const user =
      this.selfUser != null
        ? Buffer.byteLength(this.selfUser)
        : Math.max(
            // Our ident with the `~` the network adds,
            Buffer.byteLength(`~${this.identSent ?? (this.network.username || this.network.nick)}`),
            // or identd's answer, which replaces it.
            Buffer.byteLength(this.identdIdent ?? ''),
          );
    return (
      user + 1 + (this.selfHost != null ? Buffer.byteLength(this.selfHost) : this.longestHost())
    );
  }

  // supports() returns `true` for a bare token, which is not a length.
  // HOSTLEN is server-chosen: counted, never used to build a string, and
  // capped at MAX_HOSTLEN, past which it only shreds a paste.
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
   *  path writes them and the bouncer keys its echoes by them, so both cut in
   *  the same place. */
  sayChunks(command: 'PRIVMSG' | 'NOTICE', target: string, text: string): string[] {
    return splitSay(text, this.textBudget(command, target));
  }
  actionChunks(target: string, text: string): string[] {
    return splitAction(text, this.textBudget('PRIVMSG', target, true));
  }

  // The composer's split estimate uses the same budget as the send path.
  private publishLineBudgetIfChanged(): void {
    const userhostBytes = this.userhostBytes();
    if (userhostBytes === this.publishedUserhostBytes) return;
    this.publishedUserhostBytes = userhostBytes;
    this.publishEphemeral({ type: 'line-budget', target: this.serverTarget(), userhostBytes });
  }

  private isSelfNick(nick: string | undefined): boolean {
    return !!nick && !!this.currentNick && nick.toLowerCase() === this.currentNick.toLowerCase();
  }

  // Null when multiline is unusable: batch + draft/multiline + message-tags not
  // all negotiated, or max-bytes below one wire line (the server would FAIL the
  // batch). The send path then uses the legacy splitter.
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

  supportsMultiline(): boolean {
    return this.multilineLimits() != null;
  }

  // Fills the hole the engine reported in its backlog (#1283): each joined
  // channel and each DM a TARGETS names, from the newest row stored before the
  // attach. Waits for the draft/chathistory ACK, which may land after `live`.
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

  private capEnabled(name: string): boolean {
    const cap = this.client.network?.cap as { enabled?: string[] } | undefined;
    return !!cap?.enabled?.includes(name);
  }

  private quietly<T>(read: () => T, fallback: T): T {
    try {
      return read();
    } catch (e) {
      console.warn(`[network ${this.network.id}] read failed:`, (e as Error)?.message || e);
      return fallback;
    }
  }

  // The history replay batch a line came from (#1283); null for a live line.
  // A TOPIC or INVITE carries only the batch tag, checked against replayBatches.
  private replayBatchRef(event: Record<string, unknown>): string | null {
    const batch = event.batch as { id?: string; type?: string } | undefined;
    if (batch?.type) return isHistoryReplayBatch(batch.type) && batch.id ? batch.id : null;
    const ref = (event.tags as Record<string, string> | undefined)?.batch;
    return ref && this.replayBatches.has(ref) ? ref : null;
  }

  // A replayed QUIT or NICK names no channel; the batch's target does.
  private static replayBatchTarget(event: Record<string, unknown>): string | undefined {
    return (event.batch as { params?: string[] } | undefined)?.params?.[0];
  }

  // Stores an event from a history replay batch (#1283) as its live handler's
  // row, without moving state: the rejoin's NAMES, 332 and 324 are current.
  // Events about our own nick (`about`) are skipped, as the bouncer skips them.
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

  private keptTags(tags?: Record<string, string>): Record<string, string> | undefined {
    if (cachedSetting(this.network.user_id, 'chat.message_tags') !== true) return;
    return messageTags(tags);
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
    // MESSAGE_ERROR decline one conversation (a DM with no store); anything
    // else is a malformed request, logged louder.
    const code = (params[1] ?? '').toUpperCase();
    const text = params[params.length - 1] ?? '';
    const about = params.length > 4 ? ` ${params[3]}` : '';
    const quiet = code === 'INVALID_TARGET' || code === 'MESSAGE_ERROR';
    this.logNet(`History backfill refused (${code}${about}): ${text}`, quiet ? 'info' : 'warn');
  }

  // Checks the socket: irc-framework clears cap.enabled only on the next
  // 'connecting' and write() drops lines on a dead socket, so a send while
  // disconnected would skip the optimistic publish and never get an echo.
  echoActive(): boolean {
    if (!this.client.connected) return false;
    const cap = this.client.network?.cap as { enabled?: string[] } | undefined;
    return !!cap?.enabled?.includes('echo-message');
  }

  // FiSH (#1607). Puts the plaintext in `event.message`; null when the line
  // was a key exchange and is handled. The key is the channel's or the DM
  // peer's: the recipient on our own echo, the sender otherwise.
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
      // Echo of our own half (echo-message).
      if (self) return null;
      // An ignored sender gets no answer and no key; the NOTICE passes through.
      if (this.ctcp.ctcpSenderIgnored(nick, event)) return {};
      // An answer costs a modular exponentiation and a row: rate-limited per peer.
      if (!this.ctcp.allowIncoming(event)) return null;
      const outcome = fishManager.handleKeyx(uid, nid, nick, message);
      if (outcome.kind === 'keyed') {
        if (outcome.reply) this.raw(`NOTICE ${nick} :${outcome.reply}`, 'lurker');
        const mode = outcome.modeOpen ? '' : ` (${outcome.mode.toUpperCase()})`;
        this.publishEphemeral({
          type: 'e2e',
          level: 'info',
          target: this.canonicalDmTarget(nick),
          text: outcome.replaced
            ? `${nick} exchanged a new FiSH key${mode}. It replaces the one you had for them.`
            : `FiSH key exchanged with ${nick}${mode}. Messages with them are encrypted.`,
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

  // Encrypts a TOPIC set on a channel with a FiSH key (#1607). Called from
  // raw(), the one path every topic takes. Null: not sent, because the key
  // is unreadable or the ciphertext would be cut at TOPICLEN.
  private fishTopicLine(line: string): string | null {
    // Allows leading client tags and a one-word topic without its colon, as a
    // bouncer client may send. A query (`TOPIC #chan`) or a clear
    // (`TOPIC #chan :`) has no text and passes through.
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

  // The existing buffer row's casing, so "ChanServ" does not fork history
  // from a "chanserv" buffer (#289).
  canonicalDmTarget(name: string): string {
    return getBuffer(this.network.user_id, this.network.id, name)?.target ?? name;
  }

  // Where a notice with `peer` is stored, per chat.notice_buffer (#1174):
  // private → the peer's buffer; server → the server buffer; auto → the peer's
  // buffer only if its row is open (never inferred from history, #439).
  noticeHome(peer: string): string {
    const mode = cachedSetting(this.network.user_id, 'chat.notice_buffer', {
      networkId: this.network.id,
    });
    if (mode === 'server') return this.serverTarget();
    if (mode === 'auto' && getBufferState(this.network.user_id, this.network.id, peer) !== 'open') {
      return this.serverTarget();
    }
    return this.canonicalDmTarget(peer);
  }

  // Judged as a DM line in the sender's buffer, as dccSenderIgnored does.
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

  // Our own notice to `peer` when its row goes in the server buffer; null when
  // it goes in the peer's, or `peer` is not one nick. `sentTo` is the line as
  // sent, kept with the row and given to bouncer clients. `notable` false: our
  // own line is not news.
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

  // Where a refusal of a send to `target` belongs: with its row (#1174).
  // recentUserSend is checked because the entry outlives the attribution window.
  private sendErrorHome(target: string): string {
    const shownIn = this.lastUserSendAt.get(target.toLowerCase())?.shownIn;
    return shownIn && this.recentUserSend(target) ? shownIn : target;
  }

  // The peer and text of a notice between us and one nick, as on the wire; null
  // for any other line. History dedupe matches on these, since the row may be
  // in either buffer (alreadyPersisted).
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
  // goes as plain PRIVMSGs. The one gate for the send path and the bouncer's
  // echo keys, which must name the self echo the send publishes. The client's
  // multilineMessageCount gates on the same conditions. (#381)
  outboundBatches(target: string, text: string): MultilineWireMessage[][] | null {
    const limits = this.multilineLimits();
    if (!limits) return null;
    const budget = this.textBudget('PRIVMSG', target);
    if (!hasInteriorNewline(text) && Buffer.byteLength(text, 'utf8') <= budget) return null;
    const batches = partitionMultiline(text, limits, budget);
    // Blank lines only, or one line that fits once the edges are trimmed.
    if (batches.length === 0 || (batches.length === 1 && batches[0].length <= 1)) return null;
    return batches;
  }

  // Returns the display text of each batch, for one self echo per batch. `tags`
  // go on the first batch's BATCH line only, where the spec puts a multiline
  // message's client-only tags. CR/LF/NUL is stripped from every line, so a body
  // cannot inject a command. (#381)
  // Each batch is one unit of the outbound queue: nothing shows until `BATCH -`. (#1149)
  sendMultiline(
    target: string,
    text: string,
    tags?: Record<string, string> | null,
    hooks?: LineHooks,
    batches = this.outboundBatches(target, text),
    row?: (echo: string, index: number) => void,
  ): string[] {
    if (!batches) return [];
    if (isDmTargetName(target)) this.presence.trackDmPeer(target);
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

  accumulateMultiline(event: Record<string, unknown>): void {
    const id = (event.batch as { id?: string } | undefined)?.id;
    // irc-framework always sets batch.id alongside batch.type. Re-dispatching
    // here would re-enter 'message'.
    if (!id) return;
    const line = (event.message as string | undefined) ?? '';
    const existing = this.multilineBatches.get(id);
    if (!existing) {
      // Inner fragments carry only the batch ref, so the BATCH line's
      // msgid/@time/+reply go onto the first fragment. Fragment-level tags win.
      const batchTags = this.multilineBatchTags.get(id);
      if (batchTags) {
        this.multilineBatchTags.delete(id);
        let tags = event.tags as Record<string, string> | undefined;
        // The message's own tags ride the BATCH line, so its values win.
        if (batchTags.metadata) tags = { ...tags, ...batchTags.metadata };
        if (batchTags.msgid && !tags?.msgid && !tags?.['draft/msgid']) {
          tags = { ...tags, msgid: batchTags.msgid };
        }
        if (batchTags.reply && !replyMsgidFromTags(tags)) {
          tags = { ...tags, '+reply': batchTags.reply };
        }
        if (batchTags.context && !channelContextTag(tags)) {
          tags = { ...tags, ...batchTags.context };
        }
        if (batchTags.relayBot && !tags?.['draft/relaymsg'] && !tags?.relaymsg) {
          tags = { ...tags, 'draft/relaymsg': batchTags.relayBot };
        }
        event = {
          ...event,
          // normalizeEventTime accepts the raw ISO tag string.
          time: event.time ?? batchTags.time,
          tags,
        };
      }
      // Without server-time each fragment is relayed with its arrival time; storing
      // the first one's lets a MARKREAD naming any of them reach the row.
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

  // Re-emitted as a plain 'message' so it takes the self-echo, routing and
  // presence path of a standalone PRIVMSG, as WeeChat does. (#381)
  flushMultiline(id: string): void {
    const buf = this.multilineBatches.get(id);
    if (!buf) return;
    this.multilineBatches.delete(id);
    this.client.emit('message', { ...buf.event, message: buf.text, batch: undefined });
  }

  // handleSendRejection reads this to tell a failed message from a bounced
  // TAGMSG/typing: the numeric doesn't say which command it refused. `shownIn`:
  // the server buffer, for a notice whose row is there (chat.notice_buffer).
  noteUserSend(target: string, conversational = true, shownIn?: string): void {
    // To `@#chan` is to the channel: a refusal names the channel.
    target = this.statusTarget(target)?.channel ?? target;
    const now = Date.now();
    for (const [key, seen] of this.lastUserSendAt) {
      if (now - seen.at > SEND_REJECTION_ATTRIBUTION_MS) this.lastUserSendAt.delete(key);
    }
    this.lastUserSendAt.set(target.toLowerCase(), { at: now, conversational, shownIn });
    if (conversational) this.typingOver(target, true);
    // A direct message supersedes a channel command's claim on the next 401
    // (#434). Only the channel is nulled: recording a move here would let a /ctcp,
    // itself a send, outrank its own request in takeCtcpIssuer.
    if (!isChannelTarget(target)) {
      const seen = this.lastNickIntent.get(target.toLowerCase());
      if (seen) seen.channel = null;
    }
  }

  recentUserSend(target: string): boolean {
    const seen = this.lastUserSendAt.get(target.toLowerCase());
    return seen != null && Date.now() - seen.at <= SEND_REJECTION_ATTRIBUTION_MS;
  }

  // Only a conversational send may create a DM buffer from a 401 (#817): a CTCP
  // reports into the buffer it was issued from.
  recentConversationalSend(target: string): boolean {
    const seen = this.lastUserSendAt.get(target.toLowerCase());
    return (
      seen != null && seen.conversational && Date.now() - seen.at <= SEND_REJECTION_ATTRIBUTION_MS
    );
  }

  // The user's last move on each nick an outgoing line names, so a 401 naming
  // one can be placed (#434).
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

  // A `MODE <own nick> <modes>` going out is remembered, so the next registration
  // asks for the same (#1181), as irssi's wanted_usermode does. A letter is kept
  // only once the server's MODE confirms it, so one the ircd refuses (a 501) is
  // not replayed on every connect; undoing a kept one forgets it at once.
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

  // Whether the server's `<sign><letter>` answers a request still in the window,
  // consuming it.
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

  // Asks a fresh registration for the stored user modes (#1181). High lane, so
  // later connect commands can override a mode; built at write, so it names the
  // nick held after a regain. Not through raw(): what it asks for is already kept. A
  // stored value that is not a plain mode string (archive import) is not sent.
  replayUserModes(): void {
    const modes = this.network.user_modes;
    if (!modes || !USER_MODE_STRING.test(modes)) return;
    this.sendPacer.write(() => (this.currentNick ? `MODE ${this.currentNick} ${modes}` : null), {
      priority: 'high',
    });
  }

  // Consumed: one command produces one bounce. `channel` is null past the window;
  // `seq` is returned regardless, since takeCtcpIssuer applies its own window.
  takeCommandIntent(nick: string): { channel: string | null; seq: number } | null {
    const key = nick.toLowerCase();
    const seen = this.lastNickIntent.get(key);
    if (!seen) return null;
    this.lastNickIntent.delete(key);
    const live = Date.now() - seen.at <= SEND_REJECTION_ATTRIBUTION_MS;
    return { channel: live ? seen.channel : null, seq: seen.seq };
  }

  // ERR_CANNOTSENDTOCHAN 404 / ERR_CANNOTSENDTOUSER 531 / ERR_NEEDREGGEDNICK 477
  // while joined. The target is marked unsendable so typing TAGMSGs stop bouncing
  // (#283); the failure is shown only when the user just sent a message there.
  handleSendRejection(target: string, reason: string | null | undefined, raw: unknown): void {
    this.unsendableTargets.add(target.toLowerCase());
    // Must match the 401 path (#821): 401 and 531 are the two ways a /ctcp fails.
    // Ahead of the recentUserSend gate, since an outstanding request is the
    // stronger claim. No newerMoveSeq here: a /whois outranking a refused send
    // would drop it into the recentUserSend path below.
    const ctcpIssuer = this.ctcp.takeCtcpIssuer(target);
    if (ctcpIssuer) {
      this.ctcp.surfaceCtcp(ctcpIssuer, sendRejectionText(reason));
      return;
    }
    if (!this.recentUserSend(target)) return;
    // A notice kept in the server buffer (#1174) has its refusal there already,
    // from the raw handler.
    if (this.sendErrorHome(target) === this.serverTarget()) return;
    this.publish({ type: 'error', target, text: sendRejectionText(reason), raw });
  }

  // A message to the user was discarded by caller ID (#206). Ignore rules apply
  // as to the message itself: hidden says nothing, NONOTIFY logs without a toast.
  // `userhost` is the 718's user@host; matcher and event take nick!user@host.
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

  // A favorited DM's peer is accepted when seen online (#1181). ACCEPT only takes
  // an online nick (solanum answers 401 otherwise), and the server forgets it on
  // quit or nick change.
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

  // Judged once per online spell.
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

  acceptFriendIfOnline(nick: string): void {
    const state = getPeerPresence(this.network.id, nick)?.state;
    if (state && state !== 'offline') this.acceptFriend(nick);
  }

  // Revokes only the ACCEPT sent here; one the user sent by hand stays.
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

  // Per-connection state: a pre-reconnect send must not claim the new socket's
  // first bounce, nor a stale unsendable mark suppress typing (#283).
  resetSendState(): void {
    this.unsendableTargets.clear();
    this.lastUserSendAt.clear();
    this.lastNickIntent.clear();
    this.commandIssuers.clear();
  }

  // Repeats an error only the server buffer has in the buffer its command was
  // typed in (#816). Ephemeral: the server buffer's line is the record. Returns
  // the buffer it was said in, or null.
  private sayWhereAsked(): string | null {
    const error = this.lineServerError;
    if (!error) return null;
    // Once per line, whichever handler gets here first.
    this.lineServerError = null;
    const issuing = this.commandIssuers.take(error.command, error.params);
    if (!issuing) return null;
    const userId = this.network.user_id;
    const id = this.network.id;
    if (foldTargetFor(id, issuing) === foldTargetFor(id, this.serverTarget())) return null;
    // Only into an open buffer: the client makes a buffer for any target it is
    // sent a line for.
    if (getBufferState(userId, id, issuing) !== 'open') return null;
    this.publishEphemeral({ type: 'error', target: issuing, text: error.text });
    return issuing;
  }

  // `opts.issuingTarget`: the buffer the user typed this in, for sayWhereAsked.
  // `opts.profile`: a WHOIS the asker shows itself. `opts.plainWhois`: internal,
  // the plain form it falls back to.
  raw(
    line: string,
    asker: Asker = 'user',
    opts: { issuingTarget?: string; profile?: boolean; plainWhois?: boolean } = {},
  ): void {
    // Strip CR/LF/NUL: irc-framework writes the line verbatim, so an embedded
    // newline would inject a second IRC command.
    // eslint-disable-next-line no-control-regex
    const typed = this.fishTopicLine(line.replace(/[\u000d\u000a\u0000]/g, ''));
    if (typed === null) return;
    // A profile WHOIS goes out as `WHOIS nick nick` (#1661), which asks the nick's
    // own server and so returns the idle and signon times.
    const profileNick =
      asker === 'user' && opts.profile ? /^WHOIS +([^ ,]+) *$/i.exec(typed)?.[1] : undefined;
    const remote = !!profileNick && !opts.plainWhois;
    const clean = remote ? `WHOIS ${profileNick} ${profileNick}` : typed;
    if (this.presence.takeRawMonitor(clean)) return;
    const onMetadataSent = this.metadata.noteRawMetadata(clean, asker);
    // A raw JOIN/PART changes membership as join()/part() do. Recorded as intent,
    // at write: a close that drops the line forgets the membership with it.
    this.noteRawMembership(clean);
    // The command is noted as it goes out, so intent order is the wire's, not the
    // queue's (#1149), and a 401 can be placed in the channel it was aimed at
    // (#434). The router returns the tag with each reply line, telling apart two
    // WHOIS of the same nick in flight.
    const profileKey = profileNick ? foldTargetFor(this.network.id, profileNick) : null;
    this.replies.send(asker, clean, undefined, {
      tag: profileKey ? (remote ? PROFILE_WHOIS_REMOTE : PROFILE_WHOIS) : undefined,
      onEnd: profileKey
        ? (how, by) => {
            // No 'whois' event is coming to take what a reply that timed out left.
            if (how === 'timeout') {
              this.whoisOther.delete(profileKey);
              this.whoisRaw.delete(profileKey);
            }
            if (!remote) return;
            // A 402 is how most ircds answer the doubled form for an unknown nick, with
            // no 318 after it. A 263 is solanum pacing remote WHOIS. The plain form is
            // asked instead, and the refusal is not shown.
            const refused = how === 'error' && (by === '402' || by === '263');
            // A 263 names no nick, so with two WHOIS out it ends the older.
            // The one it was for then ends at its bare 318, no 401 before it.
            const paced = how === 'replied' && this.replies.endedEmpty;
            // A server that never answers: the local one can, without the idle.
            if (!refused && !paced && how !== 'timeout') return;
            if (how !== 'timeout') this.lineWhoisFallback = true;
            if (by === '263' || paced) {
              if (this.whoisFellBack.size >= 50) this.whoisFellBack.clear();
              this.whoisFellBack.add(profileKey);
            }
            this.raw(typed, asker, { ...opts, plainWhois: true });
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
  // Client-only tags and TAGMSG draw ERR_UNKNOWNCOMMAND from a server without
  // message-tags.
  supportsMessageTags(): boolean {
    return (this.client.network?.cap?.enabled || []).includes('message-tags');
  }
  // Needs echo-message: the echo is the only record of the user's own reaction.
  // A network can allow +draft/react and deny +draft/unreact (irc.so's
  // UnrealIRCd, #1101); that is canSendUnreact.
  canSendReactions(): boolean {
    if (!this.echoActive()) return false;
    // supportsTag() is false unless message-tags is negotiated, so this gates on
    // it too.
    return this.supportsClientTag('draft/react') && this.canSendReplies();
  }

  canSendUnreact(): boolean {
    return this.canSendReactions() && this.supportsClientTag('draft/unreact');
  }

  // Needs message-tags and a reply tag name CLIENTTAGDENY allows. Not
  // echo-message: without it the sent line is stored with its reply link.
  canSendReplies(): boolean {
    return this.supportsClientTag('reply') || this.supportsClientTag('draft/reply');
  }

  private supportsClientTag(tag: string): boolean {
    const net = this.client.network as unknown as { supportsTag?: (tag: string) => boolean };
    return typeof net?.supportsTag === 'function' && net.supportsTag(tag);
  }

  // Null when the network can't carry reply tags (no message-tags, or
  // CLIENTTAGDENY forbids both names). `+reply` is ratified; `+draft/reply` is
  // what older clients read, so each allowed name goes out.
  replyTags(msgid: string): Record<string, string> | null {
    const tags: Record<string, string> = {};
    if (this.supportsClientTag('reply')) tags['+reply'] = msgid;
    if (this.supportsClientTag('draft/reply')) tags['+draft/reply'] = msgid;
    return Object.keys(tags).length ? tags : null;
  }

  // Writes nothing locally: the server's echo comes back through
  // handleReaction. Halloy and goguma send both reply tag names the same way.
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

  // `REDACT <target> <msgid> [:reason]` (#1013). Writes nothing locally: the
  // network's REDACT comes back through onRedactLine (ergo sends it to the
  // deleting session too). The spec forbids inventing a reason.
  sendRedact(target: string, msgid: string, reason?: string | null): boolean {
    if (!this.supportsRedaction()) return false;
    if (!msgid || /\s/.test(msgid) || msgid.includes('\u0000')) return false;
    const trimmed = (reason ?? '').trim();
    this.raw(trimmed ? `REDACT ${target} ${msgid} :${trimmed}` : `REDACT ${target} ${msgid}`);
    return true;
  }

  // Mirrors the send queue's `ready`.
  private wireReady(): boolean {
    const connection = this.client.connection;
    return !!connection.connected && (!!connection.registered || this.sawRegistered);
  }

  // At most one typing line per target per TYPING_MIN_GAP_MS (#1301): sent as
  // reported, typing alone spends the server's flood budget and delays the
  // message. The newest state wins. WeeChat keeps the same gap (irc-typing.c).
  sendTyping(target: string, state: string): void {
    if (!TYPING_STATES.has(state)) return;
    // The target goes into the line as text: one word, no target list.
    // eslint-disable-next-line no-control-regex
    if (!target || /[\s\u0000,]/.test(target) || target.startsWith(':')) return;
    const key = foldTargetFor(this.network.id, target);
    let out = this.typingOut.get(key);
    if (!this.mayType(target)) {
      // Drop what an earlier report left owed, or it goes out stale when the
      // gate reopens.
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

  private mayType(target: string): boolean {
    // Before registration the send queue passes a line to a missing socket
    // and reports it sent, so the target would be recorded as told.
    if (!this.wireReady()) return false;
    // +typing rides TAGMSG, which needs message-tags. Servers without it
    // (DALnet) answer each TAGMSG with ERR_UNKNOWNCOMMAND, shown as a toast.
    if (!this.supportsMessageTags()) return false;
    // The server refused our messages to this target (+R/+M channel, +R user):
    // each typing TAGMSG would bounce the same way (#283).
    if (this.unsendableTargets.has(target.toLowerCase())) return false;
    if (isDmTargetName(target)) {
      // To an offline peer each TAGMSG draws ERR_NOSUCHNICK, persisted as an
      // error in the DM buffer and sent to push subscribers.
      const peer = getPeerPresence(this.network.id, target);
      if (peer?.state === 'offline') return false;
    } else if (isChannelTarget(target) && !this.isChannelJoined(target)) {
      // A `done` waiting out its gap when the user parts would follow the
      // PART out and bounce.
      return false;
    }
    return true;
  }

  private typingOwed(out: TypingOut): boolean {
    return out.wanted !== null && (out.wanted !== 'done' || out.told);
  }

  // Nothing while a line is queued: it carries the newest state when it goes,
  // and asks again after.
  private flushTyping(key: string, out: TypingOut): void {
    if (out.queued || out.gapTimer) return;
    if (out.forgetTimer) clearTimeout(out.forgetTimer);
    out.forgetTimer = null;
    if (!this.typingOwed(out) || !this.mayType(out.target)) {
      out.wanted = null;
      // Kept a while: `sentAt` is the gap the next report must keep, and
      // `told` is what a later `done` needs.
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
    const over = () => {
      out.queued = false;
      out.sending = null;
      this.flushTyping(key, out);
    };
    this.sendPacer.write(
      () => {
        // Built at its turn in the queue, from the state wanted then.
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
        // Checked again as the built line goes out: it can wait for the flood
        // clock, and a message sent meanwhile withdraws it (typingOver).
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

  // A message to `target` ends our typing for its readers (typing spec), and
  // clients send no `done` with it. On write (`sent` false) a state still owed
  // is withdrawn, or behind a backlog it would follow the message out. Once
  // sent, a later `done` has no news.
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

  // ircManager persists first and owns any guard logic; this only applies.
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

  // Sent through the router as Lurker's, so its 305/306 reach no bouncer client
  // (each gets its own from the bouncer) and write no row.
  private sendAwayState(): void {
    const { active, message } = this.awayState;
    // A newline would split the line in two, and nothing on this path strips it.
    // eslint-disable-next-line no-control-regex
    const text = (message ?? '').replace(/[\r\n\u0000]/g, ' ').trim();
    // A bare AWAY would clear the network's away while the account is still away.
    if (active && !text) return;
    this.replies.send('lurker', active ? `AWAY :${text}` : 'AWAY');
  }

  disconnect(reason?: string, opts: { userAsked?: boolean } = {}): void {
    this.dcc.endDccChatHandshakes();
    this.dcc.endDccSends();
    // A queued pack whose passive listen this ends goes back to the front of
    // its queue (#1085).
    this.dcc.interruptPassiveDccListens();
    // Set before quit() so the 'close' handler does not auto-reconnect.
    this.intentionalDisconnect = true;
    // Mid-reconnect there is no live socket, so quit() emits no 'close' and
    // nothing else would leave 'reconnecting'. Read before the timer is cleared.
    const noLiveSocketToClose = this.reconnectTimer != null || this.state === 'reconnecting';
    this.clearReconnectTimer();
    const quitMessage = reason ?? this.defaultQuitMessage();
    // Opt-in: a pause and a shutdown also end connections through here.
    if (opts.userAsked && !noLiveSocketToClose) this.announceOwnQuit(quitMessage);
    this.client.quit(quitMessage);
    // A live socket's 'close' handler sets 'disconnected' itself.
    if (noLiveSocketToClose) {
      // The outage's first "Reconnecting in Ns" row is persisted, so say the
      // retry stopped (#785).
      if (opts.userAsked) {
        this.publish({
          type: 'notice',
          target: this.serverTarget(),
          nick: 'lurker',
          notable: false, // status line
          text: 'Reconnecting cancelled — disconnected.',
        });
      }
      this.setState('disconnected');
    }
  }

  // The record of a quit the user asked for (#1510). Written here because
  // whether a server echoes our QUIT, and what its closing ERROR says, differs
  // by ircd, and in engine mode neither reaches this process.
  // Not during an engine re-attach replay: publish() keeps nothing then.
  // A user's Reconnect calls it before the dispose that would swallow it
  // (ircManager.restartNetwork).
  announceOwnQuit(message: string): void {
    if (this.state !== 'connected' || this.restoring) return;
    const text = `Quit: ${message}`;
    // The form a network-written quit carries.
    const userhost =
      this.selfUser || this.selfHost
        ? `${this.currentNick}!${this.selfUser ?? ''}@${this.selfHost ?? ''}`
        : null;
    // `self`: an ignore rule matching our own nick or host cannot hide the row.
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
      notable: false, // status line
      text: `Disconnected from ${this.network.host}:${this.network.port} (${text})`,
    });
    this.ownQuitAnnounced = true;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer != null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /**
   * Consumes a pending SASL rejection at socket close (#617). Terminal only
   * once the streak runs out: where SASL is optional the server keeps the
   * connection, so one rejection does not prove why this socket died. The flag
   * is consumed either way.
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
   * Promotes a ban-classified ERROR to terminal at the close that follows it
   * (#651). Any later server line clears the flag ('raw' handler), so it is
   * still set only when the ERROR was the link's last line. No time window: a
   * blackholed ban closes minutes later, by ping timeout.
   */
  private maybePromoteServerBan(): void {
    if (this.pendingServerBan == null) return;
    this.terminalDisconnect = this.pendingServerBan;
    this.pendingServerBan = null;
  }

  /**
   * Stops retrying because policy refuses the connection (#616). The state must
   * be set: scheduleReconnectIfWarranted already announced 'reconnecting', and
   * a silent return would leave the network stuck there.
   */
  private stopReconnecting(reason: string): void {
    this.clearReconnectTimer();
    const text = `Not reconnecting automatically: ${reason}.`;
    this.publish({ type: 'error', target: this.serverTarget(), text });
    // 'error' level marks the system buffer unread, like "Auto-reconnect stopped".
    this.logNet(`Auto-reconnect blocked: ${reason}`, 'error');
    this.setState('disconnected', { error: text });
  }

  private scheduleReconnectIfWarranted(): void {
    if (this.disposed || this.intentionalDisconnect) return;
    if (this.reconnectTimer != null) return;
    if (this.terminalDisconnect) {
      // A manual reconnect rebuilds the connection and clears this.
      const text = `Not reconnecting automatically: ${this.terminalDisconnect}. Fix the issue and reconnect manually.`;
      this.publish({ type: 'error', target: this.serverTarget(), text });
      this.logNet(`Auto-reconnect stopped: ${this.terminalDisconnect}`, 'error');
      // Already 'disconnected' from the close; this adds the reason.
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
      notable: false, // status line, not counted as unread (#470)
      text: `Reconnecting in ${seconds}s (attempt ${attempt + 1})…`,
    };
    // Only the first status line of an outage is persisted; later ticks are
    // live-only, or a long outage writes a row per backoff tick.
    if (attempt === 0) this.publish(reconnectNotice);
    else this.publishEphemeral(reconnectNotice);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.intentionalDisconnect) return;
      // Staggered per destination host so backoffs elapsing together do not
      // flood one server (#236).
      connectScheduler.schedule(this.network.host, () => {
        if (this.disposed || this.intentionalDisconnect) return;
        // Asked here, not before the backoff, so the policy answer is current
        // when the socket would open (#616).
        let gate: { ok: true } | { ok: false; reason: string };
        try {
          gate = this.reconnectGate?.() ?? { ok: true as const };
        } catch (err) {
          // The gate reads the DB and can throw (SQLITE_BUSY, a closed handle). The
          // backoff timer is spent, so an escaped throw would strand the network on
          // 'reconnecting'. A failed read is not a refusal: re-arm.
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

  // chat.quit_message, or DEFAULT_QUIT_MESSAGE when blank. The registry default
  // is '' so the versioned default lives only here.
  private defaultQuitMessage(): string {
    const custom = effectiveSetting(this.network.user_id, 'chat.quit_message');
    return typeof custom === 'string' && custom.trim() ? custom : DEFAULT_QUIT_MESSAGE;
  }

  dispose(reason: string = 'network removed'): void {
    // DCC ends before `disposed` is set: publish() and publishEphemeral() return
    // silently after it, swallowing the chat-ended notice and a transfer's last
    // frame.
    this.dcc.teardownDccChats(reason);
    this.dcc.endDccSends();
    // A queued or downloading pack goes back to the front of its bot's queue
    // for the next connection (#1085).
    this.dcc.interruptXdcc();
    // DCC download sockets are independent of the IRC socket and would outlive it.
    this.dcc.cancelDccReceivers();
    this.dcc.endPassiveDccListens();
    // Before the flag: a queued user line is reported as not sent, which
    // publish() refuses afterwards.
    this.sendPacer.dispose();
    // Sends awaiting their echo end here while the frame can still be published,
    // so no device keeps a dimmed row.
    this.storeSentRows();
    // Deleting from a Map while iterating it is safe.
    for (const id of this.pendingSends.keys()) {
      this.endPending(id, this.pendingEchoTimers.has(id));
    }
    this.clearTyping();
    this.metadata.flushMetadataCache();
    this.disposed = true;
    this.clearReconnectTimer();
    this.stopLagPinger();
    this.cancelPendingConnectCommands();
    this.dcc.stallPendingDccResumes();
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

  // `WAIT <seconds>` lines (1–600) hold the lines after them that long after the
  // line before was actually sent (#1149). Only connect commands wait, not the
  // rest of the queue.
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
          if (this.presence.takeRawMonitor(line)) continue;
          // A METADATA * CLEAR here is the user's like any other (#1189).
          const onMetadataSent = this.metadata.noteRawMetadata(line, 'user');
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
            // IDENTIFY before JOIN, both before anything a client says meanwhile.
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
      // c.user.nick lags during the 'connected' dispatch that triggers this
      // snapshot; currentNick is server-tracked (#362).
      nick: this.currentNick || this.network.nick,
      userModes: [...this.userModes].join(''),
      lagMs: this.lagMs,
      // Kept current by `send-queue` frames (#1149).
      sendQueueWaiting: this.sendQueueWaiting,
      // Kept current by `send-pending` and `send-pending-done` frames (#1326).
      sendPending: [...this.pendingSends.values()],
      // Null without draft/multiline (#381).
      multilineLimits: this.multilineLimits(),
      // Stored ISUPPORT CASEMAPPING, or null when never declared (legacy fold)
      // (#1425). Kept current by `casemapping` frames.
      casemapping: networkCasemapping(this.network.id),
      // Null until the registration burst ends; then sent as a `mode-spec` frame,
      // since 005 follows the 001 that pushes this (#727).
      modeSpec: this.clientModeSpec(),
      // Kept current by `react-support` (#1101).
      ...this.clientTagSupport(),
      // Kept current by `line-budget` (#1043).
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
        // Null for a joined channel whose row was lost (CLIENT_PROTOCOL §5.2).
        bufferId: joinedChannelBufferId(this.network.user_id, this.network.id, ch.name) ?? null,
        topic: ch.topic,
        topicSetBy: ch.topicSetBy ?? null,
        topicSetAt: ch.topicSetAt ?? null,
        modes: [...(ch.modes || [])].join(''),
        modeParams: Object.fromEntries(ch.modeParams ?? []),
        createdAt: ch.createdAt ?? null,
        // Members are never in the snapshot (#1292): on a large account the frame
        // exceeded the 1 MiB URLSessionWebSocketTask default. They arrive as a `names`
        // frame on first hydration; `membersPending` tells clients to keep what they have.
        members: [],
        membersPending: true,
        metadata: channelMetadataView(ch.metadata ?? {}, avatarClientUrl),
      })),
      // Keyed by lowercase nick; kept current by `user-metadata` frames (#607).
      // metadataLimits is null when the network has no metadata support.
      userMetadata: Object.fromEntries(
        this.metadata
          .snapshotRecords()
          .map(([lower, record]) => [lower, userMetadataView(record, avatarClientUrl)]),
      ),
      metadataLimits: this.metadata.metadataLimits(),
      // Keyed by lowercase nick. Filtered to tracked peers so closed-DM rows don't leak.
      peerPresence: Object.fromEntries(
        listPeerPresenceForNetwork(this.network.id)
          .filter((row): row is PeerPresence => {
            if (row == null) return false;
            const lower = row.nick.toLowerCase();
            return this.presence.isTracked(lower);
          })
          .map((row) => [row.nick.toLowerCase(), row]),
      ),
      // Lowercase nick → services account, for tracked DM peers known to be logged
      // in (#646). Kept current by `peer-account` frames.
      peerAccounts: this.presence.peerAccountsView(),
    };
  }
}
