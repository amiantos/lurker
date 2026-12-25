// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Routes each server reply to whoever asked: Lurker itself, the user, or a
// bouncer client (#931). A query not sent through send() (a bare client.raw)
// isn't tracked, and its replies are taken for another query's.

import { ircLineParser } from 'irc-framework';
import { isChannelTarget } from '../../../shared/channels.js';
import { envInt } from '../../utils/envInt.js';

export interface ReplyClient {
  /** Lines the network sent earlier that answer this client's query (a MODE #chan). */
  replyFromCache(lines: string[]): void;
  /** The query ended without its reply: its end numeric, before the text. */
  replyAborted(numeric: string, params: string[]): void;
  /**
   * For an in-process asker (modeList.ts), which has no socket. A bouncer
   * client relays through its own raw listener instead.
   */
  onReply?(command: string, params: string[]): void;
}

export type Asker = 'lurker' | 'user' | ReplyClient;

/**
 * `unasked`: the line answers no query (a PRIVMSG, the NAMES a JOIN brings).
 * `nobody`: a reply to a query nobody here waits on (a detached client's).
 */
export type ReplyOwner = Asker | 'unasked' | 'nobody';

// `postponed`: the server put the query off (a 774 for a SYNC).
export type QueryEnd = 'replied' | 'postponed' | 'error' | 'timeout';

import type { SendHandle, SendPriority, WriteOptions } from './sendPacer.js';

export type Written = SendHandle;

/** A `lurker` asker's priority defaults to `low`. */
export type SendOptions = Pick<WriteOptions, 'onSent' | 'onDropped' | 'priority' | 'unpaced'> & {
  /** `by` is the numeric that ended it, when an error did. */
  onEnd?: (how: QueryEnd, by?: string) => void;
  /** Read back as `lineTag`. */
  tag?: string;
};

export interface ReplyRouterOptions {
  /** A function makes the line when it goes, which may be behind a queue (#1149). */
  write(
    line: string | (() => string),
    onSent?: (at: number) => void,
    onDropped?: () => void,
    priority?: SendPriority,
    unpaced?: boolean,
  ): Written | void;
  /** A query that can't go out ends at once. */
  canSend(): boolean;
  fold(name: string): string;
  isJoined(channel: string): boolean;
  ownNick(): string;
  /** CHANMODES A, and PREFIX. */
  listModes(): Set<string>;
  prefixModes(): Set<string>;
  /** For tests. */
  timeoutMs?: number;
  settleMs?: number;
}

// Silence, not age: a full LIST on Libera runs for minutes. soju also gives up
// after 30 s.
const QUERY_TIMEOUT_MS = 30_000;
// How long an ended query keeps its claim on the line right after it: the 329
// after a 324, the 318 after a 401. Servers write the pair together, so this
// only bounds the wait on a quiet connection.
const SETTLE_MS = 1_000;

// Any 3xx naming the nick asked about is part of its WHOIS except these: ircds
// add WHOIS lines of their own (UnrealIRCd's 310, InspIRCd's 343 and 344,
// solanum's 337), so an allow-list would leak whatever it misses.
const NOT_WHOIS = new Set([
  '302',
  '303',
  '305',
  '306',
  '314',
  '315',
  '321',
  '322',
  '323',
  '324',
  '329',
  '331',
  '332',
  '333',
  '341',
  '346',
  '347',
  '348',
  '349',
  '352',
  '353',
  '354',
  '366',
  '367',
  '368',
  '369',
]);
// WHOIS lines outside 3xx: certfp, ASN, TLS, metadata.
const WHOIS_OTHER_REPLIES = new Set(['276', '569', '671', '760']);

function isWhoisReply(command: string): boolean {
  return (/^3\d\d$/.test(command) && !NOT_WHOIS.has(command)) || WHOIS_OTHER_REPLIES.has(command);
}
const WHOWAS_REPLIES = new Set(['312', '314', '330', '338']);
const LIST_MODE_NUMERICS: Record<string, { item: string; end: string } | undefined> = {
  b: { item: '367', end: '368' },
  e: { item: '348', end: '349' },
  I: { item: '346', end: '347' },
  q: { item: '728', end: '729' },
};

