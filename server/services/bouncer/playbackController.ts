// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { IrcConnection } from '../irc/ircConnection.js';
import type { Network } from '../../db/networks.js';
import { closedFoldedSetForNetwork, foldTargetFor } from '../../db/buffers.js';
import {
  HISTORY_EVENT_TYPES,
  listBuffersForNetwork,
  listRecentMessages,
  isHistoryReaction,
  loadHistoryWindow,
  listActiveTargetsInWindow,
  type HistoryEvents,
  type HistoryReaction,
  type HistoryRow,
  type MessageEvent,
} from '../../db/messages.js';
import { isServicesNick } from '../../utils/servicesNick.js';
import {
  SERVER_NAME,
  CAP_CHATHISTORY,
  CAP_EVENT_PLAYBACK,
  MAX_CHATHISTORY,
  PLAYBACK_MAX_DM_BUFFERS,
} from './constants.js';
import type { ParsedClientLine } from './clientLine.js';
import {
  toIrcTime,
  isValidServerTime,
  type ChatBound,
  isChannelName,
  networkMsgid,
  type ReplayTags,
  channelContextTags,
  replyTags,
  storedTags,
} from './lineTags.js';

function playbackLimit(): number {
  const n = Number(process.env.LURKER_BOUNCER_PLAYBACK);
  if (!Number.isFinite(n) || n < 0) return 50;
  return Math.min(1000, Math.floor(n));
}

// Ceiling on the TOTAL lines replayed across all buffers on a single attach, so
// a user in many buffers can't stall the shared event loop. Generous — only
// pathological cases hit it.
export function maxTotalPlaybackLines(): number {
  const n = Number(process.env.LURKER_BOUNCER_MAX_PLAYBACK_TOTAL);
  if (!Number.isFinite(n) || n <= 0) return 10000;
  return Math.floor(n);
}

/** What playback needs of the session it belongs to. */
export interface PlaybackHost {
  readonly caps: ReadonlySet<string>;
  readonly networkId: number;
  readonly clientNick: string | null;
  readonly conn: IrcConnection | null;
  readonly network: Network | null;
  readonly isControl: boolean;
  write(line: string, relayedAt?: Date): void;
  numeric(code: string, params: string): void;
  currentNick(): string | null;
  withBatch(type: string, params: string[], fn: (ref: string | null) => void): void;
  formatTags(opts: ReplayTags): string;
  messageLines(
    head: string,
    bodies: string[],
    tags: ReplayTags,
    everyLine?: Array<[string, string]>,
  ): string[];
  wantsSelfMessages(): boolean;
}

/** One bouncer session's stored history as client lines: the burst a client
 *  gets on attach, and its CHATHISTORY requests. */
export class PlaybackController {
  constructor(private readonly session: PlaybackHost) {}

  // --- CHATHISTORY (draft/chathistory) ---------------------------------------

  handleChatHistory(msg: ParsedClientLine): void {
    const sub = (msg.params[0] || '').toUpperCase();
    // History is per-network; a control connection has no bound buffers.
    if (this.session.isControl || !this.session.networkId) {
      this.session.write(
        `:${SERVER_NAME} FAIL CHATHISTORY INVALID_TARGET ${sub || '*'} ${msg.params[1] || '*'} :Cannot fetch chat history on the bouncer connection`,
      );
      return;
    }
    if (sub === 'TARGETS') {
      this.handleChatHistoryTargets(msg);
      return;
    }
    if (!['BEFORE', 'AFTER', 'LATEST', 'AROUND', 'BETWEEN'].includes(sub)) {
      this.session.write(
        `:${SERVER_NAME} FAIL CHATHISTORY INVALID_PARAMS ${sub || '*'} :Unknown command`,
      );
      return;
    }
    const target = msg.params[1] || '';
    if (!target) {
      this.session.numeric('461', 'CHATHISTORY :Not enough parameters');
      return;
    }
    const isBetween = sub === 'BETWEEN';
    const limit = this.parseChatHistoryLimit(sub, msg.params[isBetween ? 4 : 3] ?? '');
    if (limit === null) return;
    const bound0 = this.parseChatHistoryBound(
      sub,
      target,
      msg.params[2] || '',
      sub === 'LATEST',
      'first',
    );
    if (!bound0) return;
    let bound1: ChatBound | null = null;
    if (isBetween) {
      bound1 = this.parseChatHistoryBound(sub, target, msg.params[3] || '', false, 'second');
      if (!bound1) return;
    }
    const rows = this.loadChatHistory(sub, target, bound0, bound1, limit);
    this.sendChatHistoryBatch(target, rows);
  }

