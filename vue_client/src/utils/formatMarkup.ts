// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Formatting typed as text → IRC formatting codes, applied to outgoing chat
// text (#1610). Two syntaxes, after Halloy's (halloy.chat/guides/text-formatting):
//
//   markdown   *italic*  _italic_  **bold**  __underline__  ~~strike~~  `mono`
//              ***bold italic***  ___underline italic___
//   tokens     $b $i $u $s $m  toggles   $r  reset   $c4  $c4,9  $cred  $c  colour
//
// ⚠ The markdown is Discord's dialect, not Halloy's (Brad, 2026-12-07): `__x__`
// underlines here and is bold there. `||spoiler||` already follows Discord, and
// it gives markdown an underline.
//
// The rules that keep ordinary text ordinary:
//   - A delimiter has to hug its text, and `_` cannot sit inside a word
//     (CommonMark's flanking rule) or be joined to one by punctuation, so
//     `my_var_name`, `__init__.py` and `2 * 3 * 4` are left alone. `*` may sit
//     inside a word.
//   - A delimiter with no partner on the same line is text.
//   - A URL is never read, and neither is anything in `literals` (the nicks in
//     the channel: `_bob_: hi` must not italicise bob).
//   - Inside `code` nothing is read.
//   - `\` in front of a markup character makes it text. A backslash anywhere
//     else is itself text, so a nick like `\o/` needs no care.
//
// ⚠ `||spoiler||` is not read here. applySpoilerMarkup owns it, is always on,
// and runs AFTER this pass; a `||` inside `code` is handed to it escaped.

import { createUrlRegex } from '../../../shared/urlPattern.js';
import { applySpoilerMarkup } from './spoilerMarkup.js';

/** What a message is read for: markdown alone, or markdown and `$` tokens. */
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

// What a run of a delimiter means, by character and length. A run of any
// other length is text.
const DELIMITED: Record<string, Record<number, readonly Style[]>> = {
  '*': { 1: ['italic'], 2: ['bold'], 3: ['bold', 'italic'] },
  _: { 1: ['italic'], 2: ['underline'], 3: ['underline', 'italic'] },
  '~': { 2: ['strike'] },
};

const TOGGLE_TOKENS: Record<string, string> = {
  b: CODE.bold,
  i: CODE.italic,
  u: CODE.underline,
  s: CODE.strike,
  m: CODE.monospace,
  r: RESET,
};

// Halloy's colour names, which are mIRC's sixteen. Longest first, so no name
// is taken for the front of a longer one.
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

// Guarded in every message: its `\_` would be read as an escape and lose the
// backslash, the way it famously does elsewhere.
const ALWAYS_LITERAL: readonly string[] = ['¯\\_(ツ)_/¯'];

const WORD_CHAR = /[\p{L}\p{N}]/u;
const PUNCTUATION = /[\p{P}\p{S}]/u;

type Node = string | { styles: readonly Style[]; children: Node[] };

interface Parsed {
  children: Node[];
  end: number;
}

class LineParser {
  // Where each protected run (a URL, a literal) starts, and where it ends.
  private readonly guarded = new Map<number, number>();
  // What opening a delimiter at an index came to. ⚠ Without it a line of
  // unclosed delimiters (`*a *a *a …`) is exponential: each one re-reads the
  // rest of the line, and every delimiter in that rest does the same. The
  // result depends on the index alone, since a run only looks for its own
  // closer.
  private readonly opened = new Map<number, Parsed | null>();