/** Null for a list this router can't track. */
export function listModeNumerics(letter: string): { item: string; end: string } | null {
  return Object.hasOwn(LIST_MODE_NUMERICS, letter) ? (LIST_MODE_NUMERICS[letter] ?? null) : null;
}
// Errors that name the command they refuse, and errors that name its target.
const COMMAND_ERRORS = new Set(['263', '400', '421', '461']);
const TARGET_ERRORS = new Set(['401', '402', '403', '407', '442', '476', '479', '482']);
// Lines that only ever answer a query; any other can come unasked (a JOIN's
// NAMES, a volunteered 324, a 301 for a PRIVMSG). Ircd-specific WHOIS lines are
// listed by number, since other 3xx (MOTD, 328, 396) come unasked.
const QUERY_ONLY = new Set([
  '276',
  '302',
  '303',
  '305',
  '306',
  '307',
  '310',
  '311',
  '312',
  '313',
  '314',
  '315',
  '317',
  '318',
  '319',
  '320',
  '321',
  '322',
  '323',
  '330',
  '335',
  '337',
  '338',
  '343',
  '344',
  '346',
  '347',
  '348',
  '349',
  '352',
  '354',
  '367',
  '368',
  '369',
  '378',
  '379',
  '406',
  '416',
  '671',
  '728',
  '729',
]);

type Form =
  | 'who'
  | 'whois'
  | 'whowas'
  | 'list'
  | 'names'
  | 'mode'
  | 'modelist'
  | 'umode'
  | 'topic'
  | 'ison'
  | 'userhost'
  | 'away'
  | 'accept'
  // draft/metadata-2: SUB/UNSUB answer with a 770/771, SUBS with a
  // `metadata-subs` batch, the rest with a `metadata` batch (a SET's single 761
  // comes bare on ergo). A 774 ends a SYNC the server postpones.
  | 'metadata'
  // draft/chathistory (#1283): answered by a `chathistory <target>` batch, or a
  // `draft/chathistory-targets` batch for TARGETS; a FAIL CHATHISTORY ends either.
  | 'chathistory';

// Kinds whose replies name nothing to match by (a 221 included): one waits for
// the last of its kind to be answered, as soju queues WHO and LIST. Solanum
// ignores a second LIST while one runs, and UnrealIRCd cancels the first.
const WAITS = new Set<Form>(['who', 'list', 'ison', 'userhost', 'umode', 'accept']);

// The end numeric a server may send right after an error ends a query: 401 then
// 318, 263 then 315.
const END_AFTER_ERROR: Partial<Record<Form, string>> = {
  who: '315',
  whois: '318',
  whowas: '369',
  list: '323',
  names: '366',
};

interface Spec {
  form: Form;
  // What a 461 or a 421 names.
  command: string;
  // Folded names the query's replies and errors carry.
  targets: Set<string>;
  // For WHOIS, the folded names a 318 ends it on: the last nick, or the list.
  ends: Set<string>;
  channel: string;
  letter: string;
  // A NAMES with no channel: every 353 is its.
  anyChannel: boolean;
  // What a client is sent if the query ends without its end numeric.
  abort: { numeric: string; params: string[] } | null;
  // Empty until the query's BATCH + has come; the matching BATCH - ends it.
  batchRef: string;
  // A METADATA query's subcommand.
  sub: string;
  // Batches nested in the query's own (a multiline message in a chathistory
  // batch): their lines are the query's too.
  inner: Set<string>;
}

interface Query extends Spec {
  // Null once a client detached.
  asker: Asker | null;
  build: () => string;
  heardAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  // A 301 counts for a WHOIS only once this is set.
  started: boolean;
  // Until the line has gone no reply can be its, its timeout isn't running,
  // and `written` takes it back out of the queue.
  sent: boolean;
  written: Written | null;
  onSent: ((at: number) => void) | undefined;
  onDropped: (() => void) | undefined;
  priority: SendPriority | undefined;
  onEnd: ((how: QueryEnd, by?: string) => void) | undefined;
  tag: string | undefined;
  /** Skips the send queue's clock (sendPacer.ts): the replies pace this one. */
  unpaced: boolean | undefined;
}

interface Settle {
  query: Query;
  wants: string;
  timer: ReturnType<typeof setTimeout> | null;
}

