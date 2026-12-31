// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Names the work that ended just before an event loop stall
// (eventLoopMonitor.ts): the longest WebSocket or HTTP handler or background
// pass, or the IRC events of one turn of the loop. A label is the frame type,
// route pattern, pass or event name, with a user id for IRC, never a request
// value: it goes to the console of a hosted cell.

/** Shorter work is not remembered: the monitor warns at 500 ms. */
const NOTABLE_MS = 100;
/** A stall line is written within a poll (1 s) of the stall's end. */
const RECENT_MS = 3000;

let longest: { label: string; ms: number; endedAt: number } | null = null;

/** `label` held the event loop for `ms`, ending now. */
export function noteSyncWork(label: string, ms: number): void {
  if (ms < NOTABLE_MS) return;
  const now = performance.now();
  if (longest && now - longest.endedAt <= RECENT_MS && longest.ms >= ms) return;
  longest = { label, ms, endedAt: now };
}

/** Times only the synchronous part of `fn`. */
export function timeSyncWork<T>(label: string | (() => string), fn: () => T): T {
  const start = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - start;
    if (ms >= NOTABLE_MS) noteSyncWork(typeof label === 'function' ? label() : label, ms);
  }
}

/** Null if no notable handler ended recently. Reading clears it. */
export function describeRecentSyncWork(): string | null {
  const work = longest;
  longest = null;
  if (!work || performance.now() - work.endedAt > RECENT_MS) return null;
  return `longest work just before: ${work.label} (${Math.round(work.ms)}ms)`;
}

// A flood (a netsplit, a rejoin after a reconnect) is thousands of short IRC
// lines in one turn of the loop, none notable alone, so their time is summed
// per turn and the turn is noted as one piece of work. A line is timed whole,
// the parsing irc-framework does outside any listener included; the listeners
// inside it say which event the time went to.
interface IrcTurn {
  ms: number;
  count: number;
  byEvent: Map<string, number>;
  byUser: Map<number, number>;
}
let ircTurn: IrcTurn | null = null;
let lineDepth = 0;
let eventDepth = 0;
// Time the current line's listeners took, so the rest is its parsing.
let lineEventMs = 0;
let probe: ((kind: 'line' | 'event', name: string, userId: number) => void) | null = null;

function heaviest<K>(totals: Map<K, number>): K | undefined {
  let top: K | undefined;
  let most = -1;
  for (const [key, ms] of totals) {
    if (ms > most) {
      most = ms;
      top = key;
    }
  }
  return top;
}

function closeIrcTurn(): void {
  const turn = ircTurn;
  ircTurn = null;
  if (!turn || turn.ms < NOTABLE_MS) return;
  const event = heaviest(turn.byEvent);
  const user = heaviest(turn.byUser);
  const users =
    turn.byUser.size > 1 ? `${turn.byUser.size} users, most for ${user}` : `user ${user}`;
  noteSyncWork(
    turn.count === 1
      ? `irc ${event} (user ${user})`
      : `irc x${turn.count}, mostly ${event} (${users})`,
    turn.ms,
  );
}

function openTurn(): IrcTurn {
  if (!ircTurn) {
    ircTurn = { ms: 0, count: 0, byEvent: new Map(), byUser: new Map() };
    // The check phase follows the I/O callbacks that delivered the lines.
    setImmediate(closeIrcTurn);
  }
  return ircTurn;
}

function addWork(userId: number, ms: number): void {
  const turn = openTurn();
  turn.ms += ms;
  turn.count++;
  turn.byUser.set(userId, (turn.byUser.get(userId) ?? 0) + ms);
}

function addEvent(event: string, ms: number): void {
  const turn = openTurn();
  turn.byEvent.set(event, (turn.byEvent.get(event) ?? 0) + ms);
}

/** Times the whole handling of one incoming line into its turn's total. */
export function timeIrcLine(userId: number, fn: () => void): void {
  if (lineDepth > 0) {
    fn();
    return;
  }
  probe?.('line', '', userId);
  const start = performance.now();
  lineDepth++;
  lineEventMs = 0;
  try {
    fn();
  } finally {
    lineDepth--;
    const ms = performance.now() - start;
    addWork(userId, ms);
    addEvent('parsing', Math.max(0, ms - lineEventMs));
  }
}

/** Times one IRC event listener. Inside a line it only says where that line's
 *  time went; outside one (a socket close) it is work of its own. A listener
 *  that emits another event is timed once, as the outer one. */
export function timeIrcEvent(event: string, userId: number, fn: () => void): void {
  if (eventDepth > 0) {
    fn();
    return;
  }
  probe?.('event', event, userId);
  const start = performance.now();
  eventDepth++;
  try {
    fn();
  } finally {
    eventDepth--;
    const ms = performance.now() - start;
    addEvent(event, ms);
    if (lineDepth > 0) lineEventMs += ms;
    else addWork(userId, ms);
  }
}

export function closeIrcTurnForTests(): void {
  closeIrcTurn();
}

/** Sees every timed line and listener, for a test of the call sites. */
export function probeIrcWorkForTests(fn: typeof probe): void {
  probe = fn;
}
