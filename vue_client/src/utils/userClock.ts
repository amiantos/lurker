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

// A phone-width viewport always uses the modern layout (MessageList's compactMode).
function messageTimeFormat(): string {
  const settings = useSettingsStore();
  const modern =
    useViewport().isMobile.value || settings.effective('look.message.layout') === 'modern';
  return String(
    settings.effective(modern ? 'look.buffer.time_format_modern' : 'look.buffer.time_format') ?? '',
  );
}

/** Undefined where the timestamp format names no hour. */
export function userHour12(): boolean | undefined {
  const format = messageTimeFormat();
  return /[Hh]/.test(format) ? is12Hour(format) : undefined;
}

// Empty when look.buffer.date_format is empty or the time does not parse.
function tokenDate(iso: string): string {
  const format = String(useSettingsStore().effective('look.buffer.date_format') ?? '');
  const t = parseServerTimestamp(iso);
  return format && Number.isFinite(t) ? formatTimestamp(new Date(t).toISOString(), format) : '';
}

export function userDate(iso: string): string {
  return tokenDate(iso) || formatLocaleDate(iso);
}

/**
 * The time follows the 12/24-hour clock of the message timestamps (#1661), or
 * the locale's where their format names no hour.
 */
export function userDateTime(iso: string): string {
  const date = tokenDate(iso);
  if (!date) return formatDateTime(iso, userHour12());
  return `${date} ${formatTimeOfDay(iso, userHour12())}`;
}
