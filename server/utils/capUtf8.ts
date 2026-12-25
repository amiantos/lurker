// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// capText for a budget counted in UTF-8 bytes (#1051): ext4 and APFS allow 255
// bytes per file name. A lone surrogate counts as the three bytes of U+FFFD.

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Cuts between graphemes, or between code points when the first grapheme
 *  alone exceeds the budget. */
export function capUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  if (maxBytes <= 0) return '';
  // Every code unit is at least one byte, so nothing past `maxBytes` units
  // fits. One code point further lets the grapheme ending at the cut see what
  // follows it.
  let end = 0;
  let bytes = 0;
  for (const { segment } of graphemes.segment(text.slice(0, maxBytes + 2))) {
    bytes += utf8Bytes(segment);
    if (bytes > maxBytes) break;
    end += segment.length;
  }
  if (end > 0) return text.slice(0, end);
  // The first grapheme alone exceeds the budget (a pile of combining marks):
  // cut between code points.
  bytes = 0;
  for (const cp of text) {
    bytes += utf8Bytes(cp);
    if (bytes > maxBytes) break;
    end += cp.length;
  }
  return text.slice(0, end);
}