  private handleChatHistoryTargets(msg: ParsedClientLine): void {
    // TARGETS has no <target>; two timestamp bounds + limit (timestamp-only).
    const isoA = this.parseTimestampBound(msg.params[1] || '', 'first');
    if (isoA === null) return;
    const isoB = this.parseTimestampBound(msg.params[2] || '', 'second');
    if (isoB === null) return;
    const limit = this.parseChatHistoryLimit('TARGETS', msg.params[3] ?? '');
    if (limit === null) return;
    // Closed buffers are excluded, matching the playback burst — before the
    // buffers registry this path enumerated straight from messages and offered
    // conversations the user had closed everywhere else.
    const closed = closedFoldedSetForNetwork(this.session.networkId);
    // The set holds target_folded values — per-network folds since #707, so
    // the probe must fold the same way or a closed 'foo[m]' (stored 'foo{m}'
    // on an rfc1459 network) slips past and gets re-offered.
    const targets = listActiveTargetsInWindow(this.session.networkId, isoA, isoB, limit, {
      events: this.historyEvents(),
      reactions: this.replaysReactions(),
      withoutSelfInDms: !this.session.wantsSelfMessages(),
    }).filter((t) => !closed.has(foldTargetFor(this.session.networkId, t.target)));
    this.session.withBatch('draft/chathistory-targets', [], (ref) => {
      const tag = ref ? `@batch=${ref} ` : '';
      for (const t of targets) {
        this.session.write(
          `${tag}:${SERVER_NAME} CHATHISTORY TARGETS ${t.target} ${toIrcTime(t.lastMessageAt)}`,
        );
      }
    });
  }

  // Map a subcommand + timestamp bound(s) + limit onto a message-store window
  // fetch (exclusive time bounds), mirroring soju's LoadBeforeTime/LoadAfterTime.
  // Results are always chronological, oldest-first.
  private loadChatHistory(
    sub: string,
    target: string,
    bound0: ChatBound,
    bound1: ChatBound | null,
    limit: number,
  ): HistoryRow[] {
    const nid = this.session.networkId;
    const events = this.historyEvents();
    const reactions = this.replaysReactions();
    // Our own lines this client won't be sent stay out of the window itself.
    const withoutSelf = !this.replaysSelfLine(isChannelName(target), target);
    // Only LATEST's bound can be `*` (unbounded); every other bound is a
    // timestamp by the time we get here (the parser rejects `*` elsewhere).
    const iso = (b: ChatBound): string | null => ('iso' in b ? b.iso : null);
    switch (sub) {
      case 'BEFORE':
        return loadHistoryWindow(nid, target, null, iso(bound0), limit, {
          newestFirst: true,
          events,
          reactions,
          withoutSelf,
        });
      case 'AFTER':
        return loadHistoryWindow(nid, target, iso(bound0), null, limit, {
          events,
          reactions,
          withoutSelf,
        });
      case 'LATEST':
        return loadHistoryWindow(nid, target, iso(bound0), null, limit, {
          newestFirst: true,
          events,
          reactions,
          withoutSelf,
        });
      case 'AROUND': {
        // Split the limit around the point: newest half before, earliest after.
        const afterLimit = Math.floor(limit / 2);
        const older = loadHistoryWindow(nid, target, null, iso(bound0), limit - afterLimit, {
          newestFirst: true,
          events,
          reactions,
          withoutSelf,
        });
        const newer = loadHistoryWindow(nid, target, iso(bound0), null, afterLimit, {
          events,
          reactions,
          withoutSelf,
        });
        return [...older, ...newer];
      }
      case 'BETWEEN': {
        // Order the two time bounds; ascending → earliest `limit` in the window,
        // descending → most recent (soju semantics); always emit oldest-first.
        const a = iso(bound0);
        const b = iso(bound1!);
        const ascending = (a ?? '') <= (b ?? '');
        return loadHistoryWindow(nid, target, ascending ? a : b, ascending ? b : a, limit, {
          newestFirst: !ascending,
          events,
          reactions,
          withoutSelf,
        });
      }
    }
    return [];
  }

  private sendChatHistoryBatch(target: string, rows: HistoryRow[]): void {
    this.session.withBatch('chathistory', [target], (ref) => {
      const lines = this.playbackLines(rows, target, isChannelName(target), {
        batchRef: ref ?? undefined,
      });
      for (const line of lines) this.session.write(line);
    });
  }