function batchTagOf(line: string): string | undefined {
  if (!line.startsWith('@')) return undefined;
  const end = line.indexOf(' ');
  const tags = line.slice(1, end < 0 ? undefined : end).split(';');
  for (const tag of tags) {
    if (tag.startsWith('batch=')) return tag.slice('batch='.length) || undefined;
  }
  return undefined;
}

function spec(form: Form, command: string, fields: Partial<Spec> = {}): Spec {
  return {
    form,
    command,
    targets: new Set(),
    ends: new Set(),
    channel: '',
    letter: '',
    anyChannel: false,
    abort: null,
    batchRef: '',
    sub: '',
    inner: new Set(),
    ...fields,
  };
}

function isClient(asker: Asker | null): asker is ReplyClient {
  return asker !== null && typeof asker === 'object';
}

export class ReplyRouter {
  private readonly opts: ReplyRouterOptions;
  // Oldest first: a line goes to the oldest query it answers.
  private wire: Query[] = [];
  // Oldest first.
  private waiting: Query[] = [];
  // The query that ended on the last line, owed the line right after it.
  private settle: Settle | null = null;
  // Folded channel → the network's last 324 and 329 lines for it.
  private readonly modes = new Map<string, { mode: string; created: string | null }>();
  private lineBatch: string | undefined;
  /**
   * Whether the line just noted ended a query with no line before it (an empty
   * list). False for an end that follows an error: a 482, then the 349 some
   * servers still send (#315).
   */
  endedEmpty = false;
  /**
   * The `tag` of the query the line just noted is part of the reply to, its
   * end included, and the end that follows an error but not the error itself.
   */
  lineTag: string | null = null;
  // Batch reference → asker, for a query that timed out before its batch
  // closed: a late history line must not become live traffic.
  private readonly orphanBatches = new Map<string, Asker | null>();

  constructor(opts: ReplyRouterOptions) {
    this.opts = opts;
  }

  /**
   * A query may wait its turn, and `build` makes its line when it goes out
   * (#1149); anything else is written at once. `onEnd` never runs for a query
   * whose socket went first.
   */
  send(asker: Asker, line: string, build?: () => string, opts: SendOptions = {}): void {
    const { onSent, onDropped, priority, onEnd, unpaced, tag } = opts;
    const lane = priority ?? (asker === 'lurker' ? 'low' : undefined);
    const found = this.classify(line);
    if (!found) {
      this.opts.write(line, onSent, onDropped, lane, unpaced);
      return;
    }
    this.dispatch({
      ...found,
      asker,
      build: build ?? (() => line),
      heardAt: 0,
      timer: null,
      started: false,
      sent: false,
      written: null,
      onSent,
      onDropped,
      priority: lane,
      onEnd,
      tag,
      unpaced,
    });
  }

  /** Call for every server line, in order. */
  noteServerLine(line: string, command: string, params: string[], source?: string): ReplyOwner {
    this.noteModes(line, command, params, source);
    // A metadata query's replies are the lines tagged with its batch, not
    // whatever arrives while it's open.
    this.lineBatch = batchTagOf(line);
    this.endedEmpty = false;
    this.lineTag = null;
    let owner: ReplyOwner | undefined;
    const settle = this.settle;
    if (settle) {
      if (settle.timer) clearTimeout(settle.timer);
      this.settle = null;
      if (this.settles(settle, command, params)) {
        owner = settle.query.asker ?? 'nobody';
        this.lineTag = settle.query.tag ?? null;
      }
    }
    owner ??= this.claimOrphan(command, params);
    owner ??= this.claim(command, params);
    if (typeof owner === 'object') owner.onReply?.(command, params);
    // Only now, so a query sent here can't take the line it was sent after.
    if (settle) this.releaseWaiting();
    if (owner !== undefined) return owner;
    return QUERY_ONLY.has(command) ? 'nobody' : 'unasked';
  }

  /** The socket is gone. A client still waiting gets its end numeric. */
  reset(): void {
    const ended = [...(this.settle ? [this.settle.query] : []), ...this.wire, ...this.waiting];
    for (const query of this.wire) {
      if (query.timer) clearTimeout(query.timer);
      // Still queued: it must not go out on the next socket, where its reply
      // would be nobody's.
      if (query.written?.cancel()) query.onDropped?.();
      query.written = null;
    }
    if (this.settle?.timer) clearTimeout(this.settle.timer);
    this.wire = [];
    this.waiting = [];
    this.settle = null;
    this.modes.clear();
    this.orphanBatches.clear();
    for (const query of ended) this.abort(query);
  }

