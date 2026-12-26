// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The notification ladder (#359): one radio group per buffer or network. "Nothing" and "Muted"
// are ignore rules; "All messages" is the channel-only notify_always flag.
// "Suppress Highlights" (#1414) is a separate NOHIGHLIGHT rule at the same scope, never merged
// into the rung's rule.
// The menu shows every silencing rule at exactly that scope, not only the ones it writes.
// Rows governed by a rule that is not one of the menu's own shapes are disabled: a change
// from here would rewrite or strand what the user typed.

import { CircleDotIcon, CircleIcon } from '@lucide/vue';
import { checkboxItem, type ContextMenuItem } from './useContextMenu.js';
import { useIgnoresStore } from '../stores/ignores.js';
import { useChannelNotifyStore } from '../stores/channelNotify.js';
import { canonicalizeLevels, type IgnoreRule } from '../utils/ignoreMatch.js';

type Rung = 'all' | 'highlights' | 'nothing' | 'muted';

export const CUSTOM_NOTE = 'Set by a custom ignore rule';

// null for 'all' and 'highlights', which carry no ignore rule.
function levelsForRung(rung: Rung): string[] | null {
  if (rung === 'nothing') return canonicalizeLevels(['NONOTIFY']);
  if (rung === 'muted') return canonicalizeLevels(['NOUNREAD', 'NONOTIFY']);
  return null;
}

function sameLevels(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((l) => set.has(l));
}

// A NOUNREAD-only rule (only reachable by a hand-typed /ignore) still notifies,
// so it falls through to `base`.
function rungFromLevels(levels: string[], base: Rung): Rung {
  if (levels.includes('NONOTIFY')) return levels.includes('NOUNREAD') ? 'muted' : 'nothing';
  return base;
}

export function useNotifyLadder() {
  const ignores = useIgnoresStore();
  const channelNotify = useChannelNotifyStore();

  function rungItem(label: string, active: boolean, onClick: () => void): ContextMenuItem {
    return { label, icon: active ? CircleDotIcon : CircleIcon, onClick };
  }

  // A custom mute rule disables the rungs but not the Suppress Highlights box, and the reverse.
  function guarded(
    state: { muteCustom: boolean; suppressCustom: boolean },
    rungs: ContextMenuItem[],
    box: ContextMenuItem | null,
  ): ContextMenuItem[] {
    const off = (row: ContextMenuItem) => ({ ...row, disabled: true });
    const rows: ContextMenuItem[] = [
      { heading: 'Notifications' },
      ...(state.muteCustom ? rungs.map(off) : rungs),
    ];
    if (box) rows.push(state.suppressCustom ? off(box) : box);
    if (state.muteCustom || (box && state.suppressCustom)) rows.push({ note: CUSTOM_NOTE });
    return rows;
  }

  // channels null = network-wide rule. A stale rule is removed from its own scope
  // (existing.networkId, null = global), so a hand-typed global mute is not orphaned.
  function reconcileRule(
    addNetworkId: number,
    existing: { id: number; levels: string[]; networkId: number | null } | null,
    want: string[] | null,
    channels: string[] | null,
  ): void {
    if (existing && want && sameLevels(existing.levels, want)) return;
    if (existing) ignores.removeRule(existing.networkId, { id: existing.id });
    if (want) {
      const rule: IgnoreRule = {
        mask: null,
        channels,
        pattern: null,
        patternKind: 'substr',
        levels: want,
        isExcept: false,
        expiresAt: null,
      };
      ignores.addRule(addNetworkId, rule);
    }
  }

  // `find` runs at the tap, not when the menu opens (#1136).
  function suppressItem(
    networkId: number,
    shown: boolean,
    find: () => { id: number; networkId: number | null } | null,
    channels: string[] | null,
  ): ContextMenuItem {
    return checkboxItem('Suppress Highlights', shown, (next) => {
      const existing = find();
      if (next && !existing) {
        ignores.addRule(networkId, {
          mask: null,
          channels,
          pattern: null,
          patternKind: 'substr',
          levels: ['NOHIGHLIGHT'],
          isExcept: false,
          expiresAt: null,
        });
      } else if (!next && existing) {
        ignores.removeRule(existing.networkId, { id: existing.id });
      }
    });
  }

  // `bufferId` is undefined until the buffer's id is known; it then has no flag.
  function channelItems(
    networkId: number,
    target: string,
    bufferId: number | undefined,
  ): ContextMenuItem[] {
    const notifyAlways = channelNotify.notifyAlways(bufferId);
    const state = ignores.bufferSilencing(networkId, target);
    const { levels } = state;
    // A silencing rule wins over All messages, as the ignore veto does when a line arrives.
    const current: Rung =
      notifyAlways && !levels.includes('NONOTIFY') ? 'all' : rungFromLevels(levels, 'highlights');
    // Reconciles against the state when tapped, not when the menu opened (#1136).
    const set = (rung: Rung) => {
      if ((rung === 'all') !== channelNotify.notifyAlways(bufferId)) {
        channelNotify.setNotifyAlways({ id: bufferId, networkId, target }, rung === 'all');
      }
      reconcileRule(networkId, ignores.bufferMuteRule(networkId, target), levelsForRung(rung), [
        target.toLowerCase(),
      ]);
    };
    return guarded(
      state,
      [
        rungItem('All messages', current === 'all', () => set('all')),
        rungItem('Highlights only', current === 'highlights', () => set('highlights')),
        rungItem('Nothing', current === 'nothing', () => set('nothing')),
        rungItem('Muted', current === 'muted', () => set('muted')),
      ],
      suppressItem(
        networkId,
        levels.includes('NOHIGHLIGHT'),
        () => ignores.bufferSuppressRule(networkId, target),
        [target.toLowerCase()],
      ),
    );
  }

  function dmItems(networkId: number, target: string): ContextMenuItem[] {
    const state = ignores.bufferSilencing(networkId, target);
    const current: Rung = rungFromLevels(state.levels, 'all');
    const set = (rung: Rung) =>
      reconcileRule(networkId, ignores.bufferMuteRule(networkId, target), levelsForRung(rung), [
        target.toLowerCase(),
      ]);
    return guarded(
      state,
      [
        rungItem('All messages', current === 'all', () => set('all')),
        rungItem('Nothing', current === 'nothing', () => set('nothing')),
        rungItem('Muted', current === 'muted', () => set('muted')),
      ],
      null,
    );
  }

  function networkItems(networkId: number): ContextMenuItem[] {
    const state = ignores.networkSilencing(networkId);
    const { levels } = state;
    const current: Rung = rungFromLevels(levels, 'highlights');
    const set = (rung: Rung) =>
      reconcileRule(networkId, ignores.networkMuteRule(networkId), levelsForRung(rung), null);
    return guarded(
      state,
      [
        rungItem('Highlights only', current === 'highlights', () => set('highlights')),
        rungItem('Nothing', current === 'nothing', () => set('nothing')),
        rungItem('Muted', current === 'muted', () => set('muted')),
      ],
      suppressItem(
        networkId,
        levels.includes('NOHIGHLIGHT'),
        () => ignores.networkSuppressRule(networkId),
        null,
      ),
    );
  }

  return { channelItems, dmItems, networkItems };
}