  // For a draft/event-playback client, the event rows its history windows also
  // hold (see historyFilter): everything but those naming our current nick.
  private historyEvents(): HistoryEvents | null {
    if (!this.session.caps.has(CAP_EVENT_PLAYBACK)) return null;
    return { me: this.session.currentNick() || this.session.network?.nick || null };
  }

  // Whether this client's history windows hold the reactions made in them, as
  // TAGMSGs (#991). soju's rule: its store keeps a reaction TAGMSG with no text,
  // and a window without draft/event-playback takes only rows with text
  // (database/sqlite.go `m.text IS NOT NULL`), so only an event-playback client
  // gets them — goguma and halloy ask for it. And a TAGMSG never goes to a client
  // without message-tags (downstream.go SendMessage). Attach playback never
  // replays them, as soju's backlog doesn't (it loads without Events).
  private replaysReactions(): boolean {
    return this.session.caps.has(CAP_EVENT_PLAYBACK) && this.session.caps.has('message-tags');
  }

  // Parse a CHATHISTORY selector — `*` (LATEST only) or `timestamp=<iso>`. msgid
  // selectors are deliberately rejected (see the ChatBound type). Writes a FAIL
  // and returns null on error.
  //
  // The spec separates two failure modes and we honor the distinction, because a
  // client probing for msgid support reads the code to decide what to do next:
  //   INVALID_MSGREFTYPE — a well-formed `<reftype>=<value>` we don't implement.
  //     Retrying with different syntax will never help; use timestamp instead.
  //   INVALID_PARAMS — the selector is malformed (unparseable timestamp value, or
  //     not a `key=value` selector at all). A syntax error the client can fix.
  // Reporting the first as the second is a lie that hides the real reason, and
  // it's the kind of thing a conformance-minded onlooker checks.
  //
  // The two codes also take DIFFERENT parameter layouts, which is easy to get
  // wrong: INVALID_MSGREFTYPE is `<command> <target> [context]` while
  // INVALID_PARAMS is `<command> [timestamp]` with NO target. So `target` is
  // only ever emitted on the msgreftype path. TARGETS has no target argument at
  // all and passes '*', keeping the parameter count stable so a client reading
  // positionally can't mistake the bound for a buffer name.
  private parseChatHistoryBound(
    sub: string,
    target: string,
    boundStr: string,
    allowStar: boolean,
    which: 'first' | 'second',
  ): ChatBound | null {
    if (allowStar && boundStr === '*') return { star: true };
    const eq = boundStr.indexOf('=');
    const reftype = eq === -1 ? '' : boundStr.slice(0, eq);
    if (reftype && reftype !== 'timestamp') {
      // Known-shaped selector, unsupported type — `msgid=` today. We advertise
      // MSGREFTYPES=timestamp; see the ChatBound notes for why msgid isn't there.
      this.session.write(
        `:${SERVER_NAME} FAIL CHATHISTORY INVALID_MSGREFTYPE ${sub} ${target || '*'} ${boundStr} :Unsupported message reference type`,
      );
      return null;
    }
    if (reftype === 'timestamp' && isValidServerTime(boundStr.slice(eq + 1))) {
      return { iso: boundStr.slice(eq + 1) };
    }
    this.session.write(
      `:${SERVER_NAME} FAIL CHATHISTORY INVALID_PARAMS ${sub} ${boundStr} :Invalid ${which} bound`,
    );
    return null;
  }

  private parseTimestampBound(boundStr: string, which: 'first' | 'second'): string | null {
    // TARGETS takes no target argument — '*' holds the slot (see parseChatHistoryBound).
    const bound = this.parseChatHistoryBound('TARGETS', '*', boundStr, false, which);
    return bound && 'iso' in bound ? bound.iso : null;
  }

  private parseChatHistoryLimit(sub: string, limitStr: string): number | null {
    // A missing/empty limit is a param error (Number('') === 0 would otherwise
    // silently become an empty-batch request); an explicit 0 is valid.
    const n = Number(limitStr);
    if (limitStr.trim() === '' || !Number.isInteger(n) || n < 0 || n > MAX_CHATHISTORY) {
      this.session.write(
        `:${SERVER_NAME} FAIL CHATHISTORY INVALID_PARAMS ${sub} ${limitStr} :Invalid limit`,
      );
      return null;
    }
    return n;
  }

