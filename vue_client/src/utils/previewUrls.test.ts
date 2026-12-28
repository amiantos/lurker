// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import {
  previewableUrls,
  hideableUrls,
  segmentsWithoutUrls,
  MAX_CARDS_PER_MESSAGE,
  MAX_MEDIA_PER_MESSAGE,
} from './previewUrls.js';
import { applySpoilerMarkup } from '../../../shared/spoilerMarkup.js';

const BOTH = { inlineMedia: true, linkPreviews: true };
const NEITHER = { inlineMedia: false, linkPreviews: false };
const MEDIA_ONLY = { inlineMedia: true, linkPreviews: false };
const PAGES_ONLY = { inlineMedia: false, linkPreviews: true };

describe('previewableUrls — the toggles', () => {
  it('asks for nothing at all when both settings are off', () => {
    expect(previewableUrls('https://e.test/a.png and https://e.test/page', NEITHER)).toEqual([]);
  });

  it('gates the two classes asymmetrically, because only one of them is knowable', () => {
    // `mediaKindForUrl` returns null for anything without a media extension, so "not media" is
    // never a verdict: inline-media-off drops a .png, but link-previews-off cannot drop an unknown.
    expect(previewableUrls('https://e.test/a.png', PAGES_ONLY)).toEqual([]);
    expect(previewableUrls('https://e.test/a.png', MEDIA_ONLY)).toEqual(['https://e.test/a.png']);
  });

  it('inline media still asks about an EXTENSIONLESS link, because it cannot tell', () => {
    // CDNs (imgur, twimg) serve images from extensionless paths, so these are asked about.
    // Bounded by the card cap, not the media cap.
    expect(previewableUrls('https://i.imgur.com/aBcDeF', MEDIA_ONLY)).toEqual([
      'https://i.imgur.com/aBcDeF',
    ]);
    const many = Array.from({ length: 9 }, (_, i) => `https://e.test/p${i}`).join(' ');
    expect(previewableUrls(many, MEDIA_ONLY)).toHaveLength(MAX_CARDS_PER_MESSAGE);
  });

  it('link previews selects pages and ignores file links', () => {
    expect(previewableUrls('https://e.test/a.png https://e.test/article', PAGES_ONLY)).toEqual([
      'https://e.test/article',
    ]);
  });

  it('both on selects both', () => {
    expect(previewableUrls('https://e.test/a.png https://e.test/article', BOTH)).toEqual([
      'https://e.test/a.png',
      'https://e.test/article',
    ]);
  });

  it('treats video and audio links as inline media, not as pages', () => {
    expect(previewableUrls('https://e.test/clip.mp4 https://e.test/song.mp3', MEDIA_ONLY)).toEqual([
      'https://e.test/clip.mp4',
      'https://e.test/song.mp3',
    ]);
    expect(previewableUrls('https://e.test/clip.mp4', PAGES_ONLY)).toEqual([]);
  });
});