  /** A client detached. Replies to its queries already sent go nowhere. */
  dropClient(client: ReplyClient): void {
    this.waiting = this.waiting.filter((query) => query.asker !== client);
    let released = false;
    const queries = this.wire.slice();
    for (const query of queries) {
      if (query.asker !== client) continue;
      if (!query.sent) {
        query.written?.cancel();
        query.written = null;
        this.takeOffWire(query);
        released = true;
      } else {
        query.asker = null;
      }
    }
    if (this.settle?.query.asker === client) this.settle.query.asker = null;
    if (released) this.releaseWaiting();
  }

  private dispatch(query: Query): void {
    if (query.asker === null) return;
    if (this.answerFromCache(query)) return;
    // Lurker's own unsent query of the kind this one would wait for steps
    // aside, so a client's WHO goes ahead of an away-sync WHO queued behind a
    // paste (#1149).
    const aside =
      query.asker === 'lurker'
        ? []
        : this.wire.filter(
            (other) => !other.sent && other.asker === 'lurker' && this.blocks(other, query),
          );
    for (const other of aside) {
      other.written?.cancel();
      other.written = null;
      this.takeOffWire(other);
    }
    this.dispatchNow(query);
    for (const other of aside) this.dispatch(other);
  }

  private dispatchNow(query: Query): void {
    if (this.mustWait(query)) {
      this.waiting.push(query);
      return;
    }
    if (!this.opts.canSend()) {
      this.abort(query);
      // The history gap-fill sends its next request from onEnd.
      query.onEnd?.('error');
      return;
    }
    // On the wire before it is sent, so what follows waits its turn.
    this.wire.push(query);
    const written = this.opts.write(
      query.build,
      (at) => {
        query.sent = true;
        query.written = null;
        query.heardAt = Date.now();
        // To the back: the wire is in the order lines went, which with the
        // queue's lanes is not the order they were handed over.
        const index = this.wire.indexOf(query);
        if (index !== -1) {
          this.wire.splice(index, 1);
          this.wire.push(query);
          this.armTimeout(query, this.timeoutMs());
        }
        query.onSent?.(at);
      },
      query.onDropped,
      query.priority,
      query.unpaced,
    );
    // A line with nothing ahead of it has gone by now.
    if (!query.sent) query.written = written ?? null;
  }

  // A settling query still blocks: the line after its end may yet come.
  private mustWait(query: Query): boolean {
    const ahead = this.settle ? [...this.wire, this.settle.query] : this.wire;
    return ahead.some((other) => this.blocks(other, query));
  }

  // A client's MODE #chan waits for one already asking about that channel,
  // whose reply then answers it from cache.
  private blocks(other: Query, query: Query): boolean {
    if (WAITS.has(query.form)) return other.form === query.form;
    if (query.form === 'mode' && isClient(query.asker)) {
      return (
        other.form === 'mode' && this.opts.fold(other.channel) === this.opts.fold(query.channel)
      );
    }
    return false;
  }

  private releaseWaiting(): void {
    if (this.waiting.length === 0) return;
    const waiting = this.waiting;
    this.waiting = [];
    for (const query of waiting) this.dispatch(query);
  }

  // A client's MODE #chan is answered with the network's last 324 and 329, as
  // soju and ZNC do. The user's isn't: the web app shows the network's reply.
  private answerFromCache(query: Query): boolean {
    if (query.form !== 'mode' || !isClient(query.asker)) return false;
    if (!this.opts.isJoined(query.channel)) return false;
    // A MODE for this channel may still be owed its 329: answered now, the
    // client would get half the reply.
    if (this.settle && this.blocks(this.settle.query, query)) return false;
    const cached = this.modes.get(this.opts.fold(query.channel));
    if (!cached) return false;
    query.asker.replyFromCache(cached.created ? [cached.mode, cached.created] : [cached.mode]);
    return true;
  }

