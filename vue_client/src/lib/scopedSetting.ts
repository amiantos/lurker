// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A setting as it reads in one buffer (#1768), for what shows it to the user:
// /get, /set -buffer and the Buffer settings modal.

import { useSettingsStore } from '../stores/settings.js';
import type { SettingScope } from '../stores/settings.js';
import { EVENT_MODE_KEY } from '../../../shared/eventFilter.js';
import type { SettingValue } from '../../../shared/settingsRegistry.js';
import { currentEventMode } from './historyPaging.js';

/**
 * `effectiveFor`, except for the event tier: with nothing set for the buffer or
 * its network it is this device class's key, not `chat.events`.
 */
export function settingHere(
  key: string,
  scope: SettingScope | null | undefined,
): SettingValue | undefined {
  if (key === EVENT_MODE_KEY) return currentEventMode(scope);
  return useSettingsStore().effectiveFor(key, scope);
}