describe('previewableUrls — what counts as a URL', () => {
  it('ignores bare www hosts, which are not fetchable as written', () => {
    expect(previewableUrls('see www.example.com for more', BOTH)).toEqual([]);
  });

  it('never resolves an email address', () => {
    // The shared URL pattern matches these.
    expect(previewableUrls('mail me at bob@example.com', BOTH)).toEqual([]);
    expect(previewableUrls('mailto:bob@example.com', BOTH)).toEqual([]);
  });

  it('strips trailing sentence punctuation', () => {
    expect(previewableUrls('go to https://e.test/page.', BOTH)).toEqual(['https://e.test/page']);
    expect(previewableUrls('really? https://e.test/x!', BOTH)).toEqual(['https://e.test/x']);
    expect(previewableUrls('(https://e.test/y)', BOTH)).toEqual(['https://e.test/y']);
    expect(previewableUrls('see https://e.test/a…', BOTH)).toEqual(['https://e.test/a']);
  });

  it('keeps a path that legitimately contains punctuation', () => {
    expect(previewableUrls('https://e.test/a.b.c/d', BOTH)).toEqual(['https://e.test/a.b.c/d']);
  });

  it('ends a URL where the LINKIFIER ends it, brackets and all', () => {
    // The anchor is built by nickColor's balance-aware trimmer; stripping ')' unconditionally
    // would resolve a different address than the one linked.
    const wiki = 'https://en.wikipedia.org/wiki/Rust_(programming_language)';
    expect(previewableUrls(`see ${wiki}`, BOTH)).toEqual([wiki]);
    expect(previewableUrls('(https://e.test/y)', BOTH)).toEqual(['https://e.test/y']);
  });

  it('never resolves a link hidden behind a spoiler', () => {
    // The renderer skips URL splitting inside a spoiler run; resolving the link would render the
    // target beside the click-to-reveal box.
    const hidden = '\x0301,01https://secret.example/leak.png\x03';
    expect(previewableUrls(hidden, BOTH)).toEqual([]);
    expect(previewableUrls(hidden, MEDIA_ONLY)).toEqual([]);
    expect(previewableUrls(`ok https://e.test/fine.png ${hidden}`, BOTH)).toEqual([
      'https://e.test/fine.png',
    ]);
  });

  // A matched pair the palette cannot paint is not hidden. `applySpoilerMarkup` closes a spoiler
  // with `\x0399,99` when a digit follows it, so the tail of such a message is a 99,99 run.
  it('still resolves a link in an unrenderable matched pair, which is not a spoiler', () => {
    expect(previewableUrls('\x0399,99https://e.test/fine.png', BOTH)).toEqual([
      'https://e.test/fine.png',
    ]);
    expect(
      previewableUrls(applySpoilerMarkup('||x||5 then https://e.test/fine.png'), BOTH),
    ).toEqual(['https://e.test/fine.png']);
  });

  // A truecolour pair paints like a slot pair (#558), so an equal one hides its link too.
  it('never resolves a link hidden behind an equal truecolour pair', () => {
    expect(previewableUrls('\x04112233,112233https://secret.example/leak.png\x04', BOTH)).toEqual(
      [],
    );
  });

  it('strips formatting codes out of the URL rather than resolving them', () => {
    // A colour reset right after a link puts \x03 inside the matched token.
    expect(previewableUrls('\x0304https://e.test/red.png\x03 done', BOTH)).toEqual([
      'https://e.test/red.png',
    ]);
  });

  it('keeps a query string intact', () => {
    expect(previewableUrls('https://e.test/s?q=1&r=2', BOTH)).toEqual(['https://e.test/s?q=1&r=2']);
  });

  it('handles a message that is nothing but a URL', () => {
    expect(previewableUrls('https://e.test/only', BOTH)).toEqual(['https://e.test/only']);
  });

  it('is fine with empty, null, and undefined text', () => {
    expect(previewableUrls('', BOTH)).toEqual([]);
    expect(previewableUrls(null, BOTH)).toEqual([]);
    expect(previewableUrls(undefined, BOTH)).toEqual([]);
  });
});

describe('previewableUrls — limits', () => {
  it('resolves a repeated link only once', () => {
    const text = 'https://e.test/a https://e.test/a https://e.test/a';
    expect(previewableUrls(text, BOTH)).toEqual(['https://e.test/a']);
  });

  it('caps CARDS tightly, because each one costs vertical space', () => {
    const text = Array.from({ length: 12 }, (_, i) => `https://e.test/${i}`).join(' ');
    expect(previewableUrls(text, BOTH).length).toBe(MAX_CARDS_PER_MESSAGE);
  });

  it('lets many images through, because a strip costs the same at 2 or at 12', () => {
    const text = Array.from({ length: 12 }, (_, i) => `https://e.test/${i}.png`).join(' ');
    expect(previewableUrls(text, BOTH).length).toBe(12);
  });

  it('still bounds media, so a spam message is not fifty outbound fetches', () => {
    const text = Array.from({ length: 40 }, (_, i) => `https://e.test/${i}.png`).join(' ');
    expect(previewableUrls(text, BOTH).length).toBe(MAX_MEDIA_PER_MESSAGE);
  });

  it('counts the two caps independently', () => {
    const pages = Array.from({ length: 5 }, (_, i) => `https://e.test/page${i}`);
    const images = Array.from({ length: 5 }, (_, i) => `https://e.test/img${i}.png`);
    const got = previewableUrls([...pages, ...images].join(' '), BOTH);
    expect(got.filter((u) => u.endsWith('.png')).length).toBe(5);
    expect(got.filter((u) => !u.endsWith('.png')).length).toBe(MAX_CARDS_PER_MESSAGE);
  });

  it('counts the cap after deduping, not before', () => {
    const text = 'https://e.test/a https://e.test/a https://e.test/b https://e.test/c';
    expect(previewableUrls(text, BOTH)).toEqual([
      'https://e.test/a',
      'https://e.test/b',
      'https://e.test/c',
    ]);
  });
});

