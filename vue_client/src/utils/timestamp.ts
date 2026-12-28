// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Longest-first within each prefix so the regex prefers `HH` over `H`. There is
// no literal-escape syntax: a letter matching a token is substituted
// ("at h:mm" turns the "a" into am/pm).
const TOKEN_RE = /YYYY|MM|DD|HH|H|hh|h|mm|ss|a|A/g;

export function formatTimestamp(iso: string, fmt: string): string {
  if (!iso || !fmt) return '';
  const d = new Date(iso);
  const h24 = d.getHours();
  const h12 = h24 % 12 || 12;
  const tokens: Record<string, string> = {
    YYYY: String(d.getFullYear()),
    MM: String(d.getMonth() + 1).padStart(2, '0'),
    DD: String(d.getDate()).padStart(2, '0'),
    HH: String(h24).padStart(2, '0'),
    H: String(h24),
    hh: String(h12).padStart(2, '0'),
    h: String(h12),
    mm: String(d.getMinutes()).padStart(2, '0'),
    ss: String(d.getSeconds()).padStart(2, '0'),
    a: h24 < 12 ? 'am' : 'pm',
    A: h24 < 12 ? 'AM' : 'PM',
  };
  return fmt.replace(TOKEN_RE, (t) => tokens[t]);
}

// Local-time 'YYYY-MM-DD' for the day-change marker. Parses like
// formatTimestamp so the marker and the row times agree on the day.
export function formatDate(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return (
    `${d.getFullYear()}-` +
    `${String(d.getMonth() + 1).padStart(2, '0')}-` +
    `${String(d.getDate()).padStart(2, '0')}`
  );
}

// SQLite's `datetime('now')` yields 'YYYY-MM-DD HH:MM:SS' with no zone, which
// Date.parse reads as local time on most browsers; mark it UTC.
export function parseServerTimestamp(iso: string): number {
  if (!iso) return NaN;
  const hasTz = /[zZ]|[+-]\d{2}:?\d{2}$/.test(iso);
  const normalized = hasTz ? iso : iso.replace(' ', 'T') + 'Z';
  return Date.parse(normalized);
}

// The locale never changes at runtime, so module-level formatters are safe.
const RTF = new Intl.RelativeTimeFormat(undefined, { numeric: 'always', style: 'narrow' });
const DTF_DAY = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' });
// One per clock: the locale's own (undefined), 12-hour (true), 24-hour (false).
const DTF_DATETIME = new Map<boolean | undefined, Intl.DateTimeFormat>();
function dateTimeFormatter(hour12: boolean | undefined): Intl.DateTimeFormat {
  let fmt = DTF_DATETIME.get(hour12);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
      // Not `hour12: false`, which some engines print midnight as 24:00 for.
      ...(hour12 === undefined ? {} : { hourCycle: hour12 ? 'h12' : 'h23' }),
    });
    DTF_DATETIME.set(hour12, fmt);
  }
  return fmt;
}

// One per clock, as above: the weekday, the whole date and the time to the second.
const DTF_FULL = new Map<boolean, Intl.DateTimeFormat>();

// A line's whole date and time for its timestamp's tooltip (#1709): the row
// shows only the time, so far up a buffer nothing says which day it is.
export function formatFullDateTime(iso: string | undefined, hour12 = false): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  let fmt = DTF_FULL.get(hour12);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(undefined, {
      dateStyle: 'full',
      timeStyle: 'medium',
      hourCycle: hour12 ? 'h12' : 'h23',
    });
    DTF_FULL.set(hour12, fmt);
  }
  return fmt.format(d);
}

// Returns the raw string when it doesn't parse, as a tooltip fallback.
export function formatRelative(iso: string): string {
  if (!iso) return '';
  const t = parseServerTimestamp(iso);
  if (!Number.isFinite(t)) return iso;
  const diffMs = t - Date.now();
  const past = diffMs <= 0;
  const absMs = Math.abs(diffMs);
  let value: number;
  let unit: Intl.RelativeTimeFormatUnit;
  if (absMs < 60_000) {
    value = Math.round(absMs / 1000);
    unit = 'second';
  } else if (absMs < 3_600_000) {
    value = Math.round(absMs / 60_000);
    unit = 'minute';
  } else if (absMs < 86_400_000) {
    value = Math.round(absMs / 3_600_000);
    unit = 'hour';
  } else {
    value = Math.round(absMs / 86_400_000);
    unit = 'day';
  }
  return RTF.format(past ? -value : value, unit);
}

// Display only: the grouping key stays formatDate's locale-stable YYYY-MM-DD.
export function formatDayLabel(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return DTF_DAY.format(d);
}

// Takes ISO with a zone or SQLite's zoneless UTC. `hour12` picks the clock;
// omitted, the locale's.
export function formatDateTime(iso: string, hour12?: boolean): string {
  if (!iso) return '';
  const t = parseServerTimestamp(iso);
  if (!Number.isFinite(t)) return '';
  return dateTimeFormatter(hour12).format(t);
}

const DTF_TIME = new Map<boolean | undefined, Intl.DateTimeFormat>();
export function formatTimeOfDay(iso: string, hour12?: boolean): string {
  if (!iso) return '';
  const t = parseServerTimestamp(iso);
  if (!Number.isFinite(t)) return '';
  let fmt = DTF_TIME.get(hour12);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(undefined, {
      timeStyle: 'short',
      ...(hour12 === undefined ? {} : { hourCycle: hour12 ? 'h12' : 'h23' }),
    });
    DTF_TIME.set(hour12, fmt);
  }
  return fmt.format(t);
}

const DTF_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
export function formatLocaleDate(iso: string): string {
  if (!iso) return '';
  const t = parseServerTimestamp(iso);
  if (!Number.isFinite(t)) return '';
  return DTF_DATE.format(t);
}

// Sub-minute intervals round up to "1m": "0m" on the back-from-away divider
// looks broken.
export function formatDuration(fromIso: string, toIso: string): string {
  if (!fromIso || !toIso) return '';
  const fromMs = Date.parse(fromIso);
  const toMs = Date.parse(toIso);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return '';
  const totalMin = Math.max(1, Math.round((toMs - fromMs) / 60000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (mins || parts.length === 0) parts.push(`${mins}m`);
  return parts.join(' ');
}