  sendPlayback(): void {
    // A draft/chathistory client fetches its own history, so replaying it here
    // shows every line twice. soju skips it the same way (downstream.go:1841).
    if (this.session.caps.has(CAP_CHATHISTORY)) return;
    const limit = playbackLimit();
    if (limit <= 0) return;
    const conn = this.session.conn!;
    const targets: Array<{ target: string; isChannel: boolean }> = [];
    for (const ch of conn.channels.values()) targets.push({ target: ch.name, isChannel: true });
    const joined = new Set(Array.from(conn.channels.keys()));
    // One registry query for the whole closed set instead of one per candidate
    // buffer; listBuffersForNetwork (messages-derived) is already ORDER BY
    // lastMessageAt DESC, so it stays the recency source — the registry decides
    // closed-ness.
    const closed = closedFoldedSetForNetwork(this.session.networkId);
    const dms = listBuffersForNetwork(this.session.networkId)
      .filter((b) => !isChannelName(b.target) && !b.target.startsWith(':server:'))
      .filter((b) => !joined.has(b.target.toLowerCase()))
      // Fold like the set was built (per-network target_folded, #707) — the
      // legacy lowercase probe replays closed DMs on every attach once the
      // folds diverge, the exact pre-registry regression this filter stops.
      .filter((b) => !closed.has(foldTargetFor(this.session.networkId, b.target)))
      .slice(0, PLAYBACK_MAX_DM_BUFFERS);
    for (const b of dms) targets.push({ target: b.target, isChannel: false });

    // Bound the total burst: a user in very many buffers (or a high per-buffer
    // limit) could otherwise stall the shared event loop on attach.
    let budget = maxTotalPlaybackLines();
    for (const { target, isChannel } of targets) {
      if (budget <= 0) break;
      const rows = listRecentMessages(this.session.networkId, target, limit);
      for (const line of this.playbackLines(rows, target, isChannel)) {
        this.session.write(line);
        if (--budget <= 0) break;
      }
    }
  }

  // A stored event as the line the network sent it as, which is what soju
  // replays. The JOIN is the plain form: an extended JOIN's realname isn't
  // stored, and goguma would take an empty one as the user's. A row missing
  // what its line needs gives none.
  private eventLine(
    row: MessageEvent,
    bufferTarget: string,
    tags: { time?: string; batchRef?: string },
  ): string | null {
    const nick = row.nick || '';
    if (!nick) return null;
    // Without a stored mask (mode and topic rows keep none), the bare name: a
    // valid source for a user or a server alike, which is how a server sends
    // its own MODE. Guessing a server from a dot fails for one named `localhost`
    // (Copilot, #943).
    const source = row.userhost?.includes('!') ? row.userhost : nick;
    const head = `${this.session.formatTags(tags)}:${source}`;
    const text = row.text ?? '';
    // A reason is optional on PART, QUIT and KICK, so an empty one is left off
    // rather than sent as an empty trailing parameter. TOPIC keeps its: an empty
    // topic is a cleared one.
    const reason = text ? ` :${text}` : '';
    switch (row.type) {
      case 'join':
        return `${head} JOIN ${bufferTarget}`;
      case 'part':
        return `${head} PART ${bufferTarget}${reason}`;
      case 'quit':
        return `${head} QUIT${reason}`;
      case 'nick':
        return typeof row.newNick === 'string' && row.newNick
          ? `${head} NICK ${row.newNick}`
          : null;
      case 'kick':
        return typeof row.kicked === 'string' && row.kicked
          ? `${head} KICK ${bufferTarget} ${row.kicked}${reason}`
          : null;
      case 'mode':
        return text ? `${head} MODE ${bufferTarget} ${text}` : null;
      case 'topic':
        return `${head} TOPIC ${bufferTarget} :${text}`;
    }
    return null;
  }

  // Whether a stored line from us in a DM may be replayed to this client, and
  // how any replayed line is addressed. Shared by messages and reactions: a
  // reaction is a line from its sender to the buffer, like a message.
  //
  // A self-message in a DM is `:you PRIVMSG peer` — a shape only clients
  // that negotiated znc.in/self-message (or echo-message) can attribute
  // correctly. Anything else (e.g. mIRC) misreads it as an INCOMING PM
  // "from you", which confuses query windows and trips auto-responders.
  // ZNC gates on the same caps. Channel self-lines are safe for everyone.
  //
  // Never replay your OWN lines to services (NickServ/ChanServ/…) even to
  // capable clients: that's where credentials live (IDENTIFY from a
  // client's perform), and each reconnect would replay them into that
  // client's logs. The services' replies still play back normally.
  private replaysSelfLine(isChannel: boolean, bufferTarget: string): boolean {
    if (isChannel) return true;
    return this.session.wantsSelfMessages() && !isServicesNick(bufferTarget);
  }

