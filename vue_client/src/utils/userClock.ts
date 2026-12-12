// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { useSettingsStore } from '../stores/settings.js';
import { formatDateTime } from './timestamp.js';
import { is12Hour } from './timeZone.js';

/** Whether the user's message timestamp format is a 12-hour one. */
export function userHour12(): boolean {
  return is12Hour(useSettingsStore().effective('look.buffer.time_format') as string);
}

/**
 * A date and time in the locale's shape and the clock of the user's message
 * timestamps (#1661). Reads the settings store, so it is reactive in a
 * template or a computed.
 */
export function userDateTime(iso: string): string {
  return formatDateTime(iso, userHour12());
}
