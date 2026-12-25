// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { CONSOLIDATABLE_TYPES } from './consolidate.js';
import {
  EVENT_MODES,
  EVENT_MODE_KEY,
  EVENT_MODE_KEY_MOBILE,
  NOISE_TYPES,
  asEventMode,
  asPageUnit,
  countsTowardPage,
  eventModeKey,
  isNoiseType,
  pageUnitFor,
} from './eventFilter.js';
import { REGISTRY, CATEGORIES } from './settingsRegistry.js';

describe('the noise set', () => {
  it('is everything consolidation folds, plus mode', () => {
    expect(NOISE_TYPES).toEqual(new Set([...CONSOLIDATABLE_TYPES, 'mode']));
  });

  it('spares the event types that carry information rather than churn', () => {
    for (const type of ['kick', 'topic', 'invite', 'error', 'message', 'action', 'notice']) {
      expect(isNoiseType(type)).toBe(false);
    }
  });

  it('hides presence churn and mode changes', () => {
    for (const type of ['join', 'part', 'quit', 'nick', 'chghost', 'mode']) {
      expect(isNoiseType(type)).toBe(true);
    }
  });
});

describe('tier resolution', () => {
  it('reads the mobile key on mobile and the desktop key otherwise', () => {
    expect(eventModeKey(true)).toBe(EVENT_MODE_KEY_MOBILE);
    expect(eventModeKey(false)).toBe(EVENT_MODE_KEY);
  });

  it('falls back to `all` for anything unrecognized', () => {
    // Stored values come from a DB row and the wire, possibly written by another version.
    for (const bad of [undefined, null, '', 'smart-ish', 42, true]) {
      expect(asEventMode(bad)).toBe('all');
    }
    for (const mode of EVENT_MODES) expect(asEventMode(mode)).toBe(mode);
  });

  it('exposes both tier keys as enum settings with matching choices', () => {
    // Drift guard: the tier's values live in both the registry and this module.
    for (const key of [EVENT_MODE_KEY, EVENT_MODE_KEY_MOBILE]) {
      const opt = REGISTRY.find((o) => o.key === key);
      expect(opt?.type).toBe('enum');
      expect(opt?.type === 'enum' && opt.choices).toEqual([...EVENT_MODES]);
      expect(opt?.default).toBe('all');
    }
  });

  it('has retired the standalone smart-filter switch', () => {
    expect(REGISTRY.find((o) => o.key === 'chat.smart_filter')).toBeUndefined();
  });

  /// Renaming a stored enum value would orphan saved rows; wording lives in `choiceLabels`.
  it('labels the tier choices without renaming the stored values', () => {
    for (const key of [EVENT_MODE_KEY, EVENT_MODE_KEY_MOBILE]) {
      const opt = REGISTRY.find((o) => o.key === key);
      expect(opt?.type === 'enum' && opt.choiceLabels).toEqual({
        all: 'No filter',
        smart: 'Smart filter',
        none: 'Hide all',
      });
    }
  });

  /// Registry order is render order.
  it('collects every event setting into the Events category, in narrowing order', () => {
    const events = REGISTRY.filter((o) => o.category === 'events');
    expect(events.map((o) => o.key)).toEqual([
      'chat.events',
      'chat.events.mobile',
      'chat.consolidate_joins',
      'chat.consolidate_max_names',
      'chat.show_event_host',
      'chat.show_join_account',
      'chat.mode_words',
      'chat.smart_filter_delay',
      'chat.smart_filter_join',
      'chat.smart_filter_quit',
      'chat.smart_filter_nick',
      // Event kinds in wire order; the join-specific unmask tuning trails them.
      'chat.smart_filter_mode',
      'chat.smart_filter_join_unmask',
    ]);
    expect([...new Set(events.map((o) => o.group))]).toEqual([
      'event-filter',
      'consolidate',
      'smart-filter',
    ]);
    // The category has to exist in the sidebar, or the pane is unreachable.
    expect(CATEGORIES.find((c) => c.id === 'events')).toEqual({
      id: 'events',
      label: 'Events',
      kind: 'registry',
    });
    expect(REGISTRY.filter((o) => o.category === 'chat' && o.group === 'consolidate')).toEqual([]);
  });
});