  private armTimeout(query: Query, delay: number): void {
    query.timer = setTimeout(() => {
      query.timer = null;
      // A stall can run this timer before the lines that arrived during it,
      // which may be the reply.
      setImmediate(() => {
        if (!this.wire.includes(query)) return;
        const quiet = Date.now() - query.heardAt;
        const limit = this.timeoutMs();
        if (quiet < limit) {
          this.armTimeout(query, limit - quiet);
          return;
        }
        this.takeOffWire(query);
        if (query.batchRef) {
          if (this.orphanBatches.size >= 100) this.orphanBatches.clear();
          this.orphanBatches.set(query.batchRef, query.asker);
        }
        this.abort(query);
        query.onEnd?.('timeout');
        this.releaseWaiting();
      });
    }, delay);
    query.timer.unref?.();
  }

  private takeOffWire(query: Query): void {
    const index = this.wire.indexOf(query);
    if (index !== -1) this.wire.splice(index, 1);
    if (query.timer) clearTimeout(query.timer);
    query.timer = null;
  }

  // A line of a batch whose query timed out before the batch closed.
  private claimOrphan(command: string, params: string[]): ReplyOwner | undefined {
    if (this.orphanBatches.size === 0) return undefined;
    const ref =
      command === 'BATCH' && (params[0] ?? '').startsWith('-')
        ? (params[0] ?? '').slice(1)
        : this.lineBatch;
    if (!ref || !this.orphanBatches.has(ref)) return undefined;
    const asker = this.orphanBatches.get(ref) ?? null;
    if (command === 'BATCH') this.orphanBatches.delete(ref);
    return asker ?? 'nobody';
  }

  private claim(command: string, params: string[]): ReplyOwner | undefined {
    if (this.wire.length === 0) return undefined;
    for (const query of this.wire) {
      // An unsent query has no replies yet.
      if (!query.sent) continue;
      const role = this.roleOf(query, command, params);
      if (!role) continue;
      query.heardAt = Date.now();
      if (role === 'end' && !query.started) this.endedEmpty = true;
      this.lineTag = query.tag ?? null;
      query.started = true;
      if (role === 'end') {
        this.finish(
          query,
          this.trailerOf(query, command),
          command === '774' ? 'postponed' : 'replied',
        );
      }
      return query.asker ?? 'nobody';
    }
    for (const query of this.wire) {
      if (!query.sent) continue;
      if (!this.isErrorFor(query, command, params)) continue;
      this.finish(query, this.endAfterError(query), 'error', command);
      return query.asker ?? 'nobody';
    }
    return undefined;
  }

  // Take the query off the wire. If a line may still follow its end, it keeps a
  // claim on the next line, and what waits for it keeps waiting until then.
  private finish(query: Query, wants: string | null, how: QueryEnd, by?: string): void {
    this.takeOffWire(query);
    query.onEnd?.(how, by);
    if (!wants) {
      this.releaseWaiting();
      return;
    }
    const settle: Settle = { query, wants, timer: null };
    settle.timer = setTimeout(() => {
      settle.timer = null;
      // After whatever the loop has read, as in armTimeout.
      setImmediate(() => {
        if (this.settle !== settle) return;
        this.settle = null;
        this.releaseWaiting();
      });
    }, this.opts.settleMs ?? SETTLE_MS);
    settle.timer.unref?.();
    this.settle = settle;
  }

  private settles(settle: Settle, command: string, params: string[]): boolean {
    if (command !== settle.wants) return false;
    const { query } = settle;
    // A WHO's 315 can name `*` or a collapsed mask, and a 323 names nothing.
    if (query.form === 'who' || query.form === 'list') return true;
    const name = params[1] ?? '';
    if (name === '*') return true;
    const folded = this.opts.fold(name);
    return query.targets.has(folded) || query.ends.has(folded);
  }

  private trailerOf(query: Query, command: string): string | null {
    if (query.form === 'mode') return '329';
    if (query.form === 'topic' && command === '332') return '333';
    return null;
  }

  private endAfterError(query: Query): string | null {
    if (query.form === 'modelist') return LIST_MODE_NUMERICS[query.letter]?.end ?? null;
    return END_AFTER_ERROR[query.form] ?? null;
  }

