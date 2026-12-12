// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { useViewport } from '../composables/useViewport.js';
import { useSettingsStore } from '../stores/settings.js';
import {
  formatDateTime,
  formatLocaleDate,
  formatTimeOfDay,
  formatTimestamp,
  parseServerTimestamp,
} from './timestamp.js';
import { is12Hour } from './timeZone.js';

// The timestamp format the message list is using: the modern layout's where
// that layout is on, which a phone-width viewport always has (MessageList's
// compactMode).
function messageTimeFormat(): string {
  const settings = useSettingsStore();
  const modern =
    useViewport().isMobile.value || settings.effective('look.message.layout') === 'modern';
  return String(
    settings.effective(modern ? 'look.buffer.time_format_modern' : 'look.buffer.time_format') ?? '',
  );
}

/**
 * Whether the user's message timestamps are 12-hour. Undefined where the
 * format names no hour (an empty one hides the time): nothing was chosen.
 */
export function userHour12(): boolean | undefined {
  const format = messageTimeFormat();
  return /[Hh]/.test(format) ? is12Hour(format) : undefined;
}

// look.buffer.date_format, as tokens over a server timestamp. Empty when the
// setting is (the locale's date is wanted) or the time does not parse.
function tokenDate(iso: string): string {
  const format = String(useSettingsStore().effective('look.buffer.date_format') ?? '');
  const t = parseServerTimestamp(iso);
  return format && Number.isFinite(t) ? formatTimestamp(new Date(t).toISOString(), format) : '';
}

/**
 * A calendar date in the user's date format (look.buffer.date_format), or the
 * locale's where that is empty. Reads the settings store, so it is reactive in
 * a template or a computed.
 */
export function userDate(iso: string): string {
  return tokenDate(iso) || formatLocaleDate(iso);
}

/**
 * A date and time: the user's date format, then the time on the clock of
 * their message timestamps (#1661), or the locale's clock where those show no
 * hour. With no date format, the locale's own date and time. Reactive as
 * userDate is.
 */
export function userDateTime(iso: string): string {
  const date = tokenDate(iso);
  if (!date) return formatDateTime(iso, userHour12());
  return `${date} ${formatTimeOfDay(iso, userHour12())}`;
}
