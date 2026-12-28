// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import {
  emojiGlyph,
  findActiveShortcode,
  findCompletedShortcode,
  loadEmoji,
  onEmojiLoaded,
  rankShortcodes,
  searchEmojiByWordSync,
  searchEmojiSync,
  shortcodeScanRegex,
} from './emojiShortcodes.js';

describe('findActiveShortcode', () => {
  it('finds an in-progress shortcode ending at the caret', () => {
    expect(findActiveShortcode(':bo', 3)).toEqual({ name: 'bo', start: 0, end: 3 });
    expect(findActiveShortcode('hi :bo', 6)).toEqual({ name: 'bo', start: 3, end: 6 });
  });

  it('tracks the caret as the query grows', () => {
    expect(findActiveShortcode('hi :bone', 5)).toEqual({ name: 'b', start: 3, end: 5 });
    expect(findActiveShortcode('hi :bone', 8)).toEqual({ name: 'bone', start: 3, end: 8 });
  });

  it('lowercases the captured name', () => {
    expect(findActiveShortcode(':BoNe', 5)?.name).toBe('bone');
  });

  it('returns null when the caret is not in a shortcode, including a lone `:`', () => {
    expect(findActiveShortcode('hello world', 11)).toBeNull();
    expect(findActiveShortcode('', 0)).toBeNull();
    expect(findActiveShortcode(':', 1)).toBeNull();
    expect(findActiveShortcode('hi :', 4)).toBeNull();
  });

  it('reports a single-char body for one-letter emoticons the composer gates out (issue #402)', () => {
    // MessageInput opens the suggester only at name.length >= 2, so `:D` / `:P` never trigger it.
    expect(findActiveShortcode(':D', 2)).toEqual({ name: 'd', start: 0, end: 2 });
    expect(findActiveShortcode(':P', 2)?.name.length).toBe(1);
    expect(findActiveShortcode(':bo', 3)?.name.length).toBe(2);
  });

  it('does not trigger mid-word or after a digit', () => {
    expect(findActiveShortcode('word:bo', 7)).toBeNull();
    expect(findActiveShortcode('12:00', 5)).toBeNull();
    expect(findActiveShortcode('http://x', 8)).toBeNull();
  });

  it('returns null for ASCII smileys ending in punctuation', () => {
    // `)` `(` `/` are not shortcode characters.
    expect(findActiveShortcode(':-)', 3)).toBeNull();
    expect(findActiveShortcode(':-(', 3)).toBeNull();
    expect(findActiveShortcode(':-/', 3)).toBeNull();
  });

  it('parses a letter-only smiley tail as a token, harmlessly', () => {
    // `:-D` is all shortcode characters, but `-d` names no emoji, so nothing is
    // suggested or converted.
    expect(findActiveShortcode(':-D', 3)?.name).toBe('-d');
  });

  it('does not treat an already-closed shortcode as active', () => {
    expect(findActiveShortcode(':bone:', 6)).toBeNull();
  });

  it('detects a shortcode start right after an emoji glyph', () => {
    expect(findActiveShortcode('🦴:sm', '🦴:sm'.length)).toEqual({
      name: 'sm',
      start: 2,
      end: 5,
    });
  });
});

describe('findCompletedShortcode', () => {
  it('finds a shortcode whose closing colon was just typed', () => {
    expect(findCompletedShortcode(':bone:', 6)).toEqual({ name: 'bone', start: 0, end: 6 });
    expect(findCompletedShortcode('hi :bone:', 9)).toEqual({ name: 'bone', start: 3, end: 9 });
  });

  it('handles names with + and - (e.g. :+1:)', () => {
    expect(findCompletedShortcode(':+1:', 4)).toEqual({ name: '+1', start: 0, end: 4 });
  });

  it('lowercases the captured name', () => {
    expect(findCompletedShortcode(':Bone:', 6)?.name).toBe('bone');
  });

  it('returns null when there is no closing colon at the caret', () => {
    expect(findCompletedShortcode(':bone', 5)).toBeNull();
    expect(findCompletedShortcode(':bone: ', 7)).toBeNull();
  });

  it('does not fire on a clock or mid-word colon run', () => {
    expect(findCompletedShortcode('12:00:', 6)).toBeNull();
    expect(findCompletedShortcode('word:bone:', 10)).toBeNull();
  });
});

describe('rankShortcodes', () => {
  const names = ['bone', 'bo', 'bonsai', 'carbon', 'smile'];

  it('returns nothing for an empty query', () => {
    expect(rankShortcodes(names, '')).toEqual([]);
  });

  it('orders exact, then prefix (shortest first), then substring matches', () => {
    expect(rankShortcodes(names, 'bo')).toEqual(['bo', 'bone', 'bonsai', 'carbon']);
  });

  it('puts an exact match ahead of a longer prefix match', () => {
    expect(rankShortcodes(['bonsai', 'bone', 'bo'], 'bone')).toEqual(['bone']);
    expect(rankShortcodes(['boner', 'bone'], 'bone')).toEqual(['bone', 'boner']);
  });

  it('matches case-insensitively', () => {
    expect(rankShortcodes(names, 'BO')).toEqual(['bo', 'bone', 'bonsai', 'carbon']);
  });

  it('excludes non-matches', () => {
    expect(rankShortcodes(names, 'smi')).toEqual(['smile']);
    expect(rankShortcodes(names, 'zzz')).toEqual([]);
  });
});

describe('loadEmoji', () => {
  it('lazily loads the emoji module and caches the promise', async () => {
    const first = loadEmoji();
    expect(loadEmoji()).toBe(first);
    const mod = await first;
    expect(typeof mod.searchEmoji).toBe('function');
    expect(typeof mod.emojiForShortcode).toBe('function');
  });
});

