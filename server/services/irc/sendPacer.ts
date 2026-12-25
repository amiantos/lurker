// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The outbound queue of one IRC connection (#1149): every line written to the
// server goes through here, in order, and waits when the server would
// otherwise stop reading the client.
//
// Cost model: ircu and IRCnet's ircd charge each line about 2 s plus 1 s per
// 100 bytes on a per-client clock, read the client while that clock is under
// 10 s ahead of real time, and kill it ("Excess Flood") once its unread input
// overflows a small buffer. The same clock is kept here (`since`), with
// irssi's constants: pessimistic next to ircu's len/120, so drift is safe.
//
// Not paced: lines before registration (uncharged); PING, PONG and QUIT
// (charged); and `unpaced` items, which the server's own replies already pace
// (#840). Those are charged, but never past the budget: a server that
// answered a line had its clock under the budget, and charging the walk in
// full would hold the user's next line for the walk's whole length.
//
// A draft/multiline batch is charged as one (#1318): its lines' own price,
// capped at UnrealIRCd's 17 s (multiline.c, calculate_multiline_fakelag) and
// floored at Ergo's bill (client.go, EndMultilineBatch).
//
// Three lanes, strictly ordered. `high` is what chat may not overtake (connect
// commands, autojoin, NICK); `normal` is what the user wrote; `low` is
// Lurker's own queries (MODE/WHO after a join, the restore walk, MONITOR, AWAY).
// Only what must precede chat is `high`: anything else there delays chat.

import { IRC_LINE_BYTES } from '../../../shared/wireBudget.js';

const BASE_COST_MS = 2000;
const COST_PER_100_BYTES_MS = 1000;
/** How far ahead of real time the server's clock may run before a line waits. */
export const BURST_BUDGET_MS = 10_000;
const DEFAULT_MAX_KEYED = 20;
/** Skips the lanes; charged in full. */
const IMMEDIATE = /^(?:@\S+ )?(?:PING|PONG|QUIT)\b/i;
/** How long the queue must stay empty before it is reported empty, so a
 *  one-line-at-a-time walk does not blink the depth. A rise is reported at once. */
export const EMPTY_HOLD_MS = 2000;

export type SendPriority = 'high' | 'normal' | 'low';
const LANES: readonly SendPriority[] = ['high', 'normal', 'low'];

/** What one line of `bytes` (CRLF included) advances the server's clock by.
 *  `LURKER_SEND_PACING=0` makes every line free, for tests. */
export function lineCostMs(bytes: number): number {
  if (process.env.LURKER_SEND_PACING === '0') return 0;
  return BASE_COST_MS + Math.floor(bytes / 100) * COST_PER_100_BYTES_MS;
}

function costOf(line: string): number {
  return lineCostMs(Buffer.byteLength(line) + 2);
}

/** UnrealIRCd's 15 s batch cap, plus 1 s for each of the two BATCH lines. */
const BATCH_COST_CAP_MS = 17_000;
/** The least Ergo bills one line of a batch, in bytes. */
const BATCH_BILL_LINE_BYTES = 60;

/** What a draft/multiline batch (`lines`, its BATCH lines included) advances
 *  the server's clock by. */
export function batchCostMs(lines: readonly string[]): number {
  let bytes = 0;
  let byLine = 0;
  for (const line of lines) {
    bytes += Buffer.byteLength(line) + 2;
    byLine += costOf(line);
  }
  const bill = Math.max(
    Math.floor(bytes / IRC_LINE_BYTES) + 1,
    Math.floor((lines.length * BATCH_BILL_LINE_BYTES) / IRC_LINE_BYTES),
  );
  // Ergo bills the opening BATCH as a line, plus the batch's bill.
  const ergo = (1 + bill) * lineCostMs(0);
  return Math.max(Math.min(byLine, BATCH_COST_CAP_MS), ergo);
}

/** `text` may be a function, called when the line goes; null sends nothing. */
export interface Line {
  text: string | (() => string | null);
  onSent?: (at: number) => void;
  onDropped?: (why?: string) => void;
}

