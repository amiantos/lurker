// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A moment as somebody else's clock shows it (#1450): the user's time zone
// from their metadata (`timezone`), or one set on them (#1449).

import { normalizeTimeZone } from '../../../shared/metadataKeys.js';
import { formatLocaleDate, formatTimestamp } from './timestamp.js';

// Cached per zone and clock style: building a formatter is costly.
const formatters = new Map<string, Intl.DateTimeFormat | null>();

// `hour12` null is the locale's own clock: the user's format names no hour.
function formatterFor(zone: string, hour12: boolean | null): Intl.DateTimeFormat | null {
  const key = `${hour12 === null ? 'locale' : hour12 ? 12 : 24}|${zone}`;
  let fmt = formatters.get(key);
  if (fmt === undefined) {
    try {
      fmt = new Intl.DateTimeFormat(undefined, {
        timeZone: zone,
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
        // Not `hour12: false`, which some engines print midnight as 24:00 for.
        ...(hour12 === null ? {} : { hourCycle: hour12 ? ('h12' as const) : ('h23' as const) }),
      });
    } catch {
      // A zone the server's runtime knows and this browser doesn't.
      fmt = null;
    }
    formatters.set(key, fmt);
  }
  return fmt;
}

export function is12Hour(format: string | null | undefined): boolean {
  return /h/.test(format ?? '');
}

/**
 * The weekday and time of `when` in `zone` ("Thu 18:34"), or null when either
 * is unusable. The weekday is always included: across zones it often differs.
 */
export function timeInZone(
  when: string | number | Date | null | undefined,
  zone: string | null | undefined,
  hour12: boolean | null = false,
): string | null {
  if (!zone || when == null || when === '') return null;
  const date = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(date.getTime())) return null;
  return formatterFor(zone, hour12)?.format(date) ?? null;
}

/**
 * Null until `typed` is a zone the server accepts: Intl also reads a bare
 * offset (`+01:00`), which the server refuses (shared normalizeTimeZone).
 */
export function timeInTypedZone(
  when: string | number | Date,
  typed: string | null | undefined,
  hour12: boolean | null = false,
): string | null {
  const zone = normalizeTimeZone(typed);
  return zone ? timeInZone(when, zone, hour12) : null;
}

// The zone's wall clock, field by field.
const wallClocks = new Map<string, Intl.DateTimeFormat | null>();
function wallClockIn(when: Date, zone: string): Record<string, number> | null {
  let fmt = wallClocks.get(zone);
  if (fmt === undefined) {
    try {
      fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
        hourCycle: 'h23',
      });
    } catch {
      fmt = null;
    }
    wallClocks.set(zone, fmt);
  }
  if (!fmt) return null;
  const part: Record<string, number> = {};
  for (const p of fmt.formatToParts(when)) part[p.type] = Number(p.value);
  return part;
}

/**
 * The date and time of `when` in `zone` ("2026-07-01 14:00"), the date in
 * `dateFormat` (look.buffer.date_format) or the locale's where that is empty.
 */
export function dateTimeInZone(
  when: string | number | Date | null | undefined,
  zone: string | null | undefined,
  hour12 = false,
  dateFormat = '',
): string | null {
  if (!zone || when == null || when === '') return null;
  const date = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(date.getTime())) return null;
  const wall = wallClockIn(date, zone);
  if (!wall) return null;
  // The zone's day at local noon, for the local-time date formatters: noon is
  // never inside a daylight-saving gap, where the zone's own hour could be.
  const iso = new Date(wall.year, wall.month - 1, wall.day, 12).toISOString();
  const day = dateFormat ? formatTimestamp(iso, dateFormat) : formatLocaleDate(iso);
  const minute = String(wall.minute).padStart(2, '0');
  const time = hour12
    ? `${wall.hour % 12 || 12}:${minute} ${wall.hour < 12 ? 'AM' : 'PM'}`
    : `${String(wall.hour).padStart(2, '0')}:${minute}`;
  return `${day} ${time}`;
}

/**
 * A line's date and time on its author's clock, for the timestamp's tooltip.
 * The date is always included: across zones it often differs.
 */
export function theirTimeTitle(
  name: string,
  when: string | number | Date | null | undefined,
  zone: string | null | undefined,
  hour12 = false,
  dateFormat = '',
): string | undefined {
  const time = dateTimeInZone(when, zone, hour12, dateFormat);
  return time ? `${name}'s time: ${time} (${zone})` : undefined;
}

/** Every zone this browser knows, for a picker; empty on one too old to say. */
export function knownTimeZones(): string[] {
  try {
    return Intl.supportedValuesOf('timeZone');
  } catch {
    return [];
  }
}

/** The zones to suggest for a field holding `typed`: all but the one it already names. */
export function zonesBut(zones: readonly string[], typed: string | null | undefined): string[] {
  const held = (typed ?? '').trim().toLowerCase();
  return held ? zones.filter((z) => z.toLowerCase() !== held) : [...zones];
}

/** This device's own zone, or null when the browser won't say. */
export function deviceTimeZone(): string | null {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}
