// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { applyFormatMarkup } from './formatMarkup.js';
import { applySpoilerMarkup } from './spoilerMarkup.js';

const B = '\x02';
const I = '\x1D';
const U = '\x1F';
const S = '\x1E';
const M = '\x11';
const C = '\x03';
const R = '\x0F';

const all = (text: string, literals: string[] = []) => applyFormatMarkup(text, 'all', literals);
const md = (text: string) => applyFormatMarkup(text, 'markdown');

// Halloy's encoder tests (data/src/message/formatting/encode.rs, `internal_format`),
// carried over. Where Lurker differs on purpose the case says how: `__x__`
// underlines (Discord's dialect), colours are written as two digits, `<url>`
// keeps its brackets, and `||spoiler||` belongs to applySpoilerMarkup.
describe('applyFormatMarkup — Halloy’s cases', () => {
  it.each([
    ['_hello_', `${I}hello${I}`],
    ['hello there friend!!', 'hello there friend!!'],
    // Halloy: bold.
    ['_hello_ there __friend__!!', `${I}hello${I} there ${U}friend${U}!!`],
    // Halloy: bold italic.
    ['hello there ___friend___!!', `hello there ${U}${I}friend${I}${U}!!`],
    ['hello there **_fri_end_**!!', `hello there ${B}${I}fri_end${I}${B}!!`],
    ['abc *** def *123* A _ B', `abc *** def ${I}123${I} A _ B`],
    ['does that show up as ******* for you too?', 'does that show up as ******* for you too?'],
    ['hello there ~~friend~~!!', `hello there ${S}friend${S}!!`],
    ['testing__testing__onetwothree', 'testing__testing__onetwothree'],
    ['some code `let x = 0;`', `some code ${M}let x = 0;${M}`],
    ['`__length_hint__`', `${M}__length_hint__${M}`],
    // `\|` is the spoiler pass's escape, so it is left for it.
    ['These are escaped: \\*, \\_, \\~, \\`', 'These are escaped: *, _, ~, `'],
    ['<sebbu>', '<sebbu>'],
    ['<Cthon98> ********* see!', '<Cthon98> ********* see!'],
    [
      'test escaping with *zero* \\*one\\* \\\\*two\\\\* backslashes',
      `test escaping with ${I}zero${I} *one* \\*two\\* backslashes`,
    ],
    [
      'nicknames like \\, \\\\, \\\\\\ and \\\\\\\\ contain backslashes',
      'nicknames like \\, \\\\, \\\\\\ and \\\\\\\\ contain backslashes',
    ],
    ['``foo`bar``', `${M}foo\`bar${M}`],
    ['`` \\` `` wraps code', `${M}\\\`${M} wraps code`],
    // The URL is never read, bracketed or bare. Halloy drops the brackets.
    ['<https://example.org/_with_underscores>', '<https://example.org/_with_underscores>'],
    ['`<https://in.code.org/>`', `${M}<https://in.code.org/>${M}`],
    [
      '$c1,0black on white $c2now blue on white$r$b BOLD $i BOLD AND ITALIC$r $ccode yo',
      `${C}01,00black on white ${C}02now blue on white${R}${B} BOLD ${I} BOLD AND ITALIC${R} ${C}code yo`,
    ],
  ])('%s', (input, output) => {
    expect(all(input)).toBe(output);
  });
});

