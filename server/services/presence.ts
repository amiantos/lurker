// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Whether the user is here, for auto-away: a visible web or iOS socket, or a
// bouncer IRC client that has not sent `AWAY *` (draft/pre-away).
// Push checks visible sockets only (wsHub.ts): an idle attached IRC client
// would otherwise silence the phone.

import ircManager from './irc/ircManager.js';
import { effectiveSetting } from './settingsService.js';
import { findUserById } from '../db/users.js';
import { wallClockStamp } from '../utils/timeZone.js';

type Source = 'web' | 'irc';

const sources = new Map<Source, (userId: number) => number>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

export function setPresenceSource(
  source: Source,
  count: ((userId: number) => number) | null,
): void {
  if (count) sources.set(source, count);
  else sources.delete(source);
}

export function isPresent(userId: number): boolean {
  for (const count of sources.values()) if (count(userId) > 0) return true;
  return false;
}

export function evaluatePresence(userId: number): void {
  if (isPresent(userId)) {
    clearAutoAway(userId);
    ircManager.clearAway(userId, 'all', { autoSet: true });
  } else {
    scheduleAutoAway(userId);
  }
}

export function clearAutoAway(userId: number): void {
  const t = timers.get(userId);
  if (t) {
    clearTimeout(t);
    timers.delete(userId);
  }
}

export function rescheduleAutoAway(userId: number): void {
  clearAutoAway(userId);
  if (!isPresent(userId)) scheduleAutoAway(userId);
}

function scheduleAutoAway(userId: number): void {
  if (timers.has(userId)) return;
  const enabled = !!effectiveSetting(userId, 'away.auto.enabled');
  if (!enabled) return;
  const rawDelay = Number(effectiveSetting(userId, 'away.auto.delay_seconds'));
  const delaySec = Number.isFinite(rawDelay) && rawDelay > 0 ? rawDelay : 30;
  // Away "since" is when the user went idle, not when the timer fires (#155).
  const afkSince = new Date();
  const t = setTimeout(() => {
    timers.delete(userId);
    // Something may have come back during the delay.
    if (isPresent(userId)) return;
    // A client dropped as its account was paused or removed still reports
    // leaving, after wsHub has cleared the timer.
    const user = findUserById(userId);
    if (!user || user.is_paused) return;
    const message = buildAutoAwayMessage(userId, afkSince);
    ircManager.setAway(userId, 'all', message, { autoSet: true, since: afkSince });
  }, delaySec * 1000);
  t.unref?.();
  timers.set(userId, t);
}

function buildAutoAwayMessage(userId: number, since: Date): string {
  const base =
    ((effectiveSetting(userId, 'away.auto.message') as string | undefined) || 'afk').trim() ||
    'afk';
  const tz = effectiveSetting(userId, 'system.timezone');
  // Matches screen_away.py's default time_format.
  return `${base} since ${wallClockStamp(since, tz)}`;
}
