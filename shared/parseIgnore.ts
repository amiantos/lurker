// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Parser for the /ignore command line (#301), modeled on irssi:
//  /ignore [-regexp|-full] [-pattern <text>] [-except] [-time <dur>]
//          [<mask>|<#channel>] [LEVELS...]

import { canonicalLevel, canonicalizeLevels, LEVEL_DEFS } from './ignoreLevels.js';

export type IgnorePatternKind = 'substr' | 'full' | 'regex';

export interface ParsedIgnore {
  mask: string | null;
  channels: string[] | null;
  pattern: string | null;
  patternKind: IgnorePatternKind;
  levels: string[];
  isExcept: boolean;
  expiresAt: string | null;
  // true scopes the rule to the current network (-network); false is global (#350).
  scopeNetwork: boolean;
  error?: string;
}

const CONCRETE_LEVELS = Object.keys(LEVEL_DEFS);

const DURATION_RE =
  /^(\d+)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)?$/i;
const DURATION_MULT: Record<string, number> = {
  ms: 1,
  s: 1000,
  sec: 1000,
  secs: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
};

// ~100 years. Past the valid Date range, toISOString() throws RangeError.
const MAX_DURATION_MS = 100 * 365 * 24 * 60 * 60 * 1000;

function parseDuration(s: string | undefined): number | null {
  if (!s) return null;
  const m = DURATION_RE.exec(s.trim());
  if (!m) return null;
  const mult = DURATION_MULT[(m[2] || 's').toLowerCase()];
  if (mult == null) return null;
  const ms = parseInt(m[1], 10) * mult;
  // `-time 0` would expire the rule the instant it is created.
  if (ms <= 0 || !Number.isFinite(ms) || ms > MAX_DURATION_MS) return null;
  return ms;
}

function isDurationUnit(token: string): boolean {
  return DURATION_MULT[token.toLowerCase()] != null;
}

// `-pattern` refuses a known flag as its value, so `-pattern -network` cannot
// swallow the scope flag. A pattern may otherwise begin with a dash.
const FLAGS = new Set([
  '-regexp',
  '-regex',
  '-full',
  '-word',
  '-except',
  '-network',
  '-net',
  '-global',
  '-replies',
  '-pattern',
  '-time',
]);

// Same grammar as the -time flag; null if it does not parse.
export function durationToExpiry(s: string, now: number = Date.now()): string | null {
  const ms = parseDuration(s);
  if (ms == null) return null;
  return new Date(now + ms).toISOString();
}

// Splits on whitespace, keeping a balanced "(…)" group or a quoted string as one token.
export function tokenize(s: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /\s/.test(s[i])) i++;
    if (i >= n) break;
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let buf = '';
      while (i < n && s[i] !== quote) buf += s[i++];
      if (i < n) i++;
      tokens.push(buf);
    } else if (ch === '(') {
      let depth = 0;
      let buf = '';
      while (i < n) {
        const c = s[i];
        if (c === '(') depth++;
        else if (c === ')') depth--;
        buf += c;
        i++;
        if (depth === 0) break;
      }
      tokens.push(buf);
    } else {
      let buf = '';
      while (i < n && !/\s/.test(s[i])) buf += s[i++];
      tokens.push(buf);
    }
  }
  return tokens;
}