describe('applyFormatMarkup — markdown', () => {
  it('reads Discord’s dialect', () => {
    expect(md('*a* **b** __c__ ~~d~~ `e`')).toBe(
      `${I}a${I} ${B}b${B} ${U}c${U} ${S}d${S} ${M}e${M}`,
    );
    expect(md('***a***')).toBe(`${B}${I}a${I}${B}`);
  });

  it.each([
    'check __init__.py and my_var_name',
    'snake_case_words and file_name.txt',
    '2 * 3 * 4',
    'a * b',
    'cost ~ 5 and ~/path',
    'one * two_',
    'os.__name__ and self._private_.x',
    'a shrug typed by hand ¯\\_(ツ)_/¯',
  ])('leaves ordinary text alone: %s', (text) => {
    expect(md(text)).toBe(text);
  });

  it('leaves a delimiter with no partner as text, and reads the pair after it', () => {
    expect(md('*a and *b*')).toBe(`*a and ${I}b${I}`);
    expect(md('**a')).toBe('**a');
    expect(md('`a')).toBe('`a');
  });

  it('does not pair across lines', () => {
    expect(md('*a\nb*')).toBe('*a\nb*');
    expect(md('*a*\n*b*')).toBe(`${I}a${I}\n${I}b${I}`);
  });

  // Every style is a toggle: written twice, the inner one would switch it off.
  it('does not toggle a style off inside itself', () => {
    expect(md('*a _b_ c*')).toBe(`${I}a b c${I}`);
    expect(md('**a *b* c**')).toBe(`${B}a ${I}b${I} c${B}`);
  });

  it('never reads a URL', () => {
    const url = 'https://example.org/_a_/*b*/~~c~~';
    expect(md(`see ${url} *now*`)).toBe(`see ${url} ${I}now${I}`);
    expect(md(`*see ${url}*`)).toBe(`${I}see ${url}${I}`);
  });

  it('leaves `$` alone', () => {
    expect(md('$b and $c4 and \\$')).toBe('$b and $c4 and \\$');
  });

  it('reads nothing inside code', () => {
    expect(all('`*a* $b \\* <x>`')).toBe(`${M}*a* $b \\* <x>${M}`);
  });

  it('is linear on a line of unclosed delimiters', () => {
    const text = '*a '.repeat(2000);
    const started = performance.now();
    expect(md(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('applyFormatMarkup — literals', () => {
  it('leaves a nick as typed where it stands alone', () => {
    expect(all('_bob_: hi *there*', ['_bob_'])).toBe(`_bob_: hi ${I}there${I}`);
    expect(all('hey _BOB_ and `tick`', ['_bob_', '`tick`'])).toBe('hey _BOB_ and `tick`');
  });

  it('does not guard the middle of a longer word', () => {
    expect(all('*x_ax* is a_b', ['_a'])).toBe(`${I}x_ax${I} is a_b`);
  });
});

describe('applyFormatMarkup — tokens', () => {
  it('reads the toggles and reset', () => {
    expect(all('$bb$b $ii$i $uu$u $ss$s $mm$m $r')).toBe(
      `${B}b${B} ${I}i${I} ${U}u${U} ${S}s${S} ${M}m${M} ${R}`,
    );
  });

  it('reads a colour by number or by name', () => {
    expect(all('$c4,9foobar$c')).toBe(`${C}04,09foobar${C}`);
    expect(all('$cred,lightgreenfoobar$c')).toBe(`${C}04,09foobar${C}`);
    expect(all('$clightgrey x')).toBe(`${C}15 x`);
  });

  // \x034 followed by a typed "5" would be colour 45 on the wire.
  it('writes two digits, so typed digits after a colour survive', () => {
    expect(all('$cred5 apples')).toBe(`${C}045 apples`);
    expect(all('$c4,x')).toBe(`${C}04,x`);
  });

  it('takes `$$` and `\\$` as a dollar, and any other `$` as itself', () => {
    expect(all('$$b \\$b costs $5 and $x')).toBe('$b $b costs $5 and $x');
  });
});

describe('applyFormatMarkup — with the spoiler pass after it', () => {
  const wire = (text: string) => applySpoilerMarkup(all(text));

  it('leaves spoilers to it', () => {
    expect(wire('*a* ||b||')).toBe(`${I}a${I} ${C}14,14b${C}`);
    expect(wire('exit \\|| 1 \\|| 2')).toBe('exit || 1 || 2');
  });

  it('keeps a `||` in code out of it', () => {
    expect(wire('`a || b || c`')).toBe(`${M}a || b || c${M}`);
  });
});
