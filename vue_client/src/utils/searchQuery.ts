// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Inline message-search syntax: `from:nick in:#channel on:network freetext`. A bare prefix
// (`from:`) or an unknown `word:` token stays in the free text.

export interface SearchQuery {
  query: string;
  // Repeated `from:` values are ORed.
  from: string[];
  in: string;
  on: string;
}

export function parseSearchQuery(raw: unknown): SearchQuery {
  const filters: SearchQuery = { query: '', from: [], in: '', on: '' };
  const free: string[] = [];
  for (const token of String(raw || '')
    .trim()
    .split(/\s+/)) {
    if (!token) continue;
    const m = /^(from|in|on):(.+)$/i.exec(token);
    if (m) {
      const key = m[1].toLowerCase();
      if (key === 'from') filters.from.push(m[2]);
      else filters[key as 'in' | 'on'] = m[2];
    } else {
      free.push(token);
    }
  }
  filters.query = free.join(' ');
  return filters;
}
