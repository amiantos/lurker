// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Text matching shared by the highlight engine and the ignore content-pattern
// matcher, so both agree on word boundaries, globs and URL stripping.

import { createSchemedUrlRegex } from './urlPattern.js';

// 'substr' — substring (irssi's default -pattern)
// 'plain'  — whole-word literal
// 'glob'   — whole-word glob (* and ?)
// 'regex'  — raw regular expression
export type TextKind = 'substr' | 'plain' | 'glob' | 'regex';

export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function globToRegexSource(pattern: string): string {
  let out = '';
  for (const ch of pattern) {
    if (ch === '*') out += '.*';
    else if (ch === '?') out += '.';
    else out += escapeRegex(ch);
  }
  return out;
}

// Unicode letters, numbers and underscore, not ASCII-only `\w`, which treats `ł` as a
// boundary. The prefix is a consuming negated class because Safari < 16.4 lacks
// lookbehind.
const WORD_CHAR = '[\\p{L}\\p{N}_]';
const NON_WORD_CHAR = '[^\\p{L}\\p{N}_]';

// Returns null when the pattern does not compile.
export function buildTextTest(
  pattern: string,
  kind: TextKind,
  caseSensitive: boolean,
): ((text: string) => boolean) | null {
  if (kind === 'substr') {
    if (caseSensitive) return (text: string) => text.includes(pattern);
    const needle = pattern.toLowerCase();
    return (text: string) => text.toLowerCase().includes(needle);
  }
  const flags = caseSensitive ? '' : 'i';
  // No `u` flag: a user pattern may be invalid in Unicode mode (an unescaped `{`).
  if (kind === 'regex') {
    try {
      const re = new RegExp(pattern, flags);
      return (text: string) => re.test(text);
    } catch {
      return null;
    }
  }
  const body = kind === 'glob' ? globToRegexSource(pattern) : escapeRegex(pattern);
  const source = `(?:^|${NON_WORD_CHAR})(?:${body})(?!${WORD_CHAR})`;
  try {
    const re = new RegExp(source, flags + 'u');
    return (text: string) => re.test(text);
  } catch {
    return null;
  }
}

// Shared /g regex: safe only with .replace(), which resets lastIndex on each call.
const URL_RE = createSchemedUrlRegex();

// URLs become a space, not nothing, so the words on either side cannot fuse.
export function stripUrls(text: string): string {
  return text.replace(URL_RE, ' ');
}

// IRC formatting codes, the same set as the client renderer
// (vue_client/src/utils/nickColor.ts). A bare \x03 is a reset; \x03 followed
// by `,NN` is not a colour, so its digits stay text. \x04 takes hex colours (#558).
/* eslint-disable no-control-regex */
const FORMAT_RE =
  /\x03(?:\d{1,2}(?:,\d{1,2})?)?|\x04(?:[0-9A-Fa-f]{6}(?:,[0-9A-Fa-f]{6})?)?|[\x02\x0f\x11\x16\x1d\x1e\x1f]/g;
/* eslint-enable no-control-regex */

export function stripFormatting(text: string): string {
  return text.replace(FORMAT_RE, '');
}

/* eslint-disable no-control-regex */
const FORMAT_RE_STICKY = new RegExp(FORMAT_RE.source, 'y');
/* eslint-enable no-control-regex */

// Maps an offset in stripFormatting(raw) to the matching index in raw.
export function rawIndexForVisibleOffset(raw: string, visibleOffset: number): number {
  if (visibleOffset <= 0) return 0;
  let visible = 0;
  let i = 0;
  while (i < raw.length) {
    if (visible >= visibleOffset) return i;
    FORMAT_RE_STICKY.lastIndex = i;
    const m = FORMAT_RE_STICKY.exec(raw);
    if (m && m[0].length > 0) {
      i += m[0].length;
    } else {
      visible++;
      i++;
    }
  }
  return raw.length;
}

export function cleanForMatch(text: string): string {
  return stripUrls(stripFormatting(text));
}