describe('page sizing', () => {
  it('matches the unit to what the client actually draws', () => {
    // A coarser unit than the client renders makes pages look empty; a finer
    // one lets a single page drag in the server's entire scan window.
    expect(pageUnitFor('all', true)).toBe('renderable');
    expect(pageUnitFor('all', false)).toBe('event');
    expect(pageUnitFor('smart', true)).toBe('renderable');
    expect(pageUnitFor('smart', false)).toBe('event');
    // `none` draws nothing for any noise type, so consolidation is moot.
    expect(pageUnitFor('none', true)).toBe('chat');
    expect(pageUnitFor('none', false)).toBe('chat');
  });

  const churnMode = {
    type: 'mode',
    modes: [{ mode: '+o', param: 'alice', kind: 'prefix' as const }],
  };
  const banMode = {
    type: 'mode',
    modes: [{ mode: '+b', param: '*!*@host', kind: 'list' as const }],
  };

  it('counts every row under `event`', () => {
    for (const type of [...NOISE_TYPES, 'message', 'kick']) {
      expect(countsTowardPage({ type }, 'event')).toBe(true);
    }
    expect(countsTowardPage(churnMode, 'event')).toBe(true);
  });

  it('makes no mode row count under `chat`', () => {
    // `none` hides every mode row, churn or not, so none of them spend budget.
    expect(countsTowardPage(churnMode, 'chat')).toBe(false);
    expect(countsTowardPage(banMode, 'chat')).toBe(false);
    expect(countsTowardPage({ type: 'mode' }, 'chat')).toBe(false);
  });

  it('stops counting folded op/voice churn under `renderable`', () => {
    // A folding client collapses a run of `+o` rows into one summary line, so
    // counting them would return a page that renders short.
    expect(countsTowardPage(churnMode, 'renderable')).toBe(false);
  });

  it('stops counting a folded user limit under `renderable` (#1586)', () => {
    // A limit bot's `+l` rows fold into the run around them.
    const limit = { type: 'mode', modes: [{ mode: '+l', param: '50', kind: 'chan' as const }] };
    expect(countsTowardPage(limit, 'renderable')).toBe(false);
    expect(countsTowardPage(limit, 'event')).toBe(true);
    // Any other channel mode alongside it and the row stands alone, and counts.
    expect(
      countsTowardPage(
        {
          type: 'mode',
          modes: [
            { mode: '+l', param: '50', kind: 'chan' as const },
            { mode: '+m', kind: 'chan' as const },
          ],
        },
        'renderable',
      ),
    ).toBe(true);
  });

  it('keeps counting the mode rows that still stand alone', () => {
    expect(countsTowardPage(banMode, 'renderable')).toBe(true);
    // Mixed: one ban in the message and the whole row renders, so it counts.
    expect(
      countsTowardPage(
        {
          type: 'mode',
          modes: [
            { mode: '+o', param: 'alice', kind: 'prefix' as const },
            { mode: '-b', param: '*!*@host', kind: 'list' as const },
          ],
        },
        'renderable',
      ),
    ).toBe(true);
    // Unstamped backlog never folds, so it must never stop counting either.
    expect(
      countsTowardPage({ type: 'mode', modes: [{ mode: '+o', param: 'alice' }] }, 'renderable'),
    ).toBe(true);
    expect(countsTowardPage({ type: 'mode' }, 'renderable')).toBe(true);
  });

  it('makes presence churn free under both of the counted units', () => {
    for (const unit of ['renderable', 'chat'] as const) {
      expect(countsTowardPage({ type: 'join' }, unit)).toBe(false);
      expect(countsTowardPage({ type: 'quit' }, unit)).toBe(false);
      expect(countsTowardPage({ type: 'message' }, unit)).toBe(true);
      expect(countsTowardPage({ type: 'kick' }, unit)).toBe(true);
    }
  });

  it('falls back to `event` for an unrecognized wire value', () => {
    // An older client never sends the field; a newer one may send an unknown unit.
    for (const bad of [undefined, null, 'renderable-ish', 7]) {
      expect(asPageUnit(bad)).toBe('event');
    }
    expect(asPageUnit('renderable')).toBe('renderable');
    expect(asPageUnit('chat')).toBe('chat');
  });
});
