// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What a copy takes from the profile card (#1736): `Label: value` lines, where
// the browser's own text is a column of labels and values with no pairing.

import { touches } from './copyLog.js';

export interface ProfileRow {
  // Matches the `data-row` on the row's <dt> and <dd>.
  id: string;
  label: string;
  // One line each. "Also" holds several.
  values: string[];
  // From the WHOIS reply, not from metadata the nick published.
  whois: boolean;
}

export function profileLines(rows: ProfileRow[]): string[] {
  return rows.flatMap((row) => row.values.map((value) => `${row.label}: ${value}`));
}

export interface ProfileSelection {
  // Row ids from the first cell with selected text to the last.
  ids: string[];
  // The selection is inside one label or one value: the browser's text is the copy.
  withinCell: boolean;
}

export function profileRowsInSelection(root: Element, range: Range): ProfileSelection {
  const cells = Array.from(root.querySelectorAll<HTMLElement>('[data-row]'));
  const first = cells.findIndex((cell) => touches(range, cell));
  const last = cells.findLastIndex((cell) => touches(range, cell));
  if (first === -1) return { ids: [], withinCell: false };
  const ids: string[] = [];
  for (const cell of cells.slice(first, last + 1)) {
    const id = cell.dataset.row!;
    if (!ids.includes(id)) ids.push(id);
  }
  return { ids, withinCell: first === last };
}
