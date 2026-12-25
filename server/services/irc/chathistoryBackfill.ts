// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Fills what a buffer missed while off the network, from IRCv3 draft/chathistory (#1283).
// Asks BETWEEN the buffer's newest line and the rejoin, as goguma does: AFTER with no upper
// bound would walk everything that arrived live. An empty buffer has no gap and is not asked.
// Anchors are read before the socket can deliver anything new, never when the reply comes:
// a live line landing meanwhile would move the anchor past the whole outage.

import type { QueryEnd } from './replyRouter.js';
import { isChannelTarget } from '../../../shared/channels.js';

export interface BackfillHost {
  /** Sends a CHATHISTORY line as Lurker's own query; `onEnd` fires once the reply
   *  batch has closed or never came. */
  send(line: string, onEnd: (how: QueryEnd) => void): void;
  /** The ISUPPORT `CHATHISTORY` token, or 0 when it names no limit. */
  limit(): number;
  fold(name: string): string;
  log(text: string, level?: 'info' | 'warn'): void;
}

/** The newest conversation line each buffer holds, by folded target. */
export type Anchors = ReadonlyMap<string, string>;

// soju refuses more than this (INVALID_PARAMS); ergo's default is 1000 too.
export const BACKFILL_LIMIT_CAP = 1000;
// Window bounds are exclusive on every server, and a stored time can be a
// millisecond off the server's copy. The dedupe absorbs the overlap.
export const BOUND_FUZZ_MS = 1000;
// How many answered batches are remembered as ours (isOurs).
const ASKED_REMEMBERED = 1000;
// Requests in a row that drew nothing, not even a FAIL, before the network is
// taken not to honour CHATHISTORY. One is a lagging server.
const UNANSWERED_STRIKES = 2;

type Between = {
  kind: 'between';
  target: string;
  from: string;
  to: string;
  fetched: number;
  pages: number;
};
// `origin`: the lower bound as first asked, for a conversation named on a later
// page. `anchors`: where each conversation's window starts, read before the socket
// could add to it. `seen`: a page's newest target is named again by the next page.
type Targets = {
  kind: 'targets';
  from: string;
  origin: string;
  to: string;
  pages: number;
  anchors: Anchors;
  seen: Set<string>;
};
type Walk = Between | Targets;

interface Active {
  walk: Walk;
  /** The reply batch's reference once its BATCH + has come. */
  ref: string | null;
  /** `lines` is what the server counts toward its limit; `messages` are the
   *  conversation lines among them. */
  lines: number;
  messages: number;
  newest: string | null;
  /** The server said this page is the last (`draft/chathistory-end`). */
  last: boolean;
  /** TARGETS: each target named, with its newest line's time. */
  found: Map<string, string>;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function shifted(time: string, ms: number): string {
  const t = Date.parse(time);
  return Number.isFinite(t) ? iso(t + ms) : time;
}

function newestOf(anchors: Anchors): string | null {
  let newest: string | null = null;
  for (const time of anchors.values()) if (newest === null || time > newest) newest = time;
  return newest;
}

export class ChathistoryBackfill {
  private queue: Walk[] = [];
  private active: Active | null = null;
  // Refs of the batches that answered on this socket. A batch's lines reach their handlers
  // only when it ends, after the router has closed the request, so ownership is kept here.
  // Only the latest ref is ever asked about, so the set can be cleared whole.
  private asked = new Set<string>();
  // False once requests went unanswered (a bouncer whose store is off answers
  // nothing); true again with the next socket.
  private available = true;
  private unanswered = 0;

  constructor(private readonly host: BackfillHost) {}

  reset(): void {
    this.queue = [];
    this.active = null;
    this.asked.clear();
    this.available = true;
    this.unanswered = 0;
  }

  /**
   * The link to the engine dropped; the socket lives on there. The request on the
   * wire died with the router's reset, so its page is asked again on resume. The
   * engine replays an arriving page too (#1286); the overlap is deduped.
   */
  suspend(): void {
    const active = this.active;
    if (!active) return;
    this.active = null;
    this.queue.unshift(active.walk);
  }

  resume(): void {
    this.next();
  }

  isOurs(ref: string | undefined): boolean {
    return !!ref && this.asked.has(ref);
  }

  /** Call once the NAMES is in: ergo writes its join-time replay before it reads
   *  anything after the JOIN. `anchor`: the buffer's newest line when the JOIN arrived. */
  channelJoined(target: string, joinedAtMs: number, anchor: string | null): void {
    this.window(target, anchor, joinedAtMs);
  }

  /** `anchors`: the newest line every buffer held at registration. */
  registered(nowMs: number, anchors: Anchors): void {
    this.targets(anchors, nowMs);
  }

  /**
   * The engine dropped the oldest lines of its backlog. The hole runs from the last
   * row stored before this attach (`anchors`) to the first line the backlog kept (`endMs`).
   */
  gap(channels: string[], endMs: number, anchors: Anchors): void {
    for (const target of channels) {
      this.window(target, anchors.get(this.host.fold(target)) ?? null, endMs);
    }
    this.targets(anchors, endMs);
  }

  private window(target: string, anchor: string | null, toMs: number): void {
    if (!anchor) return;
    this.enqueue({
      kind: 'between',
      target,
      from: shifted(anchor, -BOUND_FUZZ_MS),
      to: iso(toMs + BOUND_FUZZ_MS),
      fetched: 0,
      pages: 0,
    });
  }

  private targets(anchors: Anchors, toMs: number): void {
    const newest = newestOf(anchors);
    if (!newest) return;
    const from = shifted(newest, -BOUND_FUZZ_MS);
    this.enqueue({
      kind: 'targets',
      from,
      origin: from,
      to: iso(toMs + BOUND_FUZZ_MS),
      pages: 0,
      anchors,
      seen: new Set(),
    });
  }

