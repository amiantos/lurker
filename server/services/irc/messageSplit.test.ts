// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import {
  splitSay,
  splitAction,
  splitMultiline,
  partitionMultiline,
  reassembleMultiline,
  hasInteriorNewline,
} from './messageSplit.js';

const MESSAGE_MAX_BYTES = 350;
const ACTION_MAX_BYTES = 341;

function byteLen(s: string): number {
  return new TextEncoder().encode(s).byteLength;
}

describe('splitSay', () => {
  it('returns one chunk for short ASCII input', () => {
    expect(splitSay('hello world')).toEqual(['hello world']);
  });

  it('returns [] for empty / null input', () => {
    expect(splitSay('')).toEqual([]);
    expect(splitSay(null)).toEqual([]);
    expect(splitSay(undefined)).toEqual([]);
  });

  it('keeps a single chunk for input right at the byte limit', () => {
    const text = 'a'.repeat(MESSAGE_MAX_BYTES);
    const chunks = splitSay(text);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBe(text);
  });

  it('splits a string that exceeds the byte limit, with every chunk ≤ limit', () => {
    // One unbroken word forces grapheme-level breaks.
    const text = 'a'.repeat(MESSAGE_MAX_BYTES * 2 + 50);
    const chunks = splitSay(text);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) {
      expect(byteLen(c)).toBeLessThanOrEqual(MESSAGE_MAX_BYTES);
    }
    expect(chunks.join('')).toBe(text);
  });

  it('breaks at word boundaries when possible', () => {
    const word = 'foo ';
    const text = word.repeat(Math.ceil((MESSAGE_MAX_BYTES * 1.5) / word.length));
    const chunks = splitSay(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      // Whole 'foo' tokens only, never a fragment.
      expect(
        c
          .replace(/\s+/g, ' ')
          .trim()
          .split(' ')
          .every((w) => w === 'foo'),
      ).toBe(true);
    }
  });

  it('produces one chunk per line for multi-line input under the limit', () => {
    expect(splitSay('one\ntwo\nthree')).toEqual(['one', 'two', 'three']);
    expect(splitSay('one\r\ntwo\rthree')).toEqual(['one', 'two', 'three']);
  });

  it('drops empty lines between newlines (irc-framework behavior)', () => {
    expect(splitSay('one\n\ntwo')).toEqual(['one', 'two']);
  });

  it('respects byte length, not character length, for multi-byte UTF-8', () => {
    // '🔥' is 4 UTF-8 bytes; 100 of them are 400 bytes.
    const text = '🔥'.repeat(100);
    const chunks = splitSay(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(byteLen(c)).toBeLessThanOrEqual(MESSAGE_MAX_BYTES);
    }
    expect(chunks.join('')).toBe(text);
  });
});

describe('splitAction', () => {
  it('returns one chunk for short input', () => {
    expect(splitAction('waves')).toEqual(['waves']);
  });

  it('uses the tighter ACTION byte budget', () => {
    // 345 bytes fit PRIVMSG (350) but not ACTION (341).
    const text = 'a'.repeat(345);
    expect(splitSay(text)).toHaveLength(1);
    const actionChunks = splitAction(text);
    expect(actionChunks.length).toBeGreaterThan(1);
    for (const c of actionChunks) {
      expect(byteLen(c)).toBeLessThanOrEqual(ACTION_MAX_BYTES);
    }
  });

  it('does not pre-split on newlines (matches irc-framework)', () => {
    // irc-framework's client.action() leaves newlines embedded in the CTCP
    // body; the self-message events must match what was transmitted.
    const chunks = splitAction('one\ntwo');
    expect(chunks).toEqual(['one\ntwo']);
  });

  it('returns [] for empty input', () => {
    expect(splitAction('')).toEqual([]);
    expect(splitAction(null)).toEqual([]);
  });
});

