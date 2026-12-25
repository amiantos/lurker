// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { ConsolidationGroup } from '../../../shared/consolidate.js';

// With `words` off (chat.mode_words, #1656) the phrase is the mode itself: `+l 50`.
export function limitPhrase(g: ConsolidationGroup, words = true): string {
  if (!words) return g.kind === 'limitRemoved' ? '-l' : g.value ? `+l ${g.value}` : '+l';
  if (g.kind === 'limitRemoved') return 'user limit removed';
  return g.value ? `user limit set to ${g.value}` : 'user limit set';
}

// Verbs for a folded run of member-status changes. Other letters fall back to
// `given +x` / `lost +x`.
const MODE_VERBS: Record<string, [string, string]> = {
  o: ['opped', 'deopped'],
  v: ['voiced', 'devoiced'],
};

// With `words` off (chat.mode_words, #1656) the changes are written as modes:
// ` +o-o` for a pair that cancelled out, ` -o+o` for one that came back.
export function modePhrase(g: ConsolidationGroup, words = true): string {
  const letter = g.letter ?? '';
  if (!words) {
    if (g.kind === 'modeGranted') return ` +${letter}`;
    if (g.kind === 'modeBriefly') return ` +${letter}-${letter}`;
    if (g.kind === 'modeRegranted') return ` -${letter}+${letter}`;
    return ` -${letter}`;
  }
  const be = g.visible.length + g.hidden !== 1 ? ' were ' : ' was ';
  const verb = MODE_VERBS[letter];
  const given = verb ? verb[0] : `given +${letter}`;
  if (g.kind === 'modeGranted') return `${be}${given}`;
  if (g.kind === 'modeBriefly') return `${be}briefly ${given}`;
  if (g.kind === 'modeRegranted') return `${be}${given} again`;
  return verb ? `${be}${verb[1]}` : ` lost +${letter}`;
}

export {
  consolidateRows,
  consolidateMessages,
  CONSOLIDATABLE_TYPES,
} from '../../../shared/consolidate.js';