function isChannelToken(t: string): boolean {
  return /^[#&!+]/.test(t);
}

export function parseIgnoreArgs(argLine: string, now: number = Date.now()): ParsedIgnore {
  const base: ParsedIgnore = {
    mask: null,
    channels: null,
    pattern: null,
    patternKind: 'substr',
    levels: [],
    isExcept: false,
    expiresAt: null,
    scopeNetwork: false,
  };
  const fail = (error: string): ParsedIgnore => ({ ...base, error });

  const tokens = tokenize(argLine.trim());
  const addLevels: string[] = [];
  const subLevels: string[] = [];
  const channels: string[] = [];
  let mask: string | null = null;
  // An explicit `*` or empty token named "anyone", as opposed to no subject at all.
  let sawAnyone = false;
  let sawRegexp = false;
  let sawFull = false;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const lower = t.toLowerCase();

    if (lower === '-regexp' || lower === '-regex') {
      sawRegexp = true;
      continue;
    }
    if (lower === '-full' || lower === '-word') {
      sawFull = true;
      continue;
    }
    if (lower === '-except') {
      base.isExcept = true;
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
    if (lower === '-replies') return fail('-replies is not supported');
    if (lower === '-pattern') {
      const val = tokens[++i];
      if (val === undefined) return fail('-pattern needs a value');
      if (FLAGS.has(val.toLowerCase())) return fail(`-pattern needs a value (got the flag ${val})`);
      base.pattern = val;
      continue;
    }
    if (lower === '-time') {
      let val = tokens[++i];
      // Unquoted `7 days` arrives as two tokens; join a bare count with a following unit.
      // Taking only the first would make a seven-second rule whose mask is "days".
      if (
        val !== undefined &&
        /^\d+$/.test(val) &&
        tokens[i + 1] &&
        isDurationUnit(tokens[i + 1])
      ) {
        val = `${val} ${tokens[++i]}`;
      }
      const ms = parseDuration(val);
      if (ms == null) return fail(`invalid -time value: ${val ?? '(missing)'}`);
      base.expiresAt = new Date(now + ms).toISOString();
      continue;
    }

    if (t.startsWith('-') && t.length > 1) {
      const lvl = canonicalLevel(t.slice(1));
      if (lvl) {
        // ALL is expanded to its members before removal, so subtracting ALL would
        // remove nothing and hide everything.
        if (lvl === 'ALL') {
          return fail("-ALL isn't a level to subtract — name what to keep, or drop the rule");
        }
        subLevels.push(lvl);
        continue;
      }
      return fail(`unknown flag: ${t}`);
    }

    if (isChannelToken(t)) {
      channels.push(t.toLowerCase());
      continue;
    }

    const lvl = canonicalLevel(t);
    if (lvl) {
      addLevels.push(lvl);
      continue;
    }

    if (mask === null && !sawAnyone) {
      // `*`, an empty token and a whitespace-only one all mean "anyone", stored as a
      // null mask. The server nulls the latter two, so the client must match.
      const trimmed = t.trim();
      if (trimmed === '*' || trimmed === '') sawAnyone = true;
      else mask = trimmed;
      continue;
    }
    return fail(`unexpected argument: ${t}`);
  }

  base.patternKind = sawRegexp ? 'regex' : sawFull ? 'full' : 'substr';
  base.mask = mask;
  base.channels = channels.length ? channels : null;
  // The server nulls a whitespace-only pattern, and a null pattern widens the
  // rule to everything the subject says, so empty is treated as absent here.
  if (base.pattern != null) {
    const trimmed = base.pattern.trim();
    base.pattern = trimmed === '' ? null : trimmed;
  }

  // With no additive levels the base is ALL. Subtraction expands ALL to its
  // members first, as in irssi's `ALL -PUBLIC -ACTIONS`.
  const levelSet = new Set<string>(addLevels.length ? addLevels : ['ALL']);
  if (subLevels.length) {
    if (levelSet.has('ALL')) {
      levelSet.delete('ALL');
      for (const l of CONCRETE_LEVELS) levelSet.add(l);
    }
    for (const s of subLevels) levelSet.delete(s);
  }
  if (levelSet.size === 0) return fail('no levels remain');

  // A rule with no mask, channel or pattern hides everything from everyone, so
  // that takes an explicit `*`. `/ignore Quit` lands here because levels are
  // read before masks.
  if (mask === null && channels.length === 0 && !base.pattern && !sawAnyone) {
    return fail(
      'that names nobody to ignore — try /ignore <nick>, or /ignore * <levels> for everyone',
    );
  }

  // Compiled here because wsHub's add-ignore drops the server's "invalid regex"
  // failure without a reply.
  if (sawRegexp && base.pattern) {
    try {
      void new RegExp(base.pattern);
    } catch (e) {
      return fail(`invalid regex: ${(e as Error).message}`);
    }
  }

  base.levels = canonicalizeLevels([...levelSet]);
  return base;
}
