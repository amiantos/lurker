// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Id-list driver shared by the filter-only feed pages: `<column> IN (half
// UNION ALL half …)`, each half one bounded probe. SQLite walks the IN list in
// id order, so the outer ORDER BY needs no sort and the outer LIMIT bounds the
// table fetches.
// A half must apply exactly the row filters the outer query applies; a half
// that admits a row the page drops cuts the page's tail short.
// SQLite caps a compound at SQLITE_MAX_COMPOUND_SELECT (500) terms, so the
// halves are nested in chunks. The text varies with the number of halves, so
// the statement is prepared per call.
const COMPOUND_CHUNK = 200;

export function idInHalves(column: string, halves: string[]): string {
  const chunks: string[] = [];
  for (let i = 0; i < halves.length; i += COMPOUND_CHUNK) {
    chunks.push(`SELECT id FROM (${halves.slice(i, i + COMPOUND_CHUNK).join(' UNION ALL ')})`);
  }
  return `${column} IN (${chunks.join(' UNION ALL ')})`;
}
