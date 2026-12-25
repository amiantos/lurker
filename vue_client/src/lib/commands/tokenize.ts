// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Quote-aware argument tokenizer for slash commands, mirroring irssi's parsing
// of /network option args.

const WHITESPACE = new Set([' ', '\t', '\n', '\r']);

/**
 * A quoted span joins the surrounding token (`-x"a b"` is one token `-xa b`).
 * A backslash escapes the next character, inside quotes too. An unterminated
 * quote takes the rest of the line as the final token.
 */
export function tokenizeArgs(argLine: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < argLine.length; i++) {
    const ch = argLine[i];

    if (ch === '\\' && i + 1 < argLine.length) {
      cur += argLine[i + 1];
      inToken = true;
      i++;
      continue;
    }

    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      // An empty span still starts a token, so `""` is an empty argument.
      inToken = true;
      continue;
    }

    if (WHITESPACE.has(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }

    cur += ch;
    inToken = true;
  }

  if (inToken) tokens.push(cur);
  return tokens;
}
