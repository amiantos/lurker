// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Typed formatting → IRC formatting codes for outgoing chat text (#1610),
// after Halloy's two syntaxes (halloy.chat/guides/text-formatting):
//   markdown   *italic*  _italic_  **bold**  __underline__  ~~strike~~  `mono`
//   tokens     $b $i $u $s $m  toggles   $r  reset   $c4  $c4,9  $cred  $c  colour
// The markdown is Discord's dialect, not Halloy's: `__x__` underlines.
// `||spoiler||` is not read here: applySpoilerMarkup runs after this pass.

import { createUrlRegex } from './urlPattern.js';
import { applySpoilerMarkup } from './spoilerMarkup.js';

/** `all` adds the `$` tokens. */
export type FormatMode = 'markdown' | 'all';

type Style = 'bold' | 'italic' | 'underline' | 'strike' | 'monospace';

const CODE: Record<Style, string> = {
  bold: '\x02',
  italic: '\x1D',
  underline: '\x1F',
  strike: '\x1E',
  monospace: '\x11',
};
const COLOR = '\x03';
const RESET = '\x0F';

const DELIMITED: Record<string, Record<number, Style>> = {
  '*': { 1: 'italic', 2: 'bold' },
  _: { 1: 'italic', 2: 'underline' },
  '~': { 2: 'strike' },
};

const TOGGLE_TOKENS: Record<string, Style> = {
  b: 'bold',
  i: 'italic',
  u: 'underline',
  s: 'strike',
  m: 'monospace',
};

// mIRC's sixteen, under Halloy's names. Longest first, so no name is taken
// for the front of a longer one.
const COLOR_NAMES: readonly (readonly [string, number])[] = (
  [
    ['white', 0],
    ['black', 1],
    ['blue', 2],
    ['green', 3],
    ['red', 4],
    ['brown', 5],
    ['magenta', 6],
    ['orange', 7],
    ['yellow', 8],
    ['lightgreen', 9],
    ['cyan', 10],
    ['lightcyan', 11],
    ['lightblue', 12],
    ['pink', 13],
    ['grey', 14],
    ['lightgrey', 15],
  ] as const
).toSorted((a, b) => b[0].length - a[0].length);

// Its `\_` would otherwise be read as an escape and lose the backslash.
const ALWAYS_LITERAL: readonly string[] = ['¯\\_(ツ)_/¯'];

const WORD_CHAR = /[\p{L}\p{N}]/u;
const PUNCTUATION = /[\p{P}\p{S}]/u;
const MARKUP_CHAR = /[*_~`$\\]/;
// A word of nick characters, then `:` or `,`. `*sigh*, fine` is not one:
// `*` cannot be in a nick.
const ADDRESS = /^([A-Za-z0-9[\]\\`_^{|}-]+)[:,](?=\s|$)/;

const isWordChar = (c: string | undefined): boolean => c !== undefined && WORD_CHAR.test(c);
const isPunct = (c: string | undefined): boolean => c !== undefined && PUNCTUATION.test(c);
const isSpace = (c: string | undefined): boolean => c === undefined || /\s/.test(c);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// `wrote`: whether rendering actually switched the style on.
interface Pair {
  style: Style;
  wrote: boolean;
}

interface Delim {
  kind: 'delim';
  ch: string;
  /** How many of the run are still unclaimed; what is left is text. */
  count: number;
  readonly orig: number;
  readonly canOpen: boolean;
  readonly canClose: boolean;
  /** Pairs this run opens, outermost first, and closes, innermost first. */
  readonly opens: Pair[];
  readonly closes: Pair[];
}

type Item =
  | { kind: 'text'; s: string }
  | { kind: 'code'; s: string }
  | { kind: 'toggle'; style: Style }
  | { kind: 'reset'; stylesOnly: boolean }
  | { kind: 'color'; fg: string | null; bg: string | null }
  | Delim;