  onBatchStart(ref: string, type: string, target: string | undefined, last: boolean): void {
    const active = this.active;
    if (!active || active.ref) return;
    const walk = active.walk;
    const mine =
      walk.kind === 'targets'
        ? type === 'draft/chathistory-targets'
        : type === 'chathistory' &&
          !!target &&
          this.host.fold(target) === this.host.fold(walk.target);
    if (!mine) return;
    active.ref = ref;
    active.last = last;
    this.unanswered = 0;
    if (this.asked.size >= ASKED_REMEMBERED) this.asked.clear();
    this.asked.add(ref);
  }

  /** `message`: conversation (a PRIVMSG, a NOTICE, or a multiline start) rather
   *  than a reaction or a TARGETS entry. */
  onBatchLine(ref: string, time: string | undefined, message: boolean): void {
    const active = this.active;
    if (!active || active.ref !== ref) return;
    active.lines++;
    if (message) active.messages++;
    this.noteTime(active, time);
  }

  /** `CHATHISTORY TARGETS <target> <time>`: the time is a parameter, not a tag. */
  onTargetsLine(ref: string, target: string, time: string): void {
    const active = this.active;
    if (!active || active.ref !== ref || !target) return;
    active.found.set(target, time);
    this.noteTime(active, time);
  }

  private noteTime(active: Active, time: string | undefined): void {
    if (time && (active.newest === null || time > active.newest)) active.newest = time;
  }

  private enqueue(walk: Walk): void {
    if (!this.available) return;
    this.queue.push(walk);
    this.next();
  }

  private next(): void {
    if (this.active || !this.available) return;
    const walk = this.queue.shift();
    if (!walk) return;
    const limit = this.limit();
    const line =
      walk.kind === 'targets'
        ? `CHATHISTORY TARGETS timestamp=${walk.from} timestamp=${walk.to} ${limit}`
        : `CHATHISTORY BETWEEN ${walk.target} timestamp=${walk.from} timestamp=${walk.to} ${limit}`;
    const active: Active = {
      walk,
      ref: null,
      lines: 0,
      messages: 0,
      newest: null,
      last: false,
      found: new Map(),
    };
    this.active = active;
    this.host.send(line, (how) => {
      if (this.active !== active) return;
      this.active = null;
      this.ended(active, how, limit);
      this.next();
    });
  }

  private limit(): number {
    const token = this.host.limit();
    return token > 0 ? Math.min(token, BACKFILL_LIMIT_CAP) : BACKFILL_LIMIT_CAP;
  }

  // The next page starts a millisecond under this page's newest line, so a second line in
  // that millisecond is not skipped. If this page already started there, it starts at the
  // newest line itself rather than ask again forever. Null when the cursor cannot move.
  private nextFrom(from: string, newest: string): string | null {
    let next = shifted(newest, -1);
    if (next <= from) next = newest;
    return next > from ? next : null;
  }

  private ended(active: Active, how: QueryEnd, limit: number): void {
    const { walk } = active;
    if (how === 'timeout') {
      if (active.ref) {
        // irc-framework holds a batch's lines until its close, so none was stored.
        // Stepping past the page would lose it.
        const what = walk.kind === 'targets' ? 'TARGETS' : walk.target;
        this.host.log(`History backfill: ${what}: the page never closed; giving up`, 'warn');
        return;
      }
      // Nothing came, not even a FAIL. Once is a lagging server; twice running,
      // asking stops (kiwi's chathistory_available).
      if (++this.unanswered < UNANSWERED_STRIKES) return;
      this.available = false;
      this.queue = [];
      this.host.log(
        'History backfill: the network answered no CHATHISTORY; not asking again',
        'warn',
      );
      return;
    }
    if (how === 'error' || how === 'postponed') {
      // The raw listener already logged the FAIL.
      return;
    }
    if (walk.kind === 'targets') {
      this.endedTargets(active, walk, limit);
      return;
    }
    walk.fetched += active.messages;
    walk.pages++;
    const full = active.lines >= limit;
    const next =
      full && !active.last && active.newest !== null
        ? this.nextFrom(walk.from, active.newest)
        : null;
    if (next === null) {
      if (walk.fetched > 0) {
        this.host.log(
          `History backfill: ${walk.target} caught up ${walk.fetched} line${walk.fetched === 1 ? '' : 's'}` +
            (walk.pages > 1 ? ` in ${walk.pages} pages` : ''),
        );
      }
      return;
    }
    walk.from = next;
    this.queue.unshift(walk);
  }

  private endedTargets(active: Active, walk: Targets, limit: number): void {
    walk.pages++;
    // Each DM gets a window from its anchor, or from the walk's start for a
    // conversation that began in the gap. Channels are asked at their JOIN.
    const windows: Between[] = [];
    for (const target of active.found.keys()) {
      if (isChannelTarget(target)) continue;
      const key = this.host.fold(target);
      if (walk.seen.has(key)) continue;
      walk.seen.add(key);
      const anchor = walk.anchors.get(key);
      windows.push({
        kind: 'between',
        target,
        from: anchor ? shifted(anchor, -BOUND_FUZZ_MS) : walk.origin,
        to: walk.to,
        fetched: 0,
        pages: 0,
      });
    }
    this.queue.push(...windows);
    const full = active.lines >= limit;
    const next =
      full && !active.last && active.newest !== null
        ? this.nextFrom(walk.from, active.newest)
        : null;
    if (next !== null) {
      walk.from = next;
      this.queue.unshift(walk);
    }
  }
}