describe('shortcodeScanRegex', () => {
  function scan(text: string): string[] {
    const re = shortcodeScanRegex();
    const out: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) out.push(m[1]);
    return out;
  }

  it('matches every completed :name: in a string', () => {
    expect(scan('a :smile: b :tada:')).toEqual(['smile', 'tada']);
  });

  it('matches names containing + and -', () => {
    expect(scan(':+1: and :e-mail:')).toEqual(['+1', 'e-mail']);
  });

  it('skips a colon glued to a preceding word or number', () => {
    expect(scan('word:smile: 12:00:00')).toEqual([]);
  });

  it('returns a fresh, independent regex each call', () => {
    const a = shortcodeScanRegex();
    a.exec(':smile:'); // advances a.lastIndex
    expect(shortcodeScanRegex().exec(':tada:')?.[1]).toBe('tada');
  });
});

describe('emojiGlyph', () => {
  it('resolves a known shortcode (case-insensitive) once the table is loaded', async () => {
    await loadEmoji();
    expect(emojiGlyph('tada')).toBe('🎉');
    expect(emojiGlyph('TADA')).toBe('🎉');
    expect(emojiGlyph('thumbsup')).toBe('👍');
  });

  it('returns null for an unknown shortcode', async () => {
    await loadEmoji();
    expect(emojiGlyph('definitely_not_an_emoji')).toBeNull();
  });
});

describe('searchEmojiSync', () => {
  it('returns ranked matches once the table has loaded', async () => {
    await loadEmoji();
    expect(searchEmojiSync('tada')[0]).toEqual({ name: 'tada', emoji: '🎉' });
  });

  it('respects the limit', async () => {
    await loadEmoji();
    expect(searchEmojiSync('a', 5).length).toBeLessThanOrEqual(5);
  });

  it('returns nothing for a non-matching query', async () => {
    await loadEmoji();
    expect(searchEmojiSync('definitely_not_an_emoji')).toEqual([]);
  });
});

describe('searchEmojiByWordSync', () => {
  const glyphs = (q: string, limit = 8) => searchEmojiByWordSync(q, limit).map((m) => m.emoji);

  it('finds an emoji by a keyword its shortcode lacks (#1660)', async () => {
    await loadEmoji();
    expect(glyphs('laugh')).toContain('😂');
    expect(glyphs('thanks')).toContain('🙏');
    expect(glyphs('crying')).toEqual(expect.arrayContaining(['😢', '😭']));
  });

  it('matches a description of several words', async () => {
    await loadEmoji();
    expect(glyphs('crying face').slice(0, 2)).toEqual(['😢', '😭']);
    expect(glyphs('  Crying   FACE ')).toEqual(glyphs('crying face'));
  });

  it('finds emoji newer than gemoji by their Unicode words (#1777)', async () => {
    await loadEmoji();
    expect(glyphs('bags under eyes')[0]).toBe('🫩');
    expect(glyphs('firebird')).toContain('🐦‍🔥');
    expect(glyphs('orca')[0]).toBe('🫍');
  });

  it('keeps a common word on its own emoji, not on every sequence using it', async () => {
    await loadEmoji();
    // The facing-right people and the family silhouettes carry these as words
    // of a name, which ranks below a whole keyword.
    expect(glyphs('right')).toContain('➡️');
    expect(glyphs('child', 24)).toContain('👪');
    expect(glyphs('flag', 24)).toContain('🇺🇸');
  });

  it('matches a description with punctuation, whichever quote is typed', async () => {
    await loadEmoji();
    expect(glyphs('flag: canada')[0]).toBe('🇨🇦');
    expect(glyphs("woman's sandal")[0]).toBe('👡');
    expect(glyphs('woman’s sandal')[0]).toBe('👡');
  });

  it('leads with a shortcode match, named as typed', async () => {
    await loadEmoji();
    expect(searchEmojiByWordSync('tada')[0]).toEqual({ name: 'tada', emoji: '🎉' });
    expect(searchEmojiByWordSync('thumbsup')[0]).toEqual({ name: 'thumbsup', emoji: '👍' });
    expect(glyphs('laugh')[0]).toBe('😆');
  });

  it('puts a whole keyword ahead of a shortcode that only contains the word', async () => {
    await loadEmoji();
    const ok = glyphs('ok', 30);
    expect(ok.indexOf('👍')).toBeGreaterThan(-1);
    expect(ok.indexOf('👍')).toBeLessThan(ok.indexOf('📖'));
  });

  it('gives each glyph once and respects the limit', async () => {
    await loadEmoji();
    const all = glyphs('face', 500);
    expect(new Set(all).size).toBe(all.length);
    expect(glyphs('face', 5)).toHaveLength(5);
  });

  it('returns nothing for a blank or non-matching query', async () => {
    await loadEmoji();
    expect(searchEmojiByWordSync('   ')).toEqual([]);
    expect(searchEmojiByWordSync('|')).toEqual([]);
    expect(searchEmojiByWordSync('zzzznotreal')).toEqual([]);
  });
});

describe('onEmojiLoaded', () => {
  it('notifies a listener once the table is available', async () => {
    let notified = false;
    onEmojiLoaded(() => {
      notified = true;
    });
    await loadEmoji();
    expect(notified).toBe(true);
  });

  it('fires immediately when the table is already loaded', async () => {
    await loadEmoji();
    let notified = false;
    onEmojiLoaded(() => {
      notified = true;
    });
    expect(notified).toBe(true);
  });
});
