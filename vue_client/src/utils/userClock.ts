// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { useViewport } from '../composables/useViewport.js';
import { useSettingsStore } from '../stores/settings.js';
import { formatDateTime } from './timestamp.js';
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

/**
 * A date and time in the locale's shape and the clock of the user's message
 * timestamps (#1661), or the locale's clock where those show no hour. Reads
 * the settings store, so it is reactive in a template or a computed.
 */
export function userDateTime(iso: string): string {
  return formatDateTime(iso, userHour12());
}
