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

// Caps the total lines replayed on one attach, so a user in many buffers cannot stall the event loop.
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
    const isoA = this.parseTimestampBound(msg.params[1] || '', 'first');
    if (isoA === null) return;
    const isoB = this.parseTimestampBound(msg.params[2] || '', 'second');
    if (isoB === null) return;
    const limit = this.parseChatHistoryLimit('TARGETS', msg.params[3] ?? '');
    if (limit === null) return;
    // Closed buffers are excluded, matching the playback burst.
    const closed = closedFoldedSetForNetwork(this.session.networkId);
    // The set holds per-network target_folded values (#707), so the probe must fold the same way,
    // or a closed buffer whose fold differs from its lowercase form is offered again.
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

  // Time bounds are exclusive, mirroring soju's LoadBeforeTime/LoadAfterTime. Results are oldest-first.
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
    const withoutSelf = !this.replaysSelfLine(isChannelName(target), target);
    // Only LATEST's bound can be `*`, which reads as null (unbounded).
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
        // Ascending bounds give the earliest `limit` rows, descending the most recent (soju semantics).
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

  // The event rows a draft/event-playback client's history windows also hold: all but a JOIN,
  // PART, QUIT or NICK from the current nick, or a KICK of it.
  private historyEvents(): HistoryEvents | null {
    if (!this.session.caps.has(CAP_EVENT_PLAYBACK)) return null;
    return { me: this.session.currentNick() || this.session.network?.nick || null };
  }

  // Reactions replay as TAGMSGs (#991) only to a client with draft/event-playback and
  // message-tags, as in soju. Attach playback never replays them.
  private replaysReactions(): boolean {
    return this.session.caps.has(CAP_EVENT_PLAYBACK) && this.session.caps.has('message-tags');
  }

  // Parses `*` (LATEST only) or `timestamp=<iso>`. Writes a FAIL and returns null on error.
  // INVALID_MSGREFTYPE is a well-formed but unsupported reftype (msgid) and takes
  // `<command> <target> [context]`; INVALID_PARAMS is a malformed selector and takes no target.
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
    // TARGETS has no target argument; '*' holds the slot.
    const bound = this.parseChatHistoryBound('TARGETS', '*', boundStr, false, which);
    return bound && 'iso' in bound ? bound.iso : null;
  }

  private parseChatHistoryLimit(sub: string, limitStr: string): number | null {
    // Number('') is 0, so an empty limit is rejected explicitly. An explicit 0 is valid.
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
    // A draft/chathistory client fetches its own history, so replaying it here would show
    // every line twice. soju skips it the same way.
    if (this.session.caps.has(CAP_CHATHISTORY)) return;
    const limit = playbackLimit();
    if (limit <= 0) return;
    const conn = this.session.conn!;
    const targets: Array<{ target: string; isChannel: boolean }> = [];
    for (const ch of conn.channels.values()) targets.push({ target: ch.name, isChannel: true });
    const joined = new Set(Array.from(conn.channels.keys()));
    // listBuffersForNetwork orders by lastMessageAt DESC, so it is the recency source; the
    // registry decides closed-ness.
    const closed = closedFoldedSetForNetwork(this.session.networkId);
    const dms = listBuffersForNetwork(this.session.networkId)
      .filter((b) => !isChannelName(b.target) && !b.target.startsWith(':server:'))
      .filter((b) => !joined.has(b.target.toLowerCase()))
      // Fold as the set was built (per-network target_folded, #707).
      .filter((b) => !closed.has(foldTargetFor(this.session.networkId, b.target)))
      .slice(0, PLAYBACK_MAX_DM_BUFFERS);
    for (const b of dms) targets.push({ target: b.target, isChannel: false });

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

  // A stored event as the line the network sent, which is what soju replays. JOIN is the
  // plain form: an extended JOIN's realname is not stored, and goguma would take an empty
  // one as the user's. Null for a row missing what its line needs.
  private eventLine(
    row: MessageEvent,
    bufferTarget: string,
    tags: { time?: string; batchRef?: string },
  ): string | null {
    const nick = row.nick || '';
    if (!nick) return null;
    // Mode and topic rows keep no mask; the bare name is a valid source for a user or a
    // server. Guessing a server from a dot fails for one named `localhost` (#943).
    const source = row.userhost?.includes('!') ? row.userhost : nick;
    const head = `${this.session.formatTags(tags)}:${source}`;
    const text = row.text ?? '';
    // An empty reason is left off PART, QUIT and KICK. TOPIC keeps its trailing parameter:
    // an empty topic is a cleared one.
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

  // Whether a stored self line may be replayed. In a DM it is `:you PRIVMSG peer`, which a
  // client without znc.in/self-message or echo-message reads as an incoming PM; ZNC gates
  // the same way. Self lines to services are never replayed: they can hold credentials.
  private replaysSelfLine(isChannel: boolean, bufferTarget: string): boolean {
    if (isChannel) return true;
    return this.session.wantsSelfMessages() && !isServicesNick(bufferTarget);
  }

  private replayedSource(nick: string, userhost: string | null | undefined): string {
    return userhost && userhost.includes('!') ? userhost : `${nick}!${nick}@${SERVER_NAME}`;
  }

  // DM rows address inbound lines to the user and self lines to the peer, ZNC-style.
  private replayedTarget(
    self: boolean,
    isChannel: boolean,
    bufferTarget: string,
    selfNick: string,
  ): string {
    return isChannel || self ? bufferTarget : selfNick;
  }

  // A stored reaction as its TAGMSG (#991), or for a tombstone the TAGMSG that took it
  // back (#1009). No msgid: a reaction's own is not kept.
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
      // The query returns reaction rows only for a client that takes them (replaysReactions).
      if (isHistoryReaction(row)) {
        out.push(this.reactionLine(row, bufferTarget, isChannel, selfNick, opts.batchRef));
        continue;
      }
      // The query returns event rows only for a draft/event-playback client.
      if (HISTORY_EVENT_TYPES.includes(row.type)) {
        const line = this.eventLine(row, bufferTarget, { time: row.time, batchRef: opts.batchRef });
        if (line) out.push(line);
        continue;
      }
      if (row.type !== 'message' && row.type !== 'action' && row.type !== 'notice') continue;
      // `fromIgnored` is not filtered: the live relay passes ignored senders through, and
      // playback matches it.
      if (row.mirrored || !row.text) continue;
      if (row.self && !this.replaysSelfLine(isChannel, bufferTarget)) continue;
      const prefix = this.replayedSource(row.nick || 'unknown', row.userhost);
      // A line sent to the user alone and filed in this channel (+channel-context, #1614)
      // replays to their nick, naming the channel. As a channel line it would read as public.
      const aside = !!row.private && isChannel && !row.self;
      const target = aside
        ? selfNick
        : this.replayedTarget(row.self, isChannel, bufferTarget, selfNick);
      const cmd = row.type === 'notice' ? 'NOTICE' : 'PRIVMSG';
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
            // A reply names its parent (#991), except on an E2E line, whose parent replays
            // without a msgid.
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
