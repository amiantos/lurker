// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Formatters for command output shown in the system buffer (#355).

/**
 * Space-aligned rows, each column as wide as its widest cell. The last cell is
 * not padded; a missing cell is empty.
 */
export function formatColumns(rows: string[][], gap = 2): string[] {
  if (!rows.length) return [];

  const colCount = Math.max(...rows.map((r) => r.length));
  const widths: number[] = [];
  for (let c = 0; c < colCount; c++) {
    widths[c] = Math.max(0, ...rows.map((r) => (r[c] ?? '').length));
  }

  const sep = ' '.repeat(Math.max(0, gap));
  return rows.map((row) => {
    const last = row.length - 1;
    const line = row.map((cell, c) => (c === last ? cell : cell.padEnd(widths[c]))).join(sep);
    // An empty final cell still has a separator in front of it.
    return line.replace(/ +$/, '');
  });
}