describe('splitMultiline', () => {
  it('returns [] for empty / null input', () => {
    expect(splitMultiline('')).toEqual([]);
    expect(splitMultiline(null)).toEqual([]);
    expect(splitMultiline(undefined)).toEqual([]);
  });

  it('emits one non-concat message per line', () => {
    expect(splitMultiline('one\ntwo\nthree')).toEqual([
      { content: 'one', concat: false },
      { content: 'two', concat: false },
      { content: 'three', concat: false },
    ]);
    expect(splitMultiline('one\r\ntwo\rthree')).toEqual([
      { content: 'one', concat: false },
      { content: 'two', concat: false },
      { content: 'three', concat: false },
    ]);
  });

  it('PRESERVES interior blank lines (unlike splitSay, which drops them)', () => {
    // A blank line goes out as an empty PRIVMSG, so a paragraph break survives.
    expect(splitMultiline('a\n\nb')).toEqual([
      { content: 'a', concat: false },
      { content: '', concat: false },
      { content: 'b', concat: false },
    ]);
  });

  it('trims leading/trailing blank lines (no spurious edge messages)', () => {
    expect(splitMultiline('hello\n')).toEqual([{ content: 'hello', concat: false }]);
    expect(splitMultiline('\na\n\nb\n')).toEqual([
      { content: 'a', concat: false },
      { content: '', concat: false },
      { content: 'b', concat: false },
    ]);
    expect(splitMultiline('\n\n')).toEqual([]);
  });

  it('byte-splits an over-long line and marks the continuations concat', () => {
    // concat tells the receiver to rejoin a chunk without a newline.
    const long = 'a'.repeat(MESSAGE_MAX_BYTES * 2 + 50);
    const parts = splitMultiline(long);
    expect(parts.length).toBeGreaterThanOrEqual(3);
    expect(parts[0].concat).toBe(false);
    expect(parts.slice(1).every((p) => p.concat)).toBe(true);
    for (const p of parts) {
      expect(byteLen(p.content)).toBeLessThanOrEqual(MESSAGE_MAX_BYTES);
    }
    expect(parts.map((p) => p.content).join('')).toBe(long);
  });

  it('only the first chunk of each line is non-concat', () => {
    const a = 'a'.repeat(MESSAGE_MAX_BYTES + 10);
    const b = 'b'.repeat(MESSAGE_MAX_BYTES + 10);
    const parts = splitMultiline(`${a}\n${b}`);
    const heads = parts.filter((p) => !p.concat);
    expect(heads).toHaveLength(2);
    expect(heads[0].content.startsWith('a')).toBe(true);
    expect(heads[1].content.startsWith('b')).toBe(true);
  });
});