  constructor(
    private readonly s: string,
    private readonly tokens: boolean,
    literals: readonly string[],
  ) {
    for (const m of s.matchAll(createUrlRegex())) {
      // The URL pattern runs to the next space, so it takes a closing
      // delimiter with it (`*see https://x.org*`). Those stay outside.
      this.guard(m.index, m.index + m[0].replace(/[*_~]+$/, '').length);
    }
    const lower = s.toLowerCase();
    for (const literal of [...ALWAYS_LITERAL, ...literals]) {
      const needle = literal.toLowerCase();
      if (!needle) continue;
      for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
        const end = at + needle.length;
        // The whole word, not the middle of one.
        if (this.isWordChar(s[at - 1]) || this.isWordChar(s[end])) continue;
        this.guard(at, end);
      }
    }
  }

  private guard(start: number, end: number): void {
    if (end > (this.guarded.get(start) ?? 0)) this.guarded.set(start, end);
  }

  private isWordChar(c: string | undefined): boolean {
    return c !== undefined && WORD_CHAR.test(c);
  }

  parse(): Node[] {
    // Never null without a closer to miss.
    return this.until(0, null)!.children;
  }

  // Tokens from `i` up to the closing run of `ch` × `len`, or to the end of
  // the line when there is nothing to close. Null when the closer never comes.
  private until(i: number, closer: { ch: string; len: number } | null): Parsed | null {
    const children: Node[] = [];
    while (true) {
      if (closer && this.closes(i, closer.ch, closer.len)) {
        return { children, end: i + closer.len };
      }
      if (i >= this.s.length) return closer ? null : { children, end: i };
      i = this.token(i, children);
    }
  }

  // Read one token at `i` into `out`; the index after it.
  private token(i: number, out: Node[]): number {
    const s = this.s;
    const guardedEnd = this.guarded.get(i);
    if (guardedEnd !== undefined) {
      out.push(s.slice(i, guardedEnd));
      return guardedEnd;
    }
    const c = s[i];
    if (c === '\\' && this.escapable(s[i + 1])) {
      out.push(s[i + 1]);
      return i + 2;
    }
    if (c === '$' && this.tokens) return this.dollar(i, out);
    if (c === '`') return this.code(i, out);
    if (c in DELIMITED) return this.delimited(i, out);
    // Plain text, up to the next character that could be something.
    let j = i + 1;
    while (j < s.length && !this.special(j)) j++;
    out.push(s.slice(i, j));
    return j;
  }

  private special(i: number): boolean {
    const c = this.s[i];
    return (
      c === '\\' || c === '`' || c in DELIMITED || (c === '$' && this.tokens) || this.guarded.has(i)
    );
  }

  private escapable(c: string | undefined): boolean {
    return c === '*' || c === '_' || c === '~' || c === '`' || (c === '$' && this.tokens);
  }

  private runLength(i: number): number {
    let n = 1;
    while (this.s[i + n] === this.s[i]) n++;
    return n;
  }

  // CommonMark's flanking: a run can open when text follows it directly, and
  // close when text precedes it directly. Punctuation beside the run counts as
  // text only when the far side is a space or punctuation too.
  private flanking(i: number, len: number): { left: boolean; right: boolean } {
    const prev = this.s[i - 1];
    const next = this.s[i + len];
    const space = (c: string | undefined): boolean => c === undefined || /\s/.test(c);
    const punct = (c: string | undefined): boolean => c !== undefined && PUNCTUATION.test(c);
    return {
      left: !space(next) && (!punct(next) || space(prev) || punct(prev)),
      right: !space(prev) && (!punct(prev) || space(next) || punct(next)),
    };
  }

  private opens(i: number, ch: string, len: number): boolean {
    const { left, right } = this.flanking(i, len);
    if (ch !== '_') return left;
    // `_` inside a word is part of the word, and so is one joined to a word by
    // punctuation (`os.__name__`).
    if (!left) return false;
    const prevPunct = PUNCTUATION.test(this.s[i - 1] ?? '');
    if (prevPunct && this.isWordChar(this.s[i - 2])) return false;
    return !right || prevPunct;
  }

  private closes(i: number, ch: string, len: number): boolean {
    const s = this.s;
    if (s[i] !== ch || s[i - 1] === ch || this.runLength(i) !== len) return false;
    // A guarded run is never a delimiter, whatever it holds.
    if (this.guarded.has(i)) return false;
    const { left, right } = this.flanking(i, len);
    if (ch !== '_') return right;
    if (!right) return false;
    // ⚠ Stricter than CommonMark, which makes `__init__.py` a bold "init": a
    // `_` run joined to a word by punctuation does not close.
    const next = s[i + len];
    if (next !== undefined && PUNCTUATION.test(next) && this.isWordChar(s[i + len + 1])) {
      return false;
    }
    return !left || PUNCTUATION.test(next ?? '');
  }

  private delimited(i: number, out: Node[]): number {
    const ch = this.s[i];
    const len = this.runLength(i);
    const styles = DELIMITED[ch][len];
    if (styles && this.opens(i, ch, len)) {
      let inner = this.opened.get(i);
      if (inner === undefined) {
        inner = this.until(i + len, { ch, len });
        this.opened.set(i, inner);
      }
      if (inner) {
        out.push({ styles, children: inner.children });
        return inner.end;
      }
    }
    // Not a pair: the run is text, all of it.
    out.push(this.s.slice(i, i + len));
    return i + len;
  }

  // `code`, closed by a run of as many backticks as opened it, so a span can
  // hold a shorter run. Nothing inside is read. One space of padding on both
  // sides is dropped, which is how a span starts or ends with a backtick.
  private code(i: number, out: Node[]): number {
    const s = this.s;
    const len = this.runLength(i);
    let j = i + len;
    while (j < s.length) {
      if (s[j] !== '`') {
        j++;
        continue;
      }
      const run = this.runLength(j);
      if (run === len) break;
      j += run;
    }
    if (j >= s.length) {
      out.push(s.slice(i, i + len));
      return i + len;
    }
    let body = s.slice(i + len, j);
    if (body.length > 2 && body.startsWith(' ') && body.endsWith(' ') && body.trim()) {
      body = body.slice(1, -1);
    }
    // ⚠ The spoiler pass runs after this one and knows nothing of code spans:
    // hand it every `||` escaped, so `a || b || c` in code stays code.
    out.push({ styles: ['monospace'], children: [body.replaceAll('||', '\\||')] });
    return j + len;
  }

  private dollar(i: number, out: Node[]): number {
    const s = this.s;
    const t = s[i + 1];
    if (t === '$') {
      out.push('$');
      return i + 2;
    }
    if (t !== undefined && t in TOGGLE_TOKENS) {
      out.push(TOGGLE_TOKENS[t]);
      return i + 2;
    }
    if (t !== 'c') {
      out.push('$');
      return i + 1;
    }
    // `$c` alone ends the colour. It is never followed by a digit (that would
    // have been its colour), so the bare \x03 cannot swallow typed text.
    const fg = this.color(i + 2);
    if (!fg) {
      out.push(COLOR);
      return i + 2;
    }
    const bg = s[fg.end] === ',' ? this.color(fg.end + 1) : null;
    out.push(COLOR + fg.digits + (bg ? `,${bg.digits}` : ''));
    return bg ? bg.end : fg.end;
  }

  // A colour at `i`: a name, or one or two digits. ⚠ Always written as two
  // digits: `$cred5 apples` as \x0345 would be colour 45 and no "5".
  private color(i: number): { digits: string; end: number } | null {
    const s = this.s;
    for (const [name, slot] of COLOR_NAMES) {
      if (s.startsWith(name, i)) {
        return { digits: String(slot).padStart(2, '0'), end: i + name.length };
      }
    }
    const m = /^\d{1,2}/.exec(s.slice(i, i + 2));
    return m ? { digits: m[0].padStart(2, '0'), end: i + m[0].length } : null;
  }
}