function tokenize(s: string, tokens: boolean, literals: readonly string[]): Item[] {
  // Start → end of each guarded run.
  const guarded = new Map<number, number>();
  const guard = (start: number, end: number): void => {
    if (end > (guarded.get(start) ?? 0)) guarded.set(start, end);
  };
  for (const m of s.matchAll(createUrlRegex())) {
    // The URL pattern runs to the next space: a closing delimiter and the
    // punctuation after it stay outside (`*see https://x.org*.`).
    guard(m.index, m.index + m[0].replace(/[*_~]+[.,;:!?)\]]*$/, '').length);
  }
  // `<nick>` in a pasted log line. Like Halloy, a run in angle brackets with
  // no space in it is left alone.
  for (const m of s.matchAll(/<[^\s<>]+>/g)) guard(m.index, m.index + m[0].length);
  // The spoilers, as applySpoilerMarkup will pair them afterwards. A spoiler is
  // a colour on the wire: a reset or a colour inside one would end it and show
  // the rest.
  const hidden: [number, number][] = [];
  let spoilerOpen = -1;
  for (let k = 0; k < s.length - 1; k++) {
    if (s[k] === '\\' && s[k + 1] === '|' && s[k + 2] === '|') {
      k += 2;
    } else if (s[k] === '|' && s[k + 1] === '|') {
      if (spoilerOpen === -1) spoilerOpen = k + 2;
      else {
        hidden.push([spoilerOpen, k]);
        spoilerOpen = -1;
      }
      k += 1;
    }
  }
  const inSpoiler = (at: number): boolean => hidden.some(([from, to]) => at >= from && at < to);
  // An address at the start of the line (`_bob_: hi`) is a nick even when the
  // member list does not hold it (someone who just left).
  const address = ADDRESS.exec(s);
  // Unless it is a whole code span (`` `master`: broken again ``).
  if (address && !/^`.*`$/.test(address[1])) guard(0, address[1].length);
  for (const literal of [...ALWAYS_LITERAL, ...literals]) {
    if (!literal) continue;
    // Matched in `s` itself: a lowercased copy misplaces every guard after a
    // letter whose lowercase is longer (`İ`).
    for (const m of s.matchAll(new RegExp(escapeRegExp(literal), 'giu'))) {
      const end = m.index + m[0].length;
      if (isWordChar(s[m.index - 1]) || isWordChar(s[end])) continue;
      guard(m.index, end);
    }
  }

  const escapable = (c: string | undefined): boolean =>
    c === '*' || c === '_' || c === '~' || c === '`' || (c === '$' && tokens);
  const special = (i: number): boolean => {
    const c = s[i];
    return c === '\\' || c === '`' || c in DELIMITED || (c === '$' && tokens) || guarded.has(i);
  };
  const runLength = (i: number): number => {
    let n = 1;
    while (s[i + n] === s[i]) n++;
    return n;
  };

  const items: Item[] = [];
  const text = (t: string): void => {
    const last = items.at(-1);
    if (last?.kind === 'text') last.s += t;
    else items.push({ kind: 'text', s: t });
  };

  // Always written as two digits: `$cred5 apples` as \x0345 would be colour 45.
  const color = (i: number): { digits: string; end: number } | null => {
    for (const [name, slot] of COLOR_NAMES) {
      if (s.startsWith(name, i)) {
        return { digits: String(slot).padStart(2, '0'), end: i + name.length };
      }
    }
    const m = /^\d{1,2}/.exec(s.slice(i, i + 2));
    return m ? { digits: m[0].padStart(2, '0'), end: i + m[0].length } : null;
  };

  // End of the last `$` token. A delimiter right after it (`$b*x*`) is at the
  // start of a word, not inside one.
  let tokenEnd = -1;
  let i = 0;
  while (i < s.length) {
    const guardedEnd = guarded.get(i);
    if (guardedEnd !== undefined) {
      text(s.slice(i, guardedEnd));
      i = guardedEnd;
      continue;
    }
    const c = s[i];
    if (c === '\\' && escapable(s[i + 1])) {
      text(s[i + 1]);
      i += 2;
      continue;
    }
    if (c === '$' && tokens) {
      const t = s[i + 1];
      if (t === '$') {
        text('$');
        i += 2;
      } else if (t !== undefined && t in TOGGLE_TOKENS) {
        items.push({ kind: 'toggle', style: TOGGLE_TOKENS[t] });
        i += 2;
      } else if (t === 'r') {
        items.push({ kind: 'reset', stylesOnly: inSpoiler(i) });
        i += 2;
      } else if (t === 'c') {
        // `$c` alone ends the colour.
        const fg = color(i + 2);
        const bg = fg && s[fg.end] === ',' ? color(fg.end + 1) : null;
        // Inside a spoiler a colour is read and dropped.
        if (!inSpoiler(i)) {
          items.push({ kind: 'color', fg: fg?.digits ?? null, bg: bg?.digits ?? null });
        }
        i = bg ? bg.end : fg ? fg.end : i + 2;
      } else {
        text('$');
        i += 1;
        continue;
      }
      tokenEnd = i;
      continue;
    }
    if (c === '`') {
      // Closed by a run of as many backticks as opened it. One space of
      // padding on both sides is dropped, so a span can start or end with a
      // backtick.
      const len = runLength(i);
      let j = i + len;
      while (j < s.length) {
        if (s[j] !== '`') {
          j++;
          continue;
        }
        const run = runLength(j);
        if (run === len) break;
        j += run;
      }
      if (j >= s.length) {
        text(s.slice(i, i + len));
        i += len;
        continue;
      }
      let body = s.slice(i + len, j);
      if (body.length > 2 && body.startsWith(' ') && body.endsWith(' ') && body.trim()) {
        body = body.slice(1, -1);
      }
      // The spoiler pass runs afterwards and knows nothing of code spans:
      // escape every `||`.
      items.push({ kind: 'code', s: body.replaceAll('||', '\\||') });
      i = j + len;
      continue;
    }
    if (c in DELIMITED) {
      const len = runLength(i);
      const afterToken = i === tokenEnd;
      const prev = afterToken ? undefined : s[i - 1];
      const beforePrev = afterToken ? undefined : s[i - 2];
      const next = s[i + len];
      // CommonMark's flanking: a run can open when text follows it directly,
      // and close when text precedes it directly. Punctuation beside the run
      // counts as text only when the far side is a space or punctuation too.
      const left = !isSpace(next) && (!isPunct(next) || isSpace(prev) || isPunct(prev));
      const right = !isSpace(prev) && (!isPunct(prev) || isSpace(next) || isPunct(next));
      let canOpen = left;
      let canClose = right;
      // Stricter than CommonMark from here on, which would send `5*3 = 15
      // and 2*2` as "53 = 15 and 22" and `__init__.py` as a bold "init".
      if (isWordChar(prev) && isWordChar(next)) {
        canOpen = canClose = false;
      } else if (c === '_') {
        canOpen = left && (!right || isPunct(prev)) && !(isPunct(prev) && isWordChar(beforePrev));
        canClose =
          right && (!left || isPunct(next)) && !(isPunct(next) && isWordChar(s[i + len + 1]));
        // `^_^`, `>_<`: an emoticon.
        if (isPunct(prev) && isPunct(next)) canOpen = canClose = false;
      }
      if (c === '~' && len < 2) canOpen = canClose = false;
      if (canOpen || canClose) {
        items.push({
          kind: 'delim',
          ch: c,
          count: len,
          orig: len,
          canOpen,
          canClose,
          opens: [],
          closes: [],
        });
      } else {
        text(s.slice(i, i + len));
      }
      i += len;
      continue;
    }
    let j = i + 1;
    while (j < s.length && !special(j)) j++;
    text(s.slice(i, j));
    i = j;
  }
  return items;
}

