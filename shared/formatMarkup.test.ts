// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { applyFormatMarkup, outgoingMarkup } from './formatMarkup.js';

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
// keeps its brackets, and `||spoiler||` belongs to applySpoilerMarkup. Every
// case of theirs is here but the ones for encodings Lurker does not have (one
// markdown feature at a time).
describe('applyFormatMarkup — Halloy’s cases', () => {
  it.each([
    ['_hello_', `${I}hello${I}`],
    ['hello there friend!!', 'hello there friend!!'],
    // Halloy: bold.
    ['_hello_ there __friend__!!', `${I}hello${I} there ${U}friend${U}!!`],
    // Halloy: bold italic.
    ['hello there ___friend___!!', `hello there ${I}${U}friend${U}${I}!!`],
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
      'test escaping with *zero* \\*one\\* \\\\*two\\\\* \\\\\\*three\\\\\\* \\\\\\\\*four\\\\\\\\* backslashes',
      `test escaping with ${I}zero${I} *one* \\*two\\* \\\\*three\\\\* \\\\\\*four\\\\\\* backslashes`,
    ],
    [
      'nicknames like \\, \\\\, \\\\\\ and \\\\\\\\ contain backslashes',
      'nicknames like \\, \\\\, \\\\\\ and \\\\\\\\ contain backslashes',
    ],
    [
      'Use `` \\` `` to wrap code, but only strip spaces if on` both` sides.',
      `Use ${M}\\\`${M} to wrap code, but only strip spaces if on${M} both${M} sides.`,
    ],
    [
      '``foo`bar``, ` foo `` bar `, `foo\\`bar`',
      `${M}foo\`bar${M}, ${M}foo \`\` bar${M}, ${M}foo\\${M}bar\``,
    ],
    ['`foo``bar`` ```bar``', `\`foo${M}bar${M} \`\`\`bar\`\``],
    // The URL is never read, bracketed or bare. Halloy drops the brackets.
    ['<https://example.org/_with_underscores>', '<https://example.org/_with_underscores>'],
    ['< <https://example.org/_with_underscores> >', '< <https://example.org/_with_underscores> >'],
    // `<` is not markup here, so there is nothing for the backslash to escape.
    ['\\<https://spec.commonmark.org/dingus/>', '\\<https://spec.commonmark.org/dingus/>'],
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
    expect(md('***a***')).toBe(`${I}${B}a${B}${I}`);
  });

  it.each([
    'check __init__.py and my_var_name',
    'snake_case_words and file_name.txt',
    '2 * 3 * 4',
    '5*3 = 15 and 2*2 = 4',
    'f**k this s**t',
    '^_^ haha ^_^',
    '>_< lol >_<',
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

  // An unmatched closer inside one pair must not hide the openers after it.
  it('reads a pair that follows an unmatched closer of its kind', () => {
    expect(md('_a b* c_ *d*')).toBe(`${I}a b* c${I} ${I}d${I}`);
    expect(md('**a b_ c** _d_')).toBe(`${B}a b_ c${B} ${I}d${I}`);
  });

  it('reads a whole code span at the start of a line, colon or not', () => {
    expect(md('`master`: broken again')).toBe(`${M}master${M}: broken again`);
  });

  it('lets a run close two pairs at once', () => {
    expect(md('**bold *both***')).toBe(`${B}bold ${I}both${I}${B}`);
    expect(md('*it **both***')).toBe(`${I}it ${B}both${B}${I}`);
  });

  it('reads emphasis that ends on a URL, punctuation after it or not', () => {
    expect(md('*see https://x.org*.')).toBe(`${I}see https://x.org${I}.`);
    expect(md('(**https://x.org**)')).toBe(`(${B}https://x.org${B})`);
  });

  it('never reads a run in angle brackets', () => {
    expect(all('<_bob_> said *hi* to <nick_> and <$b>')).toBe(
      `<_bob_> said ${I}hi${I} to <nick_> and <$b>`,
    );
    // With a space in it, it is two comparisons, not a bracket.
    expect(md('a < *b* > c')).toBe(`a < ${I}b${I} > c`);
  });

  it('never reads a quoted line', () => {
    expect(all('> <alice> use *args* and $subject\n*mine*')).toBe(
      `> <alice> use *args* and $subject\n${I}mine${I}`,
    );
  });

  // Quadratic here is seconds per keystroke, and the recursive version this
  // replaced overflowed the stack: neither would finish inside the timeout.
  it('is linear on a long line of unclosed delimiters', () => {
    for (const unit of ['*a ', '{"_id":1,"_rev":2},', 'a_ *b ', '~~a ']) {
      const text = unit.repeat(40000);
      expect(md(text)).toBe(text);
    }
  });
});

describe('applyFormatMarkup — literals', () => {
  it('leaves a nick as typed where it stands alone', () => {
    expect(all('_bob_: hi *there*', ['_bob_'])).toBe(`_bob_: hi ${I}there${I}`);
    expect(all('hey _BOB_ and `tick`', ['_bob_', '`tick`'])).toBe('hey _BOB_ and `tick`');
  });

  // Someone who left is in no member list, and a reply addresses them anyway.
  it('leaves a nick addressed at the start of the line, listed or not', () => {
    expect(all('_bob_: *hi*')).toBe(`_bob_: ${I}hi${I}`);
    expect(all('__bob__, `x`')).toBe(`__bob__, ${M}x${M}`);
    // `*` is not a nick character, so this is emphasis.
    expect(all('*sigh*, fine')).toBe(`${I}sigh${I}, fine`);
    expect(all('_well_ then')).toBe(`${I}well${I} then`);
  });

  // 'İ'.toLowerCase() is two code units: a guard found in a lowercased copy
  // lands one character late.
  it('guards the right characters after a letter that grows when lowercased', () => {
    expect(all('İ hello _bob_ there', ['_bob_'])).toBe('İ hello _bob_ there');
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

  // The closing delimiter must not switch back on what a token switched off.
  it('does not leave a style on when a token ends it inside a pair', () => {
    expect(all('**a $b b** tail')).toBe(`${B}a ${B} b tail`);
    expect(all('*a $r b* tail')).toBe(`${I}a ${R} b tail`);
  });

  it('reads markdown right after a token', () => {
    expect(all('$b*bold-italic*$b')).toBe(`${B}${I}bold-italic${I}${B}`);
    expect(all('$c4*5 apples*')).toBe(`${C}04${I}5 apples${I}`);
  });

  // The code span writes no \x11 of its own here, so its digit would be read
  // as the colour.
  it('finishes a colour code off when what is written next would feed it', () => {
    expect(all('$m$c`5` items')).toBe(`${M}${C}99,995 items`);
    expect(all('$m$c4`,5` x')).toBe(`${M}${C}04,99,5 x`);
    expect(all('$c`5`')).toBe(`${C}${M}5${M}`);
  });

  it('takes `$$` and `\\$` as a dollar, and any other `$` as itself', () => {
    expect(all('$$b \\$b costs $5 and $x')).toBe('$b $b costs $5 and $x');
  });
});

describe('applyFormatMarkup — with the spoiler pass after it', () => {
  const wire = (text: string) => outgoingMarkup(text, 'all');

  it('leaves spoilers to it', () => {
    expect(wire('*a* ||b||')).toBe(`${I}a${I} ${C}14,14b${C}`);
    expect(wire('exit \\|| 1 \\|| 2')).toBe('exit || 1 || 2');
  });

  // \x0F or a colour inside the grey-on-grey run would end it mid-secret.
  it('never lets a token show the rest of a spoiler', () => {
    expect(wire('||secret $r still secret||')).toBe(`${C}14,14secret  still secret${C}`);
    expect(wire('||a $c4 b $c c||')).toBe(`${C}14,14a  b  c${C}`);
    expect(wire('$b||a $r b||')).toBe(`${B}${C}14,14a ${B} b${C}`);
    // Outside one they are what they were.
    expect(wire('||a|| $r b')).toBe(`${C}14,14a${C} ${R} b`);
  });

  it('keeps a `||` in code out of it', () => {
    expect(wire('`a || b || c`')).toBe(`${M}a || b || c${M}`);
  });
});

describe('outgoingMarkup', () => {
  it('reads what the level asks for, and nothing without one', () => {
    const text = '*a* $bb ||c||';
    expect(outgoingMarkup(text, null)).toBe(text);
    expect(outgoingMarkup(text, 'spoiler')).toBe(`*a* $bb ${C}14,14c${C}`);
    expect(outgoingMarkup(text, 'markdown')).toBe(`${I}a${I} $bb ${C}14,14c${C}`);
    expect(outgoingMarkup(text, 'all')).toBe(`${I}a${I} ${B}b ${C}14,14c${C}`);
  });
});
