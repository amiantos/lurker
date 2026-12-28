// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import {
  buildTextTest,
  stripFormatting,
  cleanForMatch,
  rawIndexForVisibleOffset,
} from './textMatch.js';

describe('buildTextTest — substr', () => {
  it('matches case-insensitive substring by default', () => {
    const test = buildTextTest('word', 'substr', false)!;
    expect(test('a WORD here')).toBe(true);
    expect(test('keyword inside')).toBe(true);
    expect(test('nothing')).toBe(false);
  });

  it('honors case sensitivity', () => {
    const test = buildTextTest('Word', 'substr', true)!;
    expect(test('a Word here')).toBe(true);
    expect(test('a word here')).toBe(false);
  });
});

describe('buildTextTest — plain/glob/regex parity', () => {
  it('plain is whole-word anchored', () => {
    const test = buildTextTest('user', 'plain', false)!;
    expect(test('hi user')).toBe(true);
    expect(test('username')).toBe(false);
  });

  it('glob translates wildcards with word boundaries', () => {
    const test = buildTextTest('ami*os', 'glob', false)!;
    expect(test('hey amiantos!')).toBe(true);
    expect(test('random')).toBe(false);
  });

  it('regex is raw and returns null on invalid', () => {
    expect(buildTextTest('^hi', 'regex', false)!('hi there')).toBe(true);
    expect(buildTextTest('(unclosed', 'regex', false)).toBeNull();
  });
});

describe('buildTextTest — Unicode word boundaries', () => {
  it('treats non-ASCII letters as word chars, not boundaries', () => {
    // A `\W` boundary would treat `ł` as one and match `em` inside.
    const test = buildTextTest('em', 'plain', false)!;
    expect(test('zrozumiałem')).toBe(false);
    expect(test('łem')).toBe(false);
    expect(test('say em now')).toBe(true);
  });

  it('matches whole accented words and respects their boundaries', () => {
    const test = buildTextTest('café', 'plain', false)!;
    expect(test('a café here')).toBe(true);
    expect(test('cafés plural')).toBe(false);
  });

  it('matches a nick followed by punctuation but not inside a longer word', () => {
    const test = buildTextTest('brad', 'plain', false)!;
    expect(test('hey brad: hi')).toBe(true);
    expect(test('bradley spoke')).toBe(false);
  });

  it('matches a keyword that itself ends in punctuation', () => {
    const test = buildTextTest('QUACK!', 'plain', false)!;
    expect(test('QUACK!')).toBe(true);
    expect(test('the bot says QUACK! loudly')).toBe(true);
  });
});

describe('stripFormatting / cleanForMatch', () => {
  it('strips full URLs and leaves bare addresses for the rules to see (#1767)', () => {
    expect(cleanForMatch('see https://lurker.chat/x now')).toBe('see   now');
    expect(cleanForMatch('join discord.gg/abc123 now')).toBe('join discord.gg/abc123 now');
    expect(cleanForMatch('is lurker.chat down?')).toBe('is lurker.chat down?');
  });

  it('removes color, hex color, and every toggle code (matching the renderer)', () => {
    expect(stripFormatting('\x0304,08QUACK!\x03')).toBe('QUACK!');
    expect(stripFormatting('\x02bold\x0f \x1ditalic\x1d')).toBe('bold italic');
    expect(stripFormatting('\x04FF0000red\x04000000')).toBe('red');
    // bold, mono, reverse, italic, strike, underline, reset
    expect(stripFormatting('\x02\x11\x16\x1d\x1e\x1f a \x0f')).toBe(' a ');
    expect(stripFormatting('\x1estruck\x1e')).toBe('struck');
    expect(buildTextTest('struck', 'plain', false)!(cleanForMatch('a \x1estruck\x1e word'))).toBe(
      true,
    );
  });

  // The renderer's \x04 rules (#558): a background may follow the foreground,
  // and a bare \x04 is a reset. Left in, the background's digits glue to the
  // next word and a highlight there misses.
  it('removes a truecolour background and a bare \\x04, as the renderer does', () => {
    expect(stripFormatting('\x04ff0000,00ff00brad\x04 hi')).toBe('brad hi');
    expect(stripFormatting('a\x04b')).toBe('ab');
    // A comma no colour follows is text, in the renderer too.
    expect(stripFormatting('\x04ff0000,zz')).toBe(',zz');
    expect(buildTextTest('brad', 'plain', false)!(cleanForMatch('\x04ff0000,00ff00brad'))).toBe(
      true,
    );
  });

  it('lets whole-word matching see through formatting (the colored-QUACK bug)', () => {
    // The colour code leaves a digit glued to the word, breaking the boundary.
    const test = buildTextTest('QUACK!', 'plain', false)!;
    expect(test('\x0304QUACK!\x03')).toBe(false);
    expect(test(cleanForMatch('\x0304QUACK!\x03'))).toBe(true);
  });

  it('treats a bare reset before digits/comma as a reset, not a color (matches the renderer)', () => {
    // \x03 takes at most 2 digits as its colour.
    expect(stripFormatting('see \x03123 done')).toBe('see 3 done');
    // \x03 followed by ',NN' is a bare reset: a background with no foreground
    // is literal text.
    expect(stripFormatting('a \x03,12 b')).toBe('a ,12 b');
  });

  it('cleanForMatch also strips URLs', () => {
    expect(cleanForMatch('see https://example.com/amiantos here')).not.toContain('amiantos');
  });
});

describe('rawIndexForVisibleOffset', () => {
  it('maps offsets straight through when there is no formatting', () => {
    expect(rawIndexForVisibleOffset('hello world', 6)).toBe(6);
    expect('hello world'.slice(rawIndexForVisibleOffset('hello world', 6))).toBe('world');
  });

  it('returns 0 for a non-positive offset', () => {
    expect(rawIndexForVisibleOffset('\x02abc', 0)).toBe(0);
  });

  it('skips colour codes so the raw index lands past them', () => {
    // The 7 visible chars are "<FAST> ".
    const raw = '<\x0313FAST\x03> hi';
    expect(raw.slice(rawIndexForVisibleOffset(raw, 7))).toBe('hi');
  });

  it('clamps to the raw length when the offset exceeds the visible text', () => {
    const raw = '\x02ab\x02';
    expect(rawIndexForVisibleOffset(raw, 99)).toBe(raw.length);
  });
});