describe('splitMultiline keeps the whitespace a concat cut lands on', () => {
  // lineBreak drops the space at each cut; concat continuations are glued
  // back with no separator, so the pieces must keep it.
  const LOREM =
    'Lorem ipsum dolor sit amet consectetur adipiscing elit. Quisque faucibus ex sapien vitae pellentesque sem placerat. In id cursus mi pretium tellus duis convallis. Tempus leo eu aenean sed diam urna tempor. Pulvinar vivamus fringilla lacus nec metus bibendum egestas. Iaculis massa nisl malesuada lacinia integer nunc posuere. Ut hendrerit semper vel class aptent taciti sociosqu. Ad litora torquent per conubia nostra inceptos himenaeos. Lorem ipsum dolor sit amet consectetur adipiscing elit. Quisque faucibus ex sapien vitae pellentesque sem placerat. In id cursus mi pretium tellus duis convallis. Tempus leo eu aenean sed diam urna tempor. Pulvinar vivamus fringilla lacus nec metus bibendum egestas. Iaculis massa nisl malesuada lacinia integer nunc posuere. Ut hendrerit semper vel class aptent taciti sociosqu. Ad litora torquent per conubia nostra inceptos himenaeos.';

  it('rejoins to the original text, byte for byte', () => {
    const wires = splitMultiline(LOREM);
    expect(wires.length).toBeGreaterThan(1);
    expect(wires.slice(1).every((w) => w.concat)).toBe(true);
    for (const w of wires) expect(byteLen(w.content)).toBeLessThanOrEqual(MESSAGE_MAX_BYTES);
    expect(reassembleMultiline(wires)).toBe(LOREM);
  });

  it('puts the space on the trailing edge of the piece before the cut', () => {
    expect(splitMultiline('aaaa bbbb cccc', 10)).toEqual([
      { content: 'aaaa bbbb ', concat: false },
      { content: 'cccc', concat: true },
    ]);
  });

  it('moves it to the leading edge of the next piece when the first is full', () => {
    const wires = splitMultiline('aaaaaaaaaa bbbb', 10);
    expect(wires).toEqual([
      { content: 'aaaaaaaaaa', concat: false },
      { content: ' bbbb', concat: true },
    ]);
    expect(reassembleMultiline(wires)).toBe('aaaaaaaaaa bbbb');
  });

  it('a run of whitespace that fits nowhere goes as continuations of its own', () => {
    const text = `aaaaaaaaaa${' '.repeat(12)}bbbbbbbbbb`;
    const wires = splitMultiline(text, 10);
    for (const w of wires) expect(byteLen(w.content)).toBeLessThanOrEqual(10);
    expect(wires.slice(1).every((w) => w.concat)).toBe(true);
    expect(reassembleMultiline(wires)).toBe(text);
  });

  it('keeps the cut whitespace of an indented line (a code paste)', () => {
    // lineBreak keeps an indent that fits inside the first piece.
    for (const text of ['    if (x) { return y; } else { z(); }', '   aaaa bbbb cccc']) {
      const wires = splitMultiline(text, 10);
      expect(wires.length).toBeGreaterThan(1);
      for (const w of wires) expect(byteLen(w.content)).toBeLessThanOrEqual(10);
      expect(reassembleMultiline(wires)).toBe(text);
    }
  });

  it('keeps trailing whitespace the cut left behind', () => {
    const wires = splitMultiline('aaaaaaaaaa bbbbbbbbbb  ', 10);
    expect(reassembleMultiline(wires)).toBe('aaaaaaaaaa bbbbbbbbbb  ');
  });

  it('independent lines (splitSay) still drop the whitespace at the cut', () => {
    expect(splitSay('aaaa bbbb cccc', 10)).toEqual(['aaaa bbbb', 'cccc']);
  });
});

describe('partitionMultiline', () => {
  const big = { maxBytes: 4096, maxLines: 24 };

  it('returns [] for empty input', () => {
    expect(partitionMultiline('', big)).toEqual([]);
    expect(partitionMultiline(null, big)).toEqual([]);
  });

  it('keeps a body within the limits as a single batch', () => {
    expect(partitionMultiline('one\ntwo\nthree', big)).toEqual([
      [
        { content: 'one', concat: false },
        { content: 'two', concat: false },
        { content: 'three', concat: false },
      ],
    ]);
  });

  it('splits into multiple batches past the line budget', () => {
    const batches = partitionMultiline('a\nb\nc\nd\ne', { maxBytes: 4096, maxLines: 2 });
    expect(batches.map((b) => b.map((w) => w.content))).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
  });

  it('splits into multiple batches past the byte budget', () => {
    const body = `${'a'.repeat(60)}\n${'b'.repeat(60)}\n${'c'.repeat(60)}`;
    const batches = partitionMultiline(body, { maxBytes: 100, maxLines: 24 });
    expect(batches).toHaveLength(3);
  });

  it('keeps a byte-split (concat) logical line whole when it fits a batch', () => {
    const batches = partitionMultiline(`${'a'.repeat(400)}\nb`, big);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual([
      { content: 'a'.repeat(350), concat: false },
      { content: 'a'.repeat(50), concat: true },
      { content: 'b', concat: false },
    ]);
  });

  it('tears a single line that is bigger than a whole batch (no overflow, no data loss)', () => {
    // The server rejects an over-budget batch, so the 2-wire line splits.
    const byLines = partitionMultiline(`${'a'.repeat(400)}\nb`, { maxBytes: 4096, maxLines: 1 });
    expect(byLines.map((b) => b.map((w) => w.content))).toEqual([
      ['a'.repeat(350)],
      ['a'.repeat(50)],
      ['b'],
    ]);

    const byBytes = partitionMultiline('a'.repeat(400), { maxBytes: 380, maxLines: 24 });
    expect(byBytes.map((b) => b.map((w) => w.content))).toEqual([
      ['a'.repeat(350)],
      ['a'.repeat(50)],
    ]);
    for (const batch of byBytes) {
      const bytes = batch.reduce((n, w) => n + new TextEncoder().encode(w.content).byteLength, 0);
      expect(bytes).toBeLessThanOrEqual(380);
    }
  });

  it('re-chunks wire content so no batch overflows even when max-bytes < 350', () => {
    // A wire message is up to 350 bytes, so it overflows a 100-byte batch
    // unless re-chunked. Production sends such servers down the legacy path
    // via multilineLimits.
    const batches = partitionMultiline('a'.repeat(900), { maxBytes: 100, maxLines: 24 });
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      const bytes = batch.reduce((n, w) => n + new TextEncoder().encode(w.content).byteLength, 0);
      expect(bytes).toBeLessThanOrEqual(100);
    }
    expect(
      batches
        .flat()
        .map((w) => w.content)
        .join(''),
    ).toBe('a'.repeat(900));
  });
});

