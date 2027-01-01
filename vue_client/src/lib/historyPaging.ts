// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The unit `limit` counts on a `history` request. The server pages in stored
// rows and the list folds presence runs, so the unit asked for must match the
// unit rendered: counting rows the list folds or hides leaves a page short,
// and not counting rows it draws singly pulls the server's whole scan window.
// pageUnitFor owns the mapping for all clients.
// The `smart` tier has no unit: what it hides depends on who spoke recently in
// this client. It asks as `all` does and can still see a short page.

import { useSettingsStore } from '../stores/settings.js';
import type { SettingScope } from '../stores/settings.js';
import { useViewport } from '../composables/useViewport.js';
import { asEventMode, eventModeKey, pageUnitFor } from '../../../shared/eventFilter.js';
import type { EventMode, PageUnit } from '../../../shared/eventFilter.js';

export type HistoryCountBy = PageUnit;

/**
 * The tier is device-scoped, except where one is set for the buffer or its
 * network (#1768): that one holds on a phone and a desktop alike. Safe outside
 * a component setup: useViewport's isMobile is a module-level ref.
 */
export function currentEventMode(scope?: SettingScope | null): EventMode {
  const settings = useSettingsStore();
  const { isMobile } = useViewport();
  return asEventMode(
    settings.scopedValue('chat.events', scope) ?? settings.effective(eventModeKey(isMobile.value)),
  );
}

// 'event' until settings load, when `effective` would answer the registry
// default: a wrong 'renderable' with consolidation off returns up to the
// server's whole scan window, a wrong 'event' only a short first page.
export function historyCountBy(scope?: SettingScope | null): HistoryCountBy {
  const settings = useSettingsStore();
  if (!settings.loaded) return 'event';
  return pageUnitFor(currentEventMode(scope), !!settings.effective('chat.consolidate_joins'));
}