  private replayedSource(nick: string, userhost: string | null | undefined): string {
    return userhost && userhost.includes('!') ? userhost : `${nick}!${nick}@${SERVER_NAME}`;
  }

  // Channel rows keep the channel as the target; DM rows address inbound
  // lines to us and outbound (self) lines to the peer, ZNC-style.
  private replayedTarget(
    self: boolean,
    isChannel: boolean,
    bufferTarget: string,
    selfNick: string,
  ): string {
    return isChannel || self ? bufferTarget : selfNick;
  }

  // A stored reaction as the TAGMSG that made it (#991): its value, and the
  // reply tags naming the line it's on — or, for a tombstone's event, the
  // TAGMSG that took it back (#1009). No msgid — a reaction's own isn't kept.
  // Only ever here for a message-tags client (replaysReactions decides), the
  // only kind a TAGMSG can reach.
  private reactionLine(
    r: HistoryReaction,
    bufferTarget: string,
    isChannel: boolean,
    selfNick: string,
    batchRef: string | undefined,
  ): string {
    const tags = this.session.formatTags({
      time: r.time,
      batchRef,
      clientTags: [
        [r.unreact ? '+draft/unreact' : '+draft/react', r.value],
        ...replyTags(r.parentMsgid),
      ],
    });
    const target = this.replayedTarget(r.self, isChannel, bufferTarget, selfNick);
    return `${tags}:${this.replayedSource(r.nick, r.userhost)} TAGMSG ${target}`;
  }

  private playbackLines(
    rows: HistoryRow[],
    bufferTarget: string,
    isChannel: boolean,
    opts: { batchRef?: string } = {},
  ): string[] {
    const out: string[] = [];
    const selfNick = this.session.currentNick() || this.session.clientNick || '*';
    for (const row of rows) {
      // Reaction rows are here only for a client that takes them: the query
      // decides (replaysReactions).
      if (isHistoryReaction(row)) {
        out.push(this.reactionLine(row, bufferTarget, isChannel, selfNick, opts.batchRef));
        continue;
      }
      // Event rows are here only for a draft/event-playback client: the query
      // decides (historyFilter).
      if (HISTORY_EVENT_TYPES.includes(row.type)) {
        const line = this.eventLine(row, bufferTarget, { time: row.time, batchRef: opts.batchRef });
        if (line) out.push(line);
        continue;
      }
      if (row.type !== 'message' && row.type !== 'action' && row.type !== 'notice') continue;
      // Note: `fromIgnored` is deliberately NOT filtered here — the live relay
      // passes ignored senders through (ignore is a client-side Lurker feature,
      // not the bouncer's job), so playback stays consistent with it rather
      // than hiding in history what the client will then see live.
      if (row.mirrored || !row.text) continue;
      if (row.self && !this.replaysSelfLine(isChannel, bufferTarget)) continue;
      const prefix = this.replayedSource(row.nick || 'unknown', row.userhost);
      // A line sent to the user alone and filed in this channel
      // (+channel-context, #1614) is replayed as it came: to their nick,
      // naming the channel. As a channel line it would read as said in public.
      const aside = !!row.private && isChannel && !row.self;
      const target = aside
        ? selfNick
        : this.replayedTarget(row.self, isChannel, bufferTarget, selfNick);
      const cmd = row.type === 'notice' ? 'NOTICE' : 'PRIVMSG';
      // Persisted multiline bodies (IRCv3 draft/multiline) become one playback
      // line per row line; ACTION collapses to a single line.
      const bodies =
        row.type === 'action'
          ? [`\u0001ACTION ${row.text.replace(/\n/g, ' ')}\u0001`]
          : row.text.split('\n');
      out.push(
        ...this.session.messageLines(
          `:${prefix} ${cmd} ${target}`,
          bodies,
          {
            time: row.time,
            msgid: networkMsgid(row),
            batchRef: opts.batchRef,
            // A reply names the line it answers, as its sender tagged it (#991) —
            // not on an E2E line, whose parent history replays without a msgid.
            // Then the tags kept with the line, which a live one came with.
            clientTags: [
              ...(row.replyMsgid && !row.e2e ? replyTags(row.replyMsgid) : []),
              ...storedTags(row.tags),
            ],
          },
          aside ? channelContextTags(bufferTarget) : undefined,
        ),
      );
    }
    return out;
  }
}
