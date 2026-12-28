// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What an emoji row shows for a search field: the account's most used emoji
// and the defaults, or the matches for what is typed. Shared by the reaction
// picker and the composer's emoji panel (#1751).

import { computed, type Ref } from 'vue';
import { quickRow, useTopReactionsStore } from '../stores/topReactions.js';
import { searchEmojiByWordSync } from '../utils/emojiShortcodes.js';
import { emojiFn } from './useEmoji.js';
import type { EmojiMatch } from '../utils/emojiData.js';

// Enough to fill a desktop row for an account with no history yet.
const QUICK = [
  '👍',
  '❤️',
  '😂',
  '🎉',
  '😮',
  '😢',
  '👀',
  '🙏',
  '🔥',
  '💯',
  '😭',
  '🤔',
  '👏',
  '😅',
  '🙌',
  '💀',
];
// A search shows this many matches: a few scrolls of the row, not the whole table.
const MATCHES = 24;

export function useEmojiPicks(typed: Readonly<Ref<string>>) {
  // The emoji this account uses most lead the row, with the defaults after them
  // (#1659). The row scrolls sideways, so nothing is cut to fit.
  const quick = computed(() => quickRow(useTopReactionsStore().values, QUICK));

  // Colons are optional: the field only ever names an emoji. Two characters
  // before searching, as in the composer's picker (#402). Anything may be typed,
  // to match a description (`crying face`, `flag: canada`, #1660). Reading
  // emojiFn() recomputes this once the lazily-loaded table lands.
  const matches = computed<EmojiMatch[]>(() => {
    if (!emojiFn()) return [];
    const query = typed.value.trim().replace(/^:/, '').replace(/:$/, '').trim();
    return query.length >= 2 ? searchEmojiByWordSync(query, MATCHES) : [];
  });

  return { quick, matches };
}
