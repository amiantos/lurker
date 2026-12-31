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
// handlers in one turn of the loop, none notable alone, so their time is summed
// per turn and the turn is noted as one piece of work.
interface IrcTurn {
  ms: number;
  count: number;
  byEvent: Map<string, number>;
  byUser: Map<number, number>;
}
let ircTurn: IrcTurn | null = null;
let ircDepth = 0;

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

/** Times one IRC event handler into its turn's total. A handler that emits
 *  another event is timed once, as the outer one. */
export function timeIrcEvent(event: string, userId: number, fn: () => void): void {
  if (ircDepth > 0) {
    fn();
    return;
  }
  const start = performance.now();
  ircDepth++;
  try {
    fn();
  } finally {
    ircDepth--;
    const ms = performance.now() - start;
    if (!ircTurn) {
      ircTurn = { ms: 0, count: 0, byEvent: new Map(), byUser: new Map() };
      // The check phase follows the I/O callbacks that delivered the events.
      setImmediate(closeIrcTurn);
    }
    ircTurn.ms += ms;
    ircTurn.count++;
    ircTurn.byEvent.set(event, (ircTurn.byEvent.get(event) ?? 0) + ms);
    ircTurn.byUser.set(userId, (ircTurn.byUser.get(userId) ?? 0) + ms);
  }
}

export function closeIrcTurnForTests(): void {
  closeIrcTurn();
}