describe('previewableUrls — <angle brackets> suppress a preview', () => {
  it('refuses to resolve a URL the author wrapped in brackets', () => {
    // RFC 3986 Appendix C's delimiter convention; Discord uses it as "link, but no unfurl".
    expect(previewableUrls('<https://e.test/a.png>', BOTH)).toEqual([]);
    expect(previewableUrls('see <https://e.test/article> for more', BOTH)).toEqual([]);
  });

  it('leaves an unbracketed URL in the same message alone', () => {
    expect(previewableUrls('<https://e.test/a.png> https://e.test/b.png', BOTH)).toEqual([
      'https://e.test/b.png',
    ]);
  });

  it('needs BOTH brackets, so a stray one is not a suppression', () => {
    expect(previewableUrls('<https://e.test/a.png', BOTH)).toEqual(['https://e.test/a.png']);
    expect(previewableUrls('https://e.test/a.png>', BOTH)).toEqual(['https://e.test/a.png']);
  });

  it('recognises the brackets even when the URL ends in punctuation', () => {
    // The end test measures from the untrimmed match: `trimTrailingPunctuation` eats the `.`, so
    // a check at the trimmed length would find `.` instead of `>`.
    expect(previewableUrls('<https://e.test/wiki/Foo.>', BOTH)).toEqual([]);
  });

  it('suppresses only the occurrence that is wrapped', () => {
    // Gated before the dedupe, or the bracketed occurrence would be recorded as `seen` and cancel
    // its bare twin.
    expect(previewableUrls('https://e.test/a.png and <https://e.test/a.png>', BOTH)).toEqual([
      'https://e.test/a.png',
    ]);
  });
});

