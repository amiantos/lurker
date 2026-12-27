// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';

// The reactions this account last sent, newest first (#1659). The server
// records them and sends the whole list in `recent-reactions-changed`.
export const useRecentReactionsStore = defineStore('recentReactions', {
  state: () => ({ values: [] as string[] }),
  actions: {
    apply(values: unknown) {
      this.values = Array.isArray(values)
        ? values.filter((v): v is string => typeof v === 'string')
        : [];
    },
  },
});

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;

// One emoji: a text reaction (`lol`) is too wide for a quick button.
function isOneEmoji(value: string): boolean {
  return EMOJI_RE.test(value) && [...segmenter.segment(value)].length === 1;
}

// `❤️` and `❤` are one emoji, with and without its variation selector.
const bare = (value: string) => value.replaceAll('\uFE0F', '');

/** The quick row: recent emoji first, then the defaults not already there,
 *  as many as the defaults number. */
export function quickRow(recent: readonly string[], defaults: readonly string[]): string[] {
  const row: string[] = [];
  const seen = new Set<string>();
  for (const value of [...recent.filter(isOneEmoji), ...defaults]) {
    if (row.length === defaults.length) break;
    if (seen.has(bare(value))) continue;
    seen.add(bare(value));
    row.push(value);
  }
  return row;
}