  private roleOf(query: Query, command: string, params: string[]): 'body' | 'end' | null {
    const names = (i: number) => query.targets.has(this.opts.fold(params[i] ?? ''));
    switch (query.form) {
      case 'who':
        if (command === '352' || command === '354' || command === '416') return 'body';
        return command === '315' ? 'end' : null;
      case 'whois':
        if (command === '318') {
          if (query.ends.has(this.opts.fold(params[1] ?? ''))) return 'end';
          // InspIRCd ends each nick of `WHOIS a,b` with its own 318.
          return names(1) ? 'body' : null;
        }
        if (!isWhoisReply(command) || !names(1)) return null;
        // A PRIVMSG to someone away draws a 301 too. A WHOIS's lines start
        // with its 311, so a 301 before any of them isn't the WHOIS's.
        return command !== '301' || query.started ? 'body' : null;
      case 'whowas':
        if (command === '369') return names(1) ? 'end' : null;
        return WHOWAS_REPLIES.has(command) && names(1) ? 'body' : null;
      case 'list':
        if (command === '321' || command === '322') return 'body';
        return command === '323' ? 'end' : null;
      case 'names':
        if (command === '353') return query.anyChannel || names(2) ? 'body' : null;
        return command === '366' && names(1) ? 'end' : null;
      case 'mode':
        return command === '324' && names(1) ? 'end' : null;
      case 'modelist': {
        const numerics = LIST_MODE_NUMERICS[query.letter];
        if (!numerics || !names(1)) return null;
        if (command === numerics.item) return 'body';
        return command === numerics.end ? 'end' : null;
      }
      case 'umode':
        return command === '221' ? 'end' : null;
      case 'topic':
        return (command === '331' || command === '332') && names(1) ? 'end' : null;
      case 'ison':
        return command === '303' ? 'end' : null;
      case 'userhost':
        return command === '302' ? 'end' : null;
      case 'away':
        return command === '305' || command === '306' ? 'end' : null;
      case 'accept':
        if (command === '281') return 'body';
        return command === '282' ? 'end' : null;
      case 'metadata': {
        // Several METADATA queries can be on the wire at once (the user's
        // LIST, Lurker's SUB, a bouncer client's SYNC), so replies are matched
        // by subcommand and target.
        if (command === 'BATCH') {
          const ref = params[0] ?? '';
          const type = params[1] ?? '';
          if (ref.startsWith('+')) {
            if (query.batchRef) return null;
            const mine =
              (type === 'metadata-subs' && query.sub === 'SUBS') ||
              (type === 'metadata' &&
                (query.sub === 'GET' ||
                  query.sub === 'LIST' ||
                  query.sub === 'SYNC' ||
                  query.sub === 'CLEAR') &&
                names(2));
            if (!mine) return null;
            query.batchRef = ref.slice(1);
            return 'body';
          }
          return ref.startsWith('-') && query.batchRef === ref.slice(1) ? 'end' : null;
        }
        if (query.batchRef) {
          // Lines tagged with the batch's reference are the query's. A bare
          // line while the batch is open is someone else's.
          if (this.lineBatch !== query.batchRef) return null;
          return command === '761' ||
            command === '766' ||
            command === '772' ||
            command === 'METADATA'
            ? 'body'
            : null;
        }
        // A bare 761/766 naming the target is a SET's whole reply.
        if ((command === '761' || command === '766') && query.sub === 'SET') {
          return names(1) ? 'end' : null;
        }
        if (command === '770') return query.sub === 'SUB' ? 'end' : null;
        if (command === '771') return query.sub === 'UNSUB' ? 'end' : null;
        // RPL_METADATASYNCLATER for a SYNC's target: the sync is postponed.
        if (command === '774') return query.sub === 'SYNC' && names(1) ? 'end' : null;
        return null;
      }
      case 'chathistory': {
        // One on the wire at a time, so its batch is the first of its type
        // naming its target. ergo's autoreplay at JOIN only goes to a client
        // without the cap (channel.go, HasHistoryCaps), so no stray batch matches.
        if (command === 'BATCH') {
          const ref = params[0] ?? '';
          const type = params[1] ?? '';
          if (ref.startsWith('+')) {
            if (!query.batchRef) {
              const mine =
                query.sub === 'TARGETS'
                  ? type === 'draft/chathistory-targets'
                  : type === 'chathistory' && names(2);
              if (!mine) return null;
              query.batchRef = ref.slice(1);
              return 'body';
            }
            // A batch nested in the query's (a multiline message) belongs to
            // it too; its start and end lines are tagged with the outer ref.
            if (this.lineBatch === query.batchRef || query.inner.has(this.lineBatch ?? '')) {
              query.inner.add(ref.slice(1));
              return 'body';
            }
            return null;
          }
          if (ref.startsWith('-')) {
            if (query.batchRef === ref.slice(1)) return 'end';
            if (query.inner.delete(ref.slice(1))) return 'body';
          }
          return null;
        }
        if (!query.batchRef) return null;
        const inside = this.lineBatch ?? '';
        return inside === query.batchRef || query.inner.has(inside) ? 'body' : null;
      }
    }
  }