export type Built = string | Line | (() => Built) | Array<string | Line | (() => Built)> | null;

export interface WriteOptions {
  /** Defaults to `normal`. */
  priority?: SendPriority;
  /** A keyed item replaces a queued item with the same key in place, and at
   *  most `maxKeyed` keyed items wait. */
  key?: string;
  /** Asked when the item's turn comes; false sends nothing. */
  live?: () => boolean;
  /** Called right after the item's last line hits the socket. */
  onSent?: (at: number) => void;
  /** Called when the item is dropped with its socket, over the keyed cap, or
   *  by withdraw(), which passes `why`. */
  onDropped?: (why?: string) => void;
  /** The conversation a user message is for. Only an item with a target can
   *  be withdrawn. */
  target?: string;
  /** Does not wait on the clock, only behind what is ahead of it in the
   *  lanes; charged, but never past the budget. For lines the server's replies
   *  already pace. */
  unpaced?: boolean;
}

export interface SendHandle {
  /** True if the item, or any of what it expanded to, was still waiting. */
  cancel(): boolean;
}

export interface SendPacerOptions {
  /** `false` means the socket refused the line (a QUIT is on its way out):
   *  the item is told dropped and nothing is charged. */
  send: (line: string) => boolean | void;
  /** Whether the connection is registered and can take a line. */
  ready: () => boolean;
  /** Whether the next line must wait although the connection is ready: a NICK
   *  during an engine restore, which the transport would swallow as
   *  registration. Asked on every drain; the line is undefined for a thunk. */
  holding?: (line: string | undefined) => boolean;
  /** Items waiting, coalesced per tick; empty is reported after it has held
   *  EMPTY_HOLD_MS. */
  onDepth?: (waiting: number) => void;
  /** Whether this connection is paced (#1193); absent means paced. Asked per
   *  line at its turn, so a flip applies to what already waits. A SAFERATE
   *  server (#1320) is unpaced for user lines but paced for `low`, which would
   *  otherwise queue server-side ahead of the user's next line. */
  paced?: (priority: SendPriority) => boolean;
  /** Monotonic ms. */
  now?: () => number;
  maxKeyed?: number;
}

interface Entry {
  priority: SendPriority;
  /** Arrival order across lanes: the keyed cap drops the oldest. */
  seq?: number;
  text?: string;
  build?: () => Built;
  unit?: string[];
  key?: string;
  live?: () => boolean;
  onSent?: (at: number) => void;
  onDropped?: (why?: string) => void;
  target?: string;
  /** A line of this item, or of what it expanded to, has gone. */
  began?: boolean;
  /** The item this one expanded from. */
  origin?: Entry;
  unpaced?: boolean;
}

function lazyLine(line: Line): () => Built {
  const make = line.text as () => string | null;
  return () => {
    const text = make();
    return text === null ? null : { text, onSent: line.onSent };
  };
}

export class SendPacer {
  private readonly lanes: Record<SendPriority, Entry[]> = { high: [], normal: [], low: [] };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private draining = false;
  private disposed = false;
  /** Estimate of the server's clock for this client: it reads while this is
   *  less than BURST_BUDGET_MS ahead of now(). */
  private since = 0;
  private reportedDepth = 0;
  private depthReport: ReturnType<typeof setImmediate> | null = null;
  private emptyHold: ReturnType<typeof setTimeout> | null = null;
  /** Set when items are dropped or taken back: the next empty report goes
   *  without the hold. */
  private emptyAtOnce = false;
  private seq = 0;
  /** Items told dropped by a refusal since the last drop(); see `refuse`. */
  private toldAtRefusal = new Set<Entry>();
  private readonly now: () => number;
  private readonly maxKeyed: number;

  constructor(private readonly opts: SendPacerOptions) {
    this.now = opts.now ?? (() => performance.now());
    this.maxKeyed = opts.maxKeyed ?? DEFAULT_MAX_KEYED;
  }