describe('partitionMultiline tearing a line across batches', () => {
  it('keeps the whitespace at a re-cut when a wire piece outgrows max-bytes', () => {
    // The line budget (450) is wider than max-bytes (400), so the wire piece
    // is re-cut.
    const text = 'word '.repeat(100).trim();
    const batches = partitionMultiline(text, { maxBytes: 400, maxLines: 24 }, 450);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      expect(batch.reduce((n, w) => n + byteLen(w.content), 0)).toBeLessThanOrEqual(400);
    }
    expect(batches.map(reassembleMultiline).join('')).toBe(text);
  });
});

describe('reassembleMultiline', () => {
  it('joins with newlines except across concat continuations', () => {
    expect(
      reassembleMultiline([
        { content: 'line one', concat: false },
        { content: 'line two', concat: false },
      ]),
    ).toBe('line one\nline two');
    expect(
      reassembleMultiline([
        { content: 'hello ', concat: false },
        { content: 'world', concat: true },
      ]),
    ).toBe('hello world');
  });

  it('round-trips a partitioned batch back to its source text', () => {
    const [batch] = partitionMultiline('a\n\nb', { maxBytes: 4096, maxLines: 24 });
    expect(reassembleMultiline(batch)).toBe('a\n\nb');
  });
});

describe('hasInteriorNewline', () => {
  it('is false for single-line input or edge-only newlines', () => {
    expect(hasInteriorNewline('hello')).toBe(false);
    expect(hasInteriorNewline('hello\n')).toBe(false);
    expect(hasInteriorNewline('\nhello')).toBe(false);
    expect(hasInteriorNewline('\n\nhello\n\n')).toBe(false);
    expect(hasInteriorNewline('')).toBe(false);
  });

  it('is true when a newline sits between content (a real multi-line body)', () => {
    expect(hasInteriorNewline('a\nb')).toBe(true);
    expect(hasInteriorNewline('a\n\nb')).toBe(true);
    expect(hasInteriorNewline('hello\nworld\n')).toBe(true);
  });
});

// The send path passes the network's real line budget (#1043), not
// irc-framework's fixed 350.
describe('a line budget other than 350', () => {
  const line = 'word '.repeat(80).trim(); // 399 bytes

  it('keeps a line that fits the budget whole, in every splitter', () => {
    expect(splitSay(line, 420)).toEqual([line]);
    expect(splitAction(line, 420)).toEqual([line]);
    expect(splitMultiline(`${line}\nnext`, 420)).toEqual([
      { content: line, concat: false },
      { content: 'next', concat: false },
    ]);
    expect(partitionMultiline(`${line}\nnext`, { maxBytes: 4096, maxLines: 24 }, 420)).toEqual([
      [
        { content: line, concat: false },
        { content: 'next', concat: false },
      ],
    ]);
  });

  it('cuts to a budget below 350 too', () => {
    const pieces = splitSay(line, 100);
    expect(pieces.length).toBeGreaterThan(3);
    for (const p of pieces) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(100);
    expect(pieces.join(' ')).toBe(line);
  });
});
