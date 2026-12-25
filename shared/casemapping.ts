// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// IRC target case-folding per the server's ISUPPORT CASEMAPPING (#707).
//
//   ascii           A-Z → a-z
//   rfc1459         ascii plus [ \ ] ^ → { | } ~  (the RFC 2812 default)
//   rfc1459-strict  ascii plus [ \ ]   → { | }
//   rfc7613         full Unicode (Ergo)
//
// ^ folds down to ~, as every ircd tolower table and irc-framework do. RFC
// 2812's prose, quoted in #707, states the opposite direction.
//
// rfc7613 folds with toLowerCase(), not PRECIS: the server enforces PRECIS, and
// existing target_folded rows were built with toLowerCase().

export type Casemapping = 'ascii' | 'rfc1459' | 'rfc1459-strict' | 'rfc7613';

/**
 * Undefined for an unrecognized or absent token, so the network keeps the
 * toLowerCase() fold. 'strict-rfc1459' is irc-framework's spelling of 'rfc1459-strict'.
 */
export function normalizeCasemapping(raw: unknown): Casemapping | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.trim().toLowerCase()) {
    case 'ascii':
      return 'ascii';
    case 'rfc1459':
      return 'rfc1459';
    case 'rfc1459-strict':
    case 'strict-rfc1459':
      return 'rfc1459-strict';
    case 'rfc7613':
    case 'utf8':
      return 'rfc7613';
    default:
      return undefined;
  }
}

// Code points in [65, bound] fold +32.
const UPPER_BOUND: Record<Casemapping, number> = {
  ascii: 90, // 'Z'
  'rfc1459-strict': 93, // ']'
  rfc1459: 94, // '^'
  rfc7613: 0, // unused: folded with toLowerCase()
};

/**
 * null/undefined (no mapping declared) and rfc7613 use toLowerCase(), which
 * every target_folded row of an undeclared network was built with (#707).
 */
export function foldTargetWith(mapping: Casemapping | null | undefined, target: string): string {
  if (mapping == null || mapping === 'rfc7613') return target.toLowerCase();
  const bound = UPPER_BOUND[mapping];
  let out = '';
  for (let i = 0; i < target.length; i++) {
    const c = target.charCodeAt(i);
    out += c >= 65 && c <= bound ? String.fromCharCode(c + 32) : target[i];
  }
  return out;
}