  /**
   * Sends `item` now, or queues it. A function is called when the item's turn
   * comes and may return `null` to send nothing.
   */
  write(item: string | (() => Built), opts: WriteOptions = {}): SendHandle {
    if (this.disposed) {
      if (opts.onDropped) this.guarded('an onDropped hook', opts.onDropped);
      return { cancel: () => false };
    }
    const entry: Entry = {
      priority: opts.priority ?? 'normal',
      seq: this.seq++,
      ...(typeof item === 'string' ? { text: item } : { build: item }),
      key: opts.key,
      live: opts.live,
      onSent: opts.onSent,
      onDropped: opts.onDropped,
      unpaced: opts.unpaced,
      target: opts.target,
    };
    // Before registration: straight out, uncharged. The registration burst
    // must reach the transport now (an engine re-attach swallows it).
    if (!this.opts.ready()) {
      this.sendAtOnce(entry);
      return { cancel: () => false };
    }
    // The server charges PING, PONG and QUIT, so they are charged.
    if (entry.text !== undefined && IMMEDIATE.test(entry.text)) {
      this.sendNow(entry, true);
      return { cancel: () => false };
    }
    if (entry.key !== undefined) {
      for (const lane of LANES) {
        const at = this.lanes[lane].findIndex((q) => q.key === entry.key);
        if (at === -1) continue;
        entry.priority = lane;
        entry.seq = this.lanes[lane][at].seq;
        this.lanes[lane][at] = entry;
        // A replaced head has a different wait.
        this.redrain();
        return this.handle(entry);
      }
      // The oldest keyed item goes to make room. Its onDropped may write
      // again, so the room is checked again.
      let keyed = this.keyed();
      while (keyed.length >= this.maxKeyed && !this.disposed) {
        this.remove(keyed[0], true);
        keyed = this.keyed();
      }
      if (this.disposed) {
        if (opts.onDropped) this.guarded('an onDropped hook', opts.onDropped);
        return { cancel: () => false };
      }
    }
    this.lanes[entry.priority].push(entry);
    this.noteDepth();
    this.redrain();
    return this.handle(entry);
  }

  /** Sends `lines` back to back as one unit, charged as a draft/multiline
   *  batch (batchCostMs). */
  unit(
    lines: string[],
    opts: Pick<WriteOptions, 'priority' | 'onSent' | 'onDropped' | 'target'> = {},
  ): SendHandle {
    if (this.disposed || lines.length === 0) {
      if (opts.onDropped) this.guarded('an onDropped hook', opts.onDropped);
      return { cancel: () => false };
    }
    const entry: Entry = {
      priority: opts.priority ?? 'normal',
      unit: lines,
      onSent: opts.onSent,
      onDropped: opts.onDropped,
      target: opts.target,
    };
    if (!this.opts.ready()) {
      this.sendAtOnce(entry);
      return { cancel: () => false };
    }
    this.lanes[entry.priority].push(entry);
    this.noteDepth();
    this.redrain();
    return this.handle(entry);
  }

  /** Reconsiders a scheduled wait: a new item may belong ahead of the head it
   *  was scheduled for, or `paced` flipped. */
  redrain(): void {
    if (!this.draining) this.clearTimer();
    this.drain();
  }

  get pending(): number {
    return this.lanes.high.length + this.lanes.normal.length + this.lanes.low.length;
  }

  private head(): Entry | undefined {
    for (const lane of LANES) {
      if (this.lanes[lane].length) return this.lanes[lane][0];
    }
    return undefined;
  }

  private keyed(): Entry[] {
    return LANES.flatMap((lane) => this.lanes[lane].filter((q) => q.key !== undefined)).sort(
      (a, b) => a.seq! - b.seq!,
    );
  }

  /** Called when the connection comes (back) up. */
  resume(): void {
    this.drain();
  }