  private isErrorFor(query: Query, command: string, params: string[]): boolean {
    if (COMMAND_ERRORS.has(command)) return (params[1] ?? '').toUpperCase() === query.command;
    if (command === 'FAIL') {
      if ((params[0] ?? '').toUpperCase() !== query.command) return false;
      // FAIL CHATHISTORY <code> <sub> [<target>]: two CHATHISTORY queries can
      // be on the wire (Lurker's walk, a user's own), so match sub and channel.
      if (query.form === 'chathistory') {
        const sub = (params[2] ?? '').toUpperCase();
        if (sub && sub !== query.sub) return false;
        const named = params[3] ?? '';
        if (isChannelTarget(named) && !query.targets.has(this.opts.fold(named))) return false;
      }
      return true;
    }
    if (TARGET_ERRORS.has(command)) return query.targets.has(this.opts.fold(params[1] ?? ''));
    if (command === '431') return query.form === 'whois' || query.form === 'whowas';
    // WHOWAS's own error. A WHOIS for the same nick mustn't take it.
    if (command === '406') {
      return query.form === 'whowas' && query.targets.has(this.opts.fold(params[1] ?? ''));
    }
    return false;
  }

  private timeoutMs(): number {
    return this.opts.timeoutMs ?? envInt('LURKER_REPLY_TIMEOUT_MS', QUERY_TIMEOUT_MS);
  }

  private abort(query: Query): void {
    if (!isClient(query.asker) || !query.abort) return;
    query.asker.replyAborted(query.abort.numeric, query.abort.params);
  }

  // The cached 324 and 329 answer a client's MODE #chan until stale: a change
  // to a mode a 324 shows, or an own JOIN (the channel may have been recreated).
  private noteModes(line: string, command: string, params: string[], source?: string): void {
    switch (command) {
      case '324': {
        const key = this.opts.fold(params[1] ?? '');
        if (key) this.modes.set(key, { mode: line, created: this.modes.get(key)?.created ?? null });
        return;
      }
      case '329': {
        const cached = this.modes.get(this.opts.fold(params[1] ?? ''));
        if (cached) cached.created = line;
        return;
      }
      case 'MODE': {
        const target = params[0] ?? '';
        if (isChannelTarget(target) && this.changesShownModes(params[1] ?? '')) {
          this.modes.delete(this.opts.fold(target));
        }
        return;
      }
      case 'RENAME':
        // draft/channel-rename (#858): no JOIN comes for the new name, so
        // anything cached under it belongs to an earlier channel.
        this.modes.delete(this.opts.fold(params[0] ?? ''));
        this.modes.delete(this.opts.fold(params[1] ?? ''));
        return;
      case 'JOIN':
        if (source && this.opts.fold(source) === this.opts.fold(this.opts.ownNick())) {
          for (const channel of (params[0] ?? '').split(',')) {
            this.modes.delete(this.opts.fold(channel));
          }
        }
        return;
    }
  }

  // Prefix modes (+o) and list modes (+b) are not in a 324.
  private changesShownModes(modes: string): boolean {
    const prefix = this.opts.prefixModes();
    const list = this.opts.listModes();
    for (const letter of modes) {
      if (letter === '+' || letter === '-') continue;
      if (!prefix.has(letter) && !list.has(letter)) return true;
    }
    return false;
  }

