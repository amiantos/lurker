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
    // A reader asking for no event noise wants a quieter buffer, not one that
    // lies about what happened. Being kicked, a topic change, and an invite
    // addressed to you all survive every tier.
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
    // Stored values arrive from a DB row and the wire, neither of which is
    // guaranteed to have been written by this version. Degrading to today's
    // behavior beats throwing inside a render pass.
    for (const bad of [undefined, null, '', 'smart-ish', 42, true]) {
      expect(asEventMode(bad)).toBe('all');
    }
    for (const mode of EVENT_MODES) expect(asEventMode(mode)).toBe(mode);
  });

  it('exposes both tier keys as enum settings with matching choices', () => {
    // Drift guard: the tier's values live in two places by necessity (the
    // registry validates writes, this module drives rendering).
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

  /// The tier's values stay ids and its wording lives in `choiceLabels`. Renaming
  /// a stored enum value to improve wording would be a migration paid for in
  /// orphaned rows — the same trap `chat.image_modal.enabled` documents.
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

  /// Every event setting lives in its own category, in narrowing order: the
  /// filter, then how survivors are folded, then the tuning for the one rung
  /// that needs it. Registry order IS render order, so this pins both.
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
      // The event kinds read in wire order — join, part/quit, nick, mode — with
      // the join-specific unmask tuning left trailing behind them.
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
    // ...and nothing event-shaped is left behind in Chat.
    expect(REGISTRY.filter((o) => o.category === 'chat' && o.group === 'consolidate')).toEqual([]);
  });
});

describe('page sizing', () => {
  it('matches the unit to what the client actually draws', () => {
    // The invariant the whole feature rests on: ask for a coarser unit than you
    // render and pages arrive looking empty; ask for a finer one and a single
    // page can drag in the server's entire scan window.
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
    // The unit has to be no FINER than what the client draws. A folding client
    // collapses a whole run of `+o` rows into one summary line, so counting
    // them would hand back a page of `limit` units that renders as two lines —
    // exactly the short-page loop this unit exists to prevent.
    expect(countsTowardPage(churnMode, 'renderable')).toBe(false);
  });

  it('stops counting a folded user limit under `renderable` (#1586)', () => {
    // Same rule, and the same direction: a limit bot's `+l` rows fold into the
    // run around them, so a page that counted them would render short.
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
    // The field is additive: an older client never sends it, and a newer one
    // might send a unit this build has never heard of.
    for (const bad of [undefined, null, 'renderable-ish', 7]) {
      expect(asPageUnit(bad)).toBe('event');
    }
    expect(asPageUnit('renderable')).toBe('renderable');
    expect(asPageUnit('chat')).toBe('chat');
  });
});