  /** A new socket: what waited was meant for the old one, and the server
   *  charges the new one from zero. Every dropped item is told. */
  drop(): void {
    const dropped = LANES.flatMap((lane) => this.lanes[lane].splice(0));
    this.since = 0;
    this.clearTimer();
    this.emptyAtOnce = true;
    this.noteDepth();
    // Seeded with what a refusal already told (see `refuse`).
    const told = this.toldAtRefusal;
    this.toldAtRefusal = new Set();
    for (const entry of dropped) this.tellDropped(entry, told);
  }

  /** The connection is gone for good. `disposed` is set first, so a write from
   *  an onDropped is dropped too. Depth is reported empty synchronously: there
   *  is no later tick for it. */
  dispose(): void {
    this.disposed = true;
    this.drop();
    if (this.depthReport) clearImmediate(this.depthReport);
    this.depthReport = null;
    if (this.emptyHold) clearTimeout(this.emptyHold);
    this.emptyHold = null;
    if (this.reportedDepth !== 0 && this.opts.onDepth) {
      this.reportedDepth = 0;
      this.guarded('the depth report', () => this.opts.onDepth!(0));
    }
  }

  /**
   * Takes back the user's waiting messages for a conversation `match` accepts
   * (#1322); each is told dropped with `why`. A message with a line already on
   * the wire is left to finish, as is one a refusal has already told. Returns
   * how many messages were taken.
   */
  withdraw(match: (target: string) => boolean, why: string): number {
    const roots = new Set<Entry>();
    const taken: Entry[] = [];
    for (const lane of LANES) {
      const queue = this.lanes[lane];
      for (let i = 0; i < queue.length;) {
        const root = this.rootOf(queue[i]);
        if (
          !root.began &&
          !this.toldAtRefusal.has(root) &&
          root.target !== undefined &&
          match(root.target)
        ) {
          roots.add(root);
          taken.push(...queue.splice(i, 1));
        } else i++;
      }
    }
    if (taken.length === 0) return 0;
    // Gone, not sent: empty is reported without the hold.
    this.emptyAtOnce = true;
    this.noteDepth();
    const told = new Set<Entry>();
    for (const q of taken) this.tellDropped(q, told, why);
    this.redrain();
    return roots.size;
  }

  private handle(entry: Entry): SendHandle {
    return { cancel: () => this.remove(entry, false) };
  }

  private remove(entry: Entry, dropped: boolean): boolean {
    const headWas = this.head();
    const taken: Entry[] = [];
    for (const lane of LANES) {
      const queue = this.lanes[lane];
      for (let i = queue.length - 1; i >= 0; i--) {
        const q = queue[i];
        if (q === entry || this.rootOf(q) === entry) taken.unshift(...queue.splice(i, 1));
      }
    }
    if (taken.length === 0) return false;
    // Gone, not sent: empty is reported without the hold.
    this.emptyAtOnce = true;
    this.noteDepth();
    if (dropped) {
      const told = new Set<Entry>();
      for (const q of taken) this.tellDropped(q, told);
    }
    // The new head's wait may be shorter. Rescheduled on the next tick, not
    // here: a caller cancelling several items, or about to write in one's
    // place, must not have a line go out in between.
    if (!this.draining && this.head() !== headWas) {
      this.clearTimer();
      if (this.head()) this.schedule(0);
    }
    return true;
  }

  private rootOf(entry: Entry): Entry {
    let root = entry;
    while (root.origin) root = root.origin;
    return root;
  }

  // Tells a line's own onDropped and each ancestor's, once each. Guarded: one
  // hook that throws must not leave the rest untold.
  private tellDropped(entry: Entry, told: Set<Entry>, why?: string): void {
    if (!told.has(entry)) {
      told.add(entry);
      if (entry.onDropped) this.guarded('an onDropped hook', () => entry.onDropped!(why));
    }
    for (let o = entry.origin; o; o = o.origin) {
      if (told.has(o)) continue;
      told.add(o);
      const hook = o.onDropped;
      if (hook) this.guarded('an onDropped hook', () => hook(why));
    }
  }