  private classify(line: string): Spec | null {
    let msg;
    try {
      msg = ircLineParser(line);
    } catch (_) {
      return null;
    }
    if (!msg) return null;
    const command = String(msg.command || '').toUpperCase();
    const params: string[] = Array.isArray(msg.params) ? msg.params : [];
    const fold = (names: string[]) =>
      new Set(names.filter(Boolean).map((name) => this.opts.fold(name)));
    switch (command) {
      case 'WHO':
        // A 403 or 401 naming the mask ends it, as in ZNC's route_replies.
        return spec('who', command, {
          targets: fold(params[0] ? [params[0]] : []),
          abort: { numeric: '315', params: [params[0] || '*'] },
        });
      case 'WHOIS': {
        // WHOIS [server] <nick>[,<nick>…]. A 402 names the server.
        const list = params[params.length - 1] ?? '';
        const nicks = list.split(',');
        return spec('whois', command, {
          targets: fold([...nicks, list, ...(params.length > 1 ? [params[0]] : [])]),
          ends: fold([list, nicks[nicks.length - 1]]),
          abort: { numeric: '318', params: [list || '*'] },
        });
      }
      case 'WHOWAS': {
        const list = params[0] ?? '';
        return spec('whowas', command, {
          targets: fold([...list.split(','), list]),
          abort: { numeric: '369', params: [list || '*'] },
        });
      }
      case 'LIST':
        // A LIST naming a channel that doesn't exist gets a 401 for it (solanum).
        return spec('list', command, {
          targets: fold((params[0] ?? '').split(',')),
          abort: { numeric: '323', params: [] },
        });
      case 'NAMES': {
        const list = params[0] ?? '';
        return spec('names', command, {
          targets: fold(list ? [...list.split(','), list] : ['*']),
          anyChannel: !list,
          abort: { numeric: '366', params: [list || '*'] },
        });
      }
      case 'MODE': {
        const target = params[0] ?? '';
        if (target && isChannelTarget(target)) {
          if (params.length === 1) {
            return spec('mode', command, { targets: fold([target]), channel: target });
          }
          // A list query: `MODE #chan b`, or `+b` with no mask.
          const letter = params.length === 2 ? /^\+?([A-Za-z])$/.exec(params[1])?.[1] : undefined;
          const numerics = letter ? LIST_MODE_NUMERICS[letter] : undefined;
          if (!letter || !numerics) return null;
          // q is a quiet list on solanum and an owner prefix elsewhere.
          if (letter === 'q' && !this.opts.listModes().has('q')) return null;
          return spec('modelist', command, {
            targets: fold([target]),
            channel: target,
            letter,
            abort: { numeric: numerics.end, params: [target] },
          });
        }
        // Own user modes. A MODE with no target draws a 461 naming MODE, so it
        // is tracked too.
        if (params.length === 0) return spec('umode', command);
        if (params.length === 1 && this.opts.fold(target) === this.opts.fold(this.opts.ownNick())) {
          return spec('umode', command);
        }
        return null;
      }
      case 'TOPIC':
        if (params.length === 0) return spec('topic', command);
        if (params.length === 1 && isChannelTarget(params[0])) {
          return spec('topic', command, { targets: fold([params[0]]), channel: params[0] });
        }
        return null;
      case 'ISON':
        return spec('ison', command);
      case 'USERHOST':
        return spec('userhost', command);
      case 'AWAY':
        // A 305 or 306 names nothing, but only an AWAY draws one, so the oldest
        // AWAY on the wire takes it and no AWAY waits.
        return spec('away', command);
      case 'ACCEPT':
        // Only `ACCEPT *` is a query: adding or removing a nick answers
        // nothing unless it fails (#206).
        return params[0] === '*'
          ? spec('accept', command, { abort: { numeric: '282', params: [] } })
          : null;
      case 'CHATHISTORY': {
        // CHATHISTORY TARGETS <from> <to> <limit> names no target; its batch
        // type identifies it.
        const sub = (params[0] ?? '').toUpperCase();
        if (!sub) return null;
        const target = sub === 'TARGETS' ? '' : (params[1] ?? '');
        return spec('chathistory', command, { targets: fold(target ? [target] : []), sub });
      }
      case 'METADATA': {
        // METADATA <target> <sub> …: every subcommand draws a reply.
        const target = params[0] ?? '';
        const sub = (params[1] ?? '').toUpperCase();
        if (!target || !sub) return null;
        // `*` is the own nick, and the server answers with that nick. `*ALL`
        // is ergo's sync-everything target, answered with a batch named the same.
        const own = target === '*' ? [this.opts.ownNick()] : [];
        return spec('metadata', command, { targets: fold([target, ...own]), sub });
      }
      default:
        return null;
    }
  }
}
