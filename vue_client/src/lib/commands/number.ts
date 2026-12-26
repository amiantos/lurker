// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Parsers for /number and /go (#1734).

import { parseBufferNumber } from '../../../../shared/bufferNumbers.js';

export type NumberCommand =
  | { kind: 'set'; number: number }
  // No argument: the buffer gives its number up.
  | { kind: 'clear' }
  | { kind: 'list' }
  | { kind: 'error'; message: string };

export const NUMBER_USAGE = 'usage: /number <n> · /number (no number: take it away) · /number list';
export const GO_USAGE = 'usage: /go <n> (a number given with /number)';

export function parseNumberCommand(argLine: string): NumberCommand {
  const words = (argLine || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { kind: 'clear' };
  if (words.length === 1) {
    const word = words[0].toLowerCase();
    if (word === 'list' || word === 'ls') return { kind: 'list' };
    const number = parseBufferNumber(word);
    if (number !== null) return { kind: 'set', number };
  }
  return { kind: 'error', message: NUMBER_USAGE };
}

/** The number `/go` was given, or null for anything else. */
export function parseGoCommand(argLine: string): number | null {
  return parseBufferNumber((argLine || '').trim());
}