describe('hideableUrls — when the address stops being worth showing', () => {
  const A = 'https://e.test/a.png';
  const B = 'https://e.test/b.png';
  const C = 'https://e.test/c.png';
  const all = (...urls: string[]) => new Set(urls);

  it('hides a URL that is the whole message', () => {
    expect([...hideableUrls(A, all(A))]).toEqual([A]);
  });

  it('hides a URL the message begins or ends with', () => {
    expect([...hideableUrls(`${A} look at this`, all(A))]).toEqual([A]);
    expect([...hideableUrls(`look at this ${A}`, all(A))]).toEqual([A]);
  });

  it('KEEPS a URL with prose on both sides', () => {
    expect([...hideableUrls(`I read ${A} this morning`, all(A))]).toEqual([]);
  });

  it('hides every URL in a message that is nothing but URLs', () => {
    // `B` touches neither end; it becomes an edge only once `A` is peeled.
    const got = hideableUrls(`${A} ${B} ${C}`, all(A, B, C));
    expect([...got].sort()).toEqual([A, B, C].sort());
  });

  it('stops peeling at a URL that is NOT a candidate', () => {
    // A page link keeps its address, so the peel may not step over it. Both messages need a
    // blocker at the far end, or the other peel reaches the image and the assertion passes
    // vacuously.
    const PAGE = 'https://news.example/article';
    expect([...hideableUrls(`${PAGE} ${B} tail`, all(B))]).toEqual([]);
    expect([...hideableUrls(`lead ${B} ${PAGE}`, all(B))]).toEqual([]);
  });

  it('hides a trailing image even when a card precedes it', () => {
    const PAGE = 'https://news.example/article';
    expect([...hideableUrls(`${PAGE} ${B}`, all(B))]).toEqual([B]);
  });

  it('peels from both ends independently', () => {
    const text = `${A} some words ${B} more words ${C}`;
    const got = hideableUrls(text, all(A, B, C));
    expect([...got].sort()).toEqual([A, C].sort());
  });

  it('does not count a spoiler run as whitespace', () => {
    // Spoiler runs contribute no URLs, but their text still occupies the line.
    const text = `${applySpoilerMarkup('psst')} ${A}`;
    expect([...hideableUrls(text, all(A))]).toEqual([A]);
    const buried = `${applySpoilerMarkup('psst')} ${A} tail`;
    expect([...hideableUrls(buried, all(A))]).toEqual([]);
  });

  // The span must end after the punctuation the address trim discarded, or that `.` fails the
  // "only whitespace after it" test (#774).
  it('is not blocked by punctuation the address trim discarded', () => {
    expect([...hideableUrls(`look at this ${A}.`, all(A))]).toEqual([A]);
    expect([...hideableUrls(`look at this ${A}!`, all(A))]).toEqual([A]);
    expect([...hideableUrls(`look at this ${A}?`, all(A))]).toEqual([A]);
    expect([...hideableUrls(`look at this ${A}...`, all(A))]).toEqual([A]);
    expect([...hideableUrls(`look at this ${A}…`, all(A))]).toEqual([A]);
    // Prose still wins over punctuation.
    expect([...hideableUrls(`I read ${A}. this morning`, all(A))]).toEqual([]);
  });

  // A closing delimiter's partner sits before the address; absorbing it would leave a lone `(`
  // above the picture (#774).
  it('will not absorb a delimiter whose partner is in the prose', () => {
    expect([...hideableUrls(`look at this (${A})`, all(A))]).toEqual([]);
    expect([...hideableUrls(`look at this [${A}]`, all(A))]).toEqual([]);
    expect([...hideableUrls(`he said "check ${A}"`, all(A))]).toEqual([]);
  });

  // Measured on the visible text, not the regex match, which stops at a run boundary.
  it('sees punctuation across a formatting boundary', () => {
    expect([...hideableUrls(`look at this \u0002${A}\u0002.`, all(A))]).toEqual([A]);
    expect([...hideableUrls(`look at this \u001f${A}\u000f.`, all(A))]).toEqual([A]);
  });

  it('hides nothing when there are no candidates', () => {
    expect([...hideableUrls(`${A} ${B}`, new Set())]).toEqual([]);
    expect([...hideableUrls(null, all(A))]).toEqual([]);
  });

  it('never hides a bracketed URL, which has no preview to stand in for it', () => {
    expect([...hideableUrls(`<${A}>`, all(A))]).toEqual([]);
  });
});

