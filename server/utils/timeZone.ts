// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Wall-clock helpers for a user's IANA time zone (the `system.timezone`
// setting): the auto-away message's timestamp and push's quiet hours.

export function isValidTimeZone(tz: unknown): tz is string {
  if (!tz || typeof tz !== 'string') return false;
  try {
    // Throws RangeError on an unknown time zone.
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// Wall-clock parts of `date` in `timeZone`, or the server's local zone when it is null.
export function wallClockParts(date: Date, timeZone: string | null): Record<string, string> {
  return wallClockReader(timeZone)(date);
}

// For many dates in one zone: building the formatter is nearly all of a call's cost.
export function wallClockReader(timeZone: string | null): (date: Date) => Record<string, string> {
  const dtf = new Intl.DateTimeFormat('en-US', {
    ...(timeZone ? { timeZone } : {}),
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return (date) => {
    const out: Record<string, string> = {};
    for (const p of dtf.formatToParts(date)) if (p.type !== 'literal') out[p.type] = p.value;
    // Midnight can render as "24" under hour12: false.
    if (out.hour === '24') out.hour = '00';
    return out;
  };
}

export function tzOffsetMinutes(date: Date, timeZone: string | null): number {
  if (!timeZone) return -date.getTimezoneOffset();
  const p = wallClockParts(date, timeZone);
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUTC - date.getTime()) / 60000);
}

const pad2 = (n: number) => String(n).padStart(2, '0');

// "2026-05-09 15:30:00-0500", in `timeZone` when it is a valid zone, otherwise the server's.
export function wallClockStamp(date: Date, timeZone: unknown): string {
  const tz = isValidTimeZone(timeZone) ? timeZone : null;
  const p = wallClockParts(date, tz);
  const off = tzOffsetMinutes(date, tz);
  const sign = off >= 0 ? '+' : '-';
  const aoff = Math.abs(off);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}${sign}${pad2(Math.floor(aoff / 60))}${pad2(aoff % 60)}`;
}