  private drain(): void {
    if (this.timer || this.draining) return;
    this.draining = true;
    try {
      for (let head = this.head(); head; head = this.head()) {
        // Not ready: resume() drains again.
        if (!this.opts.ready()) return;
        if (this.opts.holding?.(head.text ?? head.unit?.[0])) return;
        // A line goes when its charge fits under the budget. A thunk runs
        // once the shortest line would fit; a unit is admitted on its first
        // line and goes whole.
        if (this.paced(head) && !head.unpaced) {
          const ahead = this.since - this.now();
          const cost = head.build ? BASE_COST_MS : costOf(head.unit ? head.unit[0] : head.text!);
          const over = ahead + cost - BURST_BUDGET_MS;
          if (over > 0) {
            this.schedule(over);
            return;
          }
        }
        this.lanes[head.priority].shift();
        if (head.live && !this.wanted(head)) {
          this.noteDepth();
          continue;
        }
        if (head.build) {
          this.expand(head);
          continue;
        }
        this.noteDepth();
        // A refusal means the socket is on its way out. What still waits is
        // left for drop() at the close, which tells each item once.
        const went = head.unit ? this.sendUnit(head) : this.sendNow(head, true);
        if (!went) return;
      }
    } finally {
      this.draining = false;
    }
  }

  // A thunk's items take its place at the head of its lane; its onSent
  // follows their last line.
  private expand(entry: Entry): void {
    let built: Built;
    try {
      built = entry.build!();
    } catch (err) {
      // Told dropped, so the sender hears "not sent" rather than nothing.
      console.warn('[irc] send: an item failed to build and was dropped:', err);
      this.noteDepth();
      this.tellDropped(entry, new Set());
      return;
    }
    const items = built === null ? [] : Array.isArray(built) ? built : [built];
    if (items.length === 0) {
      this.noteDepth();
      return;
    }
    const last = items.length - 1;
    const expanded: Entry[] = items.map((item, i) => {
      const own = this.entryFor(item, entry);
      // Asked again at each line's own turn.
      own.live = entry.live;
      own.unpaced = entry.unpaced;
      if (i === last && entry.onSent) {
        const sent = own.onSent;
        own.onSent = (at) => {
          sent?.(at);
          entry.onSent!(at);
        };
      }
      return own;
    });
    this.lanes[entry.priority].unshift(...expanded);
    this.noteDepth();
  }

  // Past the queue, uncharged: a line written before registration. False once
  // the socket refused a line or a thunk failed to build.
  private sendAtOnce(entry: Entry): boolean {
    if (entry.unit) {
      for (const line of entry.unit) if (!this.push(line)) return this.refuse(entry);
      if (entry.onSent) this.guarded('an onSent hook', () => entry.onSent!(this.now()));
      return true;
    }
    if (!entry.build) return this.sendNow(entry, false);
    let built: Built;
    try {
      built = entry.build();
    } catch (err) {
      console.warn('[irc] send: an item failed to build and was dropped:', err);
      return this.refuse(entry);
    }
    const items = built === null ? [] : Array.isArray(built) ? built : [built];
    // Each line's `origin` is the item, so a refusal tells the item once, and
    // its onSent follows only if all of it went.
    for (const item of items) {
      const own = this.entryFor(item, entry);
      const went = own.build ? this.sendAtOnce(own) : this.sendNow(own, false);
      if (!went) return false;
    }
    if (items.length && entry.onSent)
      this.guarded('an onSent hook', () => entry.onSent!(this.now()));
    return true;
  }

  // The entry for one item a thunk built. The thunk is its `origin`, so a drop
  // tells the thunk too.
  private entryFor(item: string | Line | (() => Built), origin: Entry): Entry {
    const priority = origin.priority;
    if (typeof item === 'function') return { priority, build: item, origin };
    if (typeof item === 'string') return { priority, text: item, origin };
    if (typeof item.text === 'function')
      return { priority, build: lazyLine(item), onDropped: item.onDropped, origin };
    return { priority, text: item.text, onSent: item.onSent, onDropped: item.onDropped, origin };
  }

