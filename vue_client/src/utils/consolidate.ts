// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client-side wrapper around the shared consolidation algorithm: a re-export,
// plus the client-only conveniences that have no place in the shared module.

import type { ConsolidationGroup } from '../../../shared/consolidate.js';

// The words for a run's user limit. Here and not in the shared module because
// a summary's wording is each client's own, and here and not in the list
// because a copied log says it the same way.
//
// With `words` off (chat.mode_words, #1656) it is the mode itself: `+l 50`.
export function limitPhrase(g: ConsolidationGroup, words = true): string {
  if (!words) return g.kind === 'limitRemoved' ? '-l' : g.value ? `+l ${g.value}` : '+l';
  if (g.kind === 'limitRemoved') return 'user limit removed';
  return g.value ? `user limit set to ${g.value}` : 'user limit set';
}

// The verb for a folded run of member-status changes, e.g. " were opped".
//
// Only the LETTER travels on the group — the words are each client's own
// business, the same way "joined" and "changed host" are — so this table lives
// here rather than in shared/consolidate.ts.
//
// `o` and `v` are effectively all real traffic and get proper verbs. Anything
// else falls back to the token: inventing English for `+a` on an ircd nobody
// in the room runs would be guessing, and `was given +a` is honest and
// readable. Revocation says "lost", which needs no copula, so it reads the
// same for one name or ten.
const MODE_VERBS: Record<string, [string, string]> = {
  o: ['opped', 'deopped'],
  v: ['voiced', 'devoiced'],
};

// All four mode kinds get their own words. A pair that cancelled out says
// "briefly" and one that came back says "again", the way joinedAndLeft and
// reconnected do: read as its end state alone, "-o then +o" came out as "was
// deopped" for someone who finished the run with op.
//
// With `words` off (chat.mode_words, #1656) the run's changes are written as
// modes, first and last: ` +o`, ` -o`, ` +o-o` for a pair that cancelled out,
// ` -o+o` for one that came back.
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
