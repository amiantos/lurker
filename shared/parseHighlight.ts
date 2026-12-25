// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Parser for the /highlight command line (#349), modeled on irssi's /hilight:
//
//   /highlight [-mask] [-full | -regexp] [-matchcase] [-network | -global]
//              [-channels <#a,#b>] <text|mask>
//
// Unlike /ignore, a leading '#' on a positional is not a channel (a keyword may
// be "#release"); channel scope is only via -channels.

import { tokenize } from './parseIgnore.js';
import { parseChannelList } from './channels.js';

export type HighlightKind = 'substr' | 'full' | 'regex';

export interface ParsedHighlight {
  pattern: string | null;
  mask: string | null;
  channels: string[] | null;
  kind: HighlightKind;
  caseSensitive: boolean;
  scopeNetwork: boolean;
  error?: string;
}

export function parseHighlightArgs(argLine: string): ParsedHighlight {
  const base: ParsedHighlight = {
    pattern: null,
    mask: null,
    channels: null,
    kind: 'substr',
    caseSensitive: false,
    scopeNetwork: false,
  };
  const fail = (error: string): ParsedHighlight => ({ ...base, error });

  const tokens = tokenize(argLine.trim());
  const positionals: string[] = [];
  const channels: string[] = [];
  let isMask = false;
  let sawRegexp = false;
  let sawFull = false;
  // After a bare `--` every token is positional, so a keyword can begin with `-`.
  let endOfFlags = false;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const lower = t.toLowerCase();

    if (!endOfFlags && lower === '--') {
      endOfFlags = true;
      continue;
    }
    if (endOfFlags) {
      positionals.push(t);
      continue;
    }

    if (lower === '-mask') {
      isMask = true;
      continue;
    }
    if (lower === '-regexp' || lower === '-regex') {
      sawRegexp = true;
      continue;
    }
    if (lower === '-full' || lower === '-word') {
      sawFull = true;
      continue;
    }
    if (lower === '-matchcase' || lower === '-case') {
      base.caseSensitive = true;
      continue;
    }
    if (lower === '-network' || lower === '-net') {
      base.scopeNetwork = true;
      continue;
    }
    if (lower === '-global') {
      base.scopeNetwork = false;
      continue;
    }
    if (lower === '-channels' || lower === '-channel') {
      const val = tokens[++i];
      // Channels never start with '-', so a flag here means the value is missing.
      if (val === undefined || val.startsWith('-')) return fail('-channels needs a value');
      for (const c of parseChannelList(val)) channels.push(c);
      continue;
    }
    if (t.startsWith('-') && t.length > 1) return fail(`unknown flag: ${t}`);

    positionals.push(t);
  }

  if (sawRegexp && sawFull) return fail('-regexp and -full are mutually exclusive');

  const value = positionals.join(' ').trim();
  if (!value) return fail(isMask ? 'a mask is required' : 'a pattern is required');

  base.kind = sawRegexp ? 'regex' : sawFull ? 'full' : 'substr';
  base.channels = channels.length ? channels : null;
  if (isMask) {
    base.mask = value;
  } else {
    base.pattern = value;
  }
  return base;
}