  // Tells `entry` dropped, once, and remembers it until the next drop(): a
  // refusal stops the drain with siblings still queued, and the close's drop()
  // would otherwise tell their shared origin again. Always false.
  private refuse(entry: Entry): false {
    this.tellDropped(entry, this.toldAtRefusal);
    return false;
  }

  // False when the socket refused the line. A `send` that throws is warned
  // about and counts as sent.
  private push(line: string): boolean {
    let went = true;
    this.guarded('send', () => {
      went = this.opts.send(line) !== false;
    });
    return went;
  }

  private sendNow(entry: Entry, charge: boolean): boolean {
    const text = entry.text!;
    if (!this.push(text)) return this.refuse(entry);
    const at = this.now();
    this.rootOf(entry).began = true;
    if (charge) this.charge(this.costOf(text, entry), at, entry.unpaced === true);
    if (entry.onSent) this.guarded('an onSent hook', () => entry.onSent!(at));
    return true;
  }

  private sendUnit(entry: Entry): boolean {
    let cost = 0;
    for (const line of entry.unit!) {
      // Lines sent before a refusal are charged per line: the server read
      // them, and bills as a batch only one that was closed.
      if (!this.push(line)) {
        if (cost) this.charge(cost, this.now());
        return this.refuse(entry);
      }
      cost += this.costOf(line, entry);
    }
    const at = this.now();
    this.charge(this.paced(entry) ? batchCostMs(entry.unit!) : 0, at);
    if (entry.onSent) this.guarded('an onSent hook', () => entry.onSent!(at));
    return true;
  }

  private wanted(entry: Entry): boolean {
    try {
      return entry.live!();
    } catch (err) {
      console.warn('[irc] send: a live() check threw; the item was skipped:', err);
      return false;
    }
  }

  // A drain runs from a timer with no caller to catch: a hook that throws
  // must not take the queue, or the process, with it.
  private guarded(what: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      console.warn(`[irc] send: ${what} threw:`, err);
    }
  }

  private paced(entry: Entry): boolean {
    return this.opts.paced ? this.opts.paced(entry.priority) : true;
  }

  // Nothing while unpaced. What was charged before a flip stands and decays:
  // the server may have counted it.
  private costOf(line: string, entry: Entry): number {
    return this.paced(entry) ? costOf(line) : 0;
  }

  // `capped`: an unpaced line's charge counts only up to the budget, and never
  // lowers what a unit already charged past it.
  private charge(cost: number, at: number, capped = false): void {
    const charged = Math.max(this.since, at) + cost;
    this.since = capped ? Math.min(charged, Math.max(this.since, at + BURST_BUDGET_MS)) : charged;
  }

  private schedule(wait: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.drain();
    }, wait);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // Reports once per tick, and only a change. Empty is reported after it has
  // held EMPTY_HOLD_MS, except after a drop, cancel or withdraw: at once.
  private noteDepth(): void {
    if (!this.opts.onDepth || this.depthReport) return;
    this.depthReport = setImmediate(() => {
      this.depthReport = null;
      const depth = this.pending;
      const atOnce = this.emptyAtOnce;
      this.emptyAtOnce = false;
      if ((depth > 0 || atOnce) && this.emptyHold) {
        clearTimeout(this.emptyHold);
        this.emptyHold = null;
      }
      if (depth === this.reportedDepth) return;
      if (depth === 0 && !atOnce) {
        this.emptyHold ??= setTimeout(() => {
          this.emptyHold = null;
          if (this.pending > 0 || this.reportedDepth === 0) return;
          this.reportedDepth = 0;
          this.opts.onDepth?.(0);
        }, EMPTY_HOLD_MS);
        return;
      }
      this.reportedDepth = depth;
      this.opts.onDepth?.(depth);
    });
  }
}