// CommonMark's "process emphasis": each closer takes the nearest waiting
// opener of its character, and a run can serve several pairs (`**bold *both***`).
// Linear, not recursive: a pasted line can hold thousands of unclosed
// delimiters. `floor` is, per kind of closer, how much of the waiting list is
// already ruled out for it.
function pair(items: readonly Item[]): void {
  const waiting: Delim[] = [];
  const floor = new Map<string, number>();
  for (const d of items) {
    if (d.kind !== 'delim') continue;
    while (d.canClose && d.count > 0) {
      if (d.ch === '~' && d.count < 2) break;
      const key = `${d.ch}${d.canOpen ? 1 : 0}${d.orig % 3}`;
      const low = Math.min(floor.get(key) ?? 0, waiting.length);
      let at = -1;
      for (let p = waiting.length - 1; p >= low; p--) {
        const o = waiting[p];
        if (o.ch !== d.ch) continue;
        if (d.ch === '~' && o.count < 2) continue;
        // CommonMark's rule of three: a run that could both open and close
        // does not pair with one whose length sums with its own to a multiple
        // of three, unless both are (`*a**b*` is one italic, not two halves).
        if (
          (o.canClose || d.canOpen) &&
          (o.orig + d.orig) % 3 === 0 &&
          !(o.orig % 3 === 0 && d.orig % 3 === 0)
        ) {
          continue;
        }
        at = p;
        break;
      }
      if (at === -1) {
        floor.set(key, waiting.length);
        break;
      }
      const o = waiting[at];
      const use = d.ch === '~' || (o.count >= 2 && d.count >= 2) ? 2 : 1;
      const made: Pair = { style: DELIMITED[d.ch][use], wrote: false };
      o.opens.unshift(made);
      d.closes.push(made);
      o.count -= use;
      d.count -= use;
      // Everything waiting inside the pair is text now.
      waiting.length = o.count > 0 ? at + 1 : at;
      // A floor indexes `waiting`: what grows back above a cut has not been
      // ruled out.
      for (const [k, f] of floor) if (f > waiting.length) floor.set(k, waiting.length);
    }
    if (d.canOpen && d.count > 0) waiting.push(d);
  }
}