describe('segmentsWithoutUrls — closing the gap', () => {
  const A = 'https://e.test/a.png';

  it('returns the very same array when nothing is hidden', () => {
    // Runs per message row, so the common case must not allocate.
    const segs = [{ text: 'hello' }];
    expect(segmentsWithoutUrls(segs, new Set())).toBe(segs);
    expect(segmentsWithoutUrls(segs, new Set(['https://other']))).toBe(segs);
  });

  it('drops the segment and the whitespace it leaves behind', () => {
    const segs = [{ text: 'look at this ' }, { text: A, url: A }];
    expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([{ text: 'look at this' }]);
  });

  it('keeps a bare address that links to the hidden URL: it is part of the sentence', () => {
    const B = 'https://example.com';
    const segs = [{ text: 'example.com', url: B }, { text: ' is down, see ' }, { text: B, url: B }];
    expect(segmentsWithoutUrls(segs, new Set([B]))).toEqual([
      { text: 'example.com', url: B },
      { text: ' is down, see' },
    ]);
  });

  it('leaves nothing at all for a message that was only a link', () => {
    expect(segmentsWithoutUrls([{ text: A, url: A }], new Set([A]))).toEqual([]);
  });

  // The linkifier trims trailing punctuation into a text segment of its own, and the end-trim
  // strips whitespace only (#774).
  it('takes the punctuation the address trim split off with it', () => {
    const segs = [{ text: 'look at this ' }, { text: A, url: A }, { text: '.' }];
    expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([{ text: 'look at this' }]);
  });

  it('takes a trailing ellipsis with it too', () => {
    const segs = [{ text: 'look at this ' }, { text: A, url: A }, { text: '…' }];
    expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([{ text: 'look at this' }]);
  });

  it('leaves nothing for a message that was only a link and a full stop', () => {
    // A body of a single `.` is not empty, so the attachments-only collapse would not fire.
    const segs = [{ text: A, url: A }, { text: '.' }];
    expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([]);
  });

  it('leaves a closing delimiter alone, because its partner is not the URL to take', () => {
    // The deletion removes exactly what the span counted; stripping `)` would leave `(` alone on
    // a line.
    const wrapped = [{ text: '(' }, { text: A, url: A }, { text: ')' }];
    expect(segmentsWithoutUrls(wrapped, new Set([A]))).toEqual([{ text: '(' }, { text: ')' }]);
  });

  it('follows a punctuation run across a formatting boundary', () => {
    const segs = [{ text: A, url: A }, { text: '.', bold: true }, { text: '.' }];
    expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([]);
  });

  it('stops absorbing once a segment survives', () => {
    // Carrying on past a segment that kept text would eat punctuation belonging to what follows.
    const segs = [{ text: A, url: A }, { text: '. done' }, { text: '. and more' }];
    expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([
      { text: 'done' },
      { text: '. and more' },
    ]);
  });

  it('does not eat text that merely follows a hidden URL', () => {
    // The run stops at the first character the trimmer would have kept.
    const segs = [{ text: A, url: A }, { text: ', which I liked' }];
    expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([{ text: 'which I liked' }]);
    const spaced = [{ text: A, url: A }, { text: ' see also' }];
    expect(segmentsWithoutUrls(spaced, new Set([A]))).toEqual([{ text: 'see also' }]);
  });

  it('leaves punctuation that is painted ink alone', () => {
    // A mIRC background or reverse run paints its cell, so a `.` on one is not stray punctuation.
    const segs = [
      { text: A, url: A },
      { text: '.', bg: 4 },
    ];
    expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([{ text: '.', bg: 4 }]);
    const reversed = [
      { text: A, url: A },
      { text: '.', reverse: true },
    ];
    expect(segmentsWithoutUrls(reversed, new Set([A]))).toEqual([{ text: '.', reverse: true }]);
  });

  it('trims the front too, so a leading link does not leave an indent', () => {
    const segs = [{ text: A, url: A }, { text: ' and here it is' }];
    expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([{ text: 'and here it is' }]);
  });

  it('keeps a coloured BACKGROUND run, whose spaces are ink', () => {
    const segs = [
      { text: '   ', bg: 4 },
      { text: A, url: A },
    ];
    expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([{ text: '   ', bg: 4 }]);
  });

  it('does not mutate the segments it was given', () => {
    // The segments are a Vue prop, and `filter`/`slice` preserve object identity, so an in-place
    // trim writes into the caller's array. Each fixture makes its trim fire: the front needs
    // leading whitespace, and the back must land on a segment the front trim did not already copy.
    const front = [{ text: A, url: A }, { text: '  and here' }];
    segmentsWithoutUrls(front, new Set([A]));
    expect(front[1].text).toBe('  and here');

    const back = [{ text: 'a ' }, { text: 'b  ' }, { text: A, url: A }];
    segmentsWithoutUrls(back, new Set([A]));
    expect(back[1].text).toBe('b  ');
  });
});

describe('segmentsWithoutUrls — whitespace that is actually ink', () => {
  const A = 'https://e.test/a.png';

  // Underline and strike paint a rule across spaces; reverse (#558) paints one even with no
  // background set.
  it('keeps an UNDERLINED, STRUCK or REVERSED run of spaces', () => {
    for (const attr of [{ underline: true }, { strike: true }, { reverse: true }]) {
      const segs = [
        { text: '   ', ...attr },
        { text: A, url: A },
      ];
      expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([{ text: '   ', ...attr }]);
    }
  });

  it('still trims ordinary whitespace that merely carries a colour', () => {
    // A foreground colour paints nothing on a space; only bg/underline/strike/reverse do.
    const segs = [
      { text: 'hi ', fg: 4 },
      { text: A, url: A },
    ];
    expect(segmentsWithoutUrls(segs, new Set([A]))).toEqual([{ text: 'hi', fg: 4 }]);
  });
});
