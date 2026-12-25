// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The event-noise tier (#666): which presence events reach the message list.
// Resolved client-side; the server only needs the page unit (PageUnit).

import { CONSOLIDATABLE_TYPES } from './consolidate.js';
import { isFoldableMode, type ModeChange } from './modes.js';

/**
 * - `all`: every event renders, folded into summary lines under `chat.consolidate_joins`.
 * - `smart`: events render only for nicks who have recently spoken.
 * - `none`: no event rows.
 */
export type EventMode = 'all' | 'smart' | 'none';

/** In escalating strictness, which is also the UI's order. */
export const EVENT_MODES = ['all', 'smart', 'none'] as const;

export const EVENT_MODE_KEY = 'chat.events';
export const EVENT_MODE_KEY_MOBILE = 'chat.events.mobile';

/**
 * The web app switches on viewport width; a native phone client is always
 * mobile. Only the tier is device-scoped, the `chat` modifiers are global.
 */
export function eventModeKey(isMobile: boolean): string {
  return isMobile ? EVENT_MODE_KEY_MOBILE : EVENT_MODE_KEY;
}

export function asEventMode(value: unknown): EventMode {
  return (EVENT_MODES as readonly string[]).includes(value as string)
    ? (value as EventMode)
    : 'all';
}

/**
 * The row types `none` hides. Kept separate from CONSOLIDATABLE_TYPES, which
 * also defines the `renderable` page unit; foldable mode rows fold into the
 * summary (foldsIntoRun) without being in that set.
 */
export const NOISE_TYPES: ReadonlySet<string> = new Set([...CONSOLIDATABLE_TYPES, 'mode']);

export function isNoiseType(type: string): boolean {
  return NOISE_TYPES.has(type);
}

/**
 * The row types retention ages out early. `kick` / `topic` / `invite` are too rare to be worth pruning.
 * idx_messages_noise_time and the noise-sweep statements generate their type lists from it;
 * ensureNoiseIndexCurrent rebuilds the index at boot when the set changes,
 * because the statements' INDEXED BY would otherwise fail against a stale index.
 */
export const EARLY_PRUNE_TYPES: ReadonlySet<string> = new Set([
  ...NOISE_TYPES,
  'motd',
  'usermode',
  'away',
  'back',
]);

/**
 * What a `history` request's `limit` counts.
 * - `event`: every stored row.
 * - `renderable`: rows outside CONSOLIDATABLE_TYPES, less the mode rows that fold with them.
 * - `chat`: rows outside NOISE_TYPES.
 * `smart` has no unit: what it hides depends on who spoke recently in that client.
 */
export type PageUnit = 'event' | 'renderable' | 'chat';

export function asPageUnit(value: unknown): PageUnit {
  return value === 'renderable' || value === 'chat' ? value : 'event';
}

export interface PageCountable {
  type: string;
  modes?: readonly ModeChange[] | null;
}

/**
 * The unit must be no finer than what the client renders: counting rows that
 * collapse to nothing yields a full page that draws as a few lines (#10).
 * Counting fewer rows than are drawn only makes the page longer than asked.
 */
export function countsTowardPage(row: PageCountable, unit: PageUnit): boolean {
  if (unit === 'renderable') {
    if (CONSOLIDATABLE_TYPES.has(row.type)) return false;
    return !(row.type === 'mode' && isFoldableMode(row.modes));
  }
  if (unit === 'chat') return !NOISE_TYPES.has(row.type);
  return true;
}

export function pageUnitFor(mode: EventMode, consolidate: boolean): PageUnit {
  if (mode === 'none') return 'chat';
  return consolidate ? 'renderable' : 'event';
}