// Every style is a toggle on the wire. A style opened inside itself
// (`*a _b_ c*`) writes nothing, and a pair whose style a `$b` or `$r` already
// switched off does not switch it back on by closing.
function render(items: readonly Item[]): string {
  const on = new Set<Style>();
  let out = '';
  const open = (p: Pair): void => {
    if (on.has(p.style)) return;
    on.add(p.style);
    p.wrote = true;
    out += CODE[p.style];
  };
  const close = (p: Pair): void => {
    if (!p.wrote || !on.has(p.style)) return;
    on.delete(p.style);
    out += CODE[p.style];
  };
  // A colour code reads on into what follows: a bare \x03 takes a digit for its
  // colour, and \x0304 takes `,5` for a background (`$m$c`5` items`). `colour`
  // is the code `out` ends with; text that starts that way pads it out first.
  let colour: 'bare' | 'fg' | null = null;
  const write = (t: string): void => {
    if (!t) return;
    if (colour === 'bare' && /^\d/.test(t)) out += '99,99';
    else if (colour === 'fg' && /^,\d/.test(t)) out += ',99';
    colour = null;
    out += t;
  };
  for (const item of items) {
    const before = out.length;
    switch (item.kind) {
      case 'text':
        write(item.s);
        break;
      case 'code': {
        const span: Pair = { style: 'monospace', wrote: false };
        open(span);
        if (out.length !== before) colour = null;
        write(item.s);
        close(span);
        break;
      }
      case 'color':
        out += COLOR + (item.fg ?? '') + (item.bg ? `,${item.bg}` : '');
        colour = item.bg ? null : item.fg ? 'fg' : 'bare';
        break;
      case 'toggle':
        if (on.has(item.style)) on.delete(item.style);
        else on.add(item.style);
        out += CODE[item.style];
        break;
      case 'reset':
        if (item.stylesOnly) for (const style of on) out += CODE[style];
        else out += RESET;
        on.clear();
        break;
      case 'delim':
        for (const p of item.closes) close(p);
        out += item.ch.repeat(item.count);
        for (const p of item.opens) open(p);
        break;
    }
    // Anything else that wrote something ended the colour code.
    if (item.kind !== 'text' && item.kind !== 'code' && item.kind !== 'color') {
      if (out.length !== before) colour = null;
    }
  }
  return out;
}

/**
 * Read a line at a time: each line is its own message on the wire, where no
 * style carries over. `literals` are words left as typed wherever they stand
 * alone.
 */
export function applyFormatMarkup(
  text: string,
  mode: FormatMode,
  literals: readonly string[] = [],
): string {
  if (!MARKUP_CHAR.test(text)) return text;
  return text
    .split('\n')
    .map((line) => {
      // A quoted line (the composer's Quote writes `> <nick> text`) is someone
      // else's words.
      if (line.startsWith('> ') || !MARKUP_CHAR.test(line)) return line;
      const items = tokenize(line, mode === 'all', literals);
      pair(items);
      return render(items);
    })
    .join('\n');
}

/**
 * What a send asks the server to read, each level including the one before.
 * A send that asks for none goes out exactly as it came.
 */
export const MARKUP_LEVELS = ['spoiler', 'markdown', 'all'] as const;
export type MarkupLevel = (typeof MARKUP_LEVELS)[number];

export function markupLevelOf(value: unknown): MarkupLevel | null {
  return (MARKUP_LEVELS as readonly unknown[]).includes(value) ? (value as MarkupLevel) : null;
}

/** `autoFormat` is input.auto_format as stored. */
export function autoMarkupLevel(autoFormat: unknown): MarkupLevel {
  return autoFormat === 'markdown' || autoFormat === 'all' ? autoFormat : 'spoiler';
}

/** Only the nicks holding a character the formatting pass reads. */
export function markupLiterals(nicks: Iterable<string | undefined>): string[] {
  const out: string[] = [];
  for (const nick of nicks) {
    if (nick && MARKUP_CHAR.test(nick)) out.push(nick);
  }
  return out;
}

export function outgoingMarkup(
  text: string,
  level: MarkupLevel | null,
  literals: readonly string[] = [],
): string {
  if (!level) return text;
  return applySpoilerMarkup(level === 'spoiler' ? text : applyFormatMarkup(text, level, literals));
}