// Every style is a toggle on the wire, so a style opened inside itself
// (`*a _b_ c*`) would switch it OFF for the inner text. `active` is what is
// already on; a node only writes the codes it adds.
function render(nodes: readonly Node[], active: Set<Style>): string {
  let out = '';
  for (const node of nodes) {
    if (typeof node === 'string') {
      out += node;
      continue;
    }
    const added = node.styles.filter((style) => !active.has(style));
    const codes = added.map((style) => CODE[style]).join('');
    for (const style of added) active.add(style);
    out += codes + render(node.children, active) + codes.split('').toReversed().join('');
    for (const style of added) active.delete(style);
  }
  return out;
}

/**
 * `text` with its typed formatting turned into IRC formatting codes.
 *
 * Read a line at a time: a line of the draft is a message of its own on the
 * wire, where no style carries over. `literals` are words to leave exactly as
 * typed wherever they stand alone, on top of URLs.
 */
export function applyFormatMarkup(
  text: string,
  mode: FormatMode,
  literals: readonly string[] = [],
): string {
  if (!/[*_~`$\\]/.test(text)) return text;
  return text
    .split('\n')
    .map((line) => render(new LineParser(line, mode === 'all', literals).parse(), new Set()))
    .join('\n');
}

/** input.auto_format as stored: what an ordinary message is read for. */
export type AutoFormat = FormatMode | 'off';

export function autoFormatOf(value: unknown): AutoFormat {
  return value === 'markdown' || value === 'all' ? value : 'off';
}

/**
 * The nicks worth guarding in a message to a buffer: the ones holding a
 * character this pass reads. `_bob_: hi` is addressed to bob, not italic.
 */
export function markupLiterals(members: readonly { nick?: string }[] | undefined): string[] {
  const out: string[] = [];
  for (const m of members ?? []) {
    if (m.nick && /[*_~`$\\]/.test(m.nick)) out.push(m.nick);
  }
  return out;
}

/**
 * Chat text as it goes on the wire: typed formatting read as `mode` says, then
 * `||spoiler||`, which is always read.
 */
export function outgoingMarkup(
  text: string,
  mode: AutoFormat,
  literals: readonly string[] = [],
): string {
  return applySpoilerMarkup(mode === 'off' ? text : applyFormatMarkup(text, mode, literals));
}
