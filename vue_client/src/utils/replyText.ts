// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { hidesText, parseIrcFormatting, type RenderSegment } from './nickColor.js';
import { escapeRegex } from '../../../shared/textMatch.js';
import { quoteMarks } from '../../../shared/replies.js';
import { byteLen } from './messageSplit.js';

// One line of plain text: formatting codes dropped, line breaks folded to spaces.
export function replyExcerpt(text: string): string {
  return flattenRuns(text, false);
}

// `keepSpoilers` writes a hidden run (fg = bg) back as the composer's `||text||`, so a quoted
// spoiler stays hidden.
function flattenRuns(text: string, keepSpoilers: boolean): string {
  return parseIrcFormatting(text)
    .map((run) => (keepSpoilers && hidesText(run.fg, run.bg) ? `||${run.text}||` : run.text))
    .join('')
    .replace(/\s*\n+\s*/g, ' ')
    .trim();
}

// The line the Quote action (#1119) quotes; a relayed line is already unwrapped to its inner author.
export interface QuoteSource {
  nick: string;
  type?: string | null;
  text: string;
}

// `> <alice> what she said`. `maxBytes` is the wire budget for one line: the text is clipped with
// an ellipsis rather than split into a second message. `measure` gives a draft line's wire size;
// the composer rewrites `||…||` into colour codes, which weigh more.
export function quoteLineFor(
  line: QuoteSource,
  maxBytes?: number,
  measure: (s: string) => number = byteLen,
): string {
  const head = `> ${quoteHead(line)}`;
  const text = flattenRuns(line.text, true);
  if (!text) return head;
  const full = `${head} ${text}`;
  if (maxBytes == null || measure(full) <= maxBytes) return full;
  // The space and the ellipsis (three bytes) come out of the text's room.
  let room = maxBytes - measure(head) - 1 - 3;
  while (room > 0) {
    let clipped = clipUtf8(text, room);
    // A cut inside a spoiler would leave it open, with its text in the clear.
    if ((clipped.match(/\|\|/g) ?? []).length % 2 === 1) clipped += '||';
    const out = `${head} ${clipped}…`;
    if (measure(out) <= maxBytes) return out;
    room -= measure(out) - maxBytes;
  }
  return head;
}

// The Quote action's line without the `> ` or the wire budget (#1218).
export function copyQuoteFor(line: QuoteSource): string {
  const head = quoteHead(line);
  const text = flattenRuns(line.text, true);
  return text ? `${head} ${text}` : head;
}

function quoteHead(line: QuoteSource): string {
  const [open, close] = quoteMarks(line.type);
  return `${open}${line.nick}${close}`;
}

export function splitQuoteBlock(draft: string): { quotes: string; body: string } {
  const m = /^(?:> [^\n]*\n)*/.exec(draft);
  const quotes = m ? m[0] : '';
  return { quotes, body: draft.slice(quotes.length) };
}

// Groups lines into block quotes on rendered segments, so a bold `> ` counts and one inside a
// spoiler does not. A spoiler run is never cut at a line break. A break that ends a block renders
// nothing under pre-wrap, so a plain block's trailing blank line gets a second break.
export interface QuoteBlock {
  quote: boolean;
  segments: RenderSegment[];
}

const QUOTE_MARK = '> ';
const BREAK: RenderSegment = { text: '\n' };

export function quoteBlocks(segments: RenderSegment[]): QuoteBlock[] | null {
  const lines: RenderSegment[][] = [[]];
  for (const seg of segments) {
    if (seg.spoiler) {
      lines[lines.length - 1].push(seg);
      continue;
    }
    const parts = seg.text.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) lines.push([]);
      if (!parts[i]) continue;
      lines[lines.length - 1].push(parts.length === 1 ? seg : { ...seg, text: parts[i] });
    }
  }
  const quoted = lines.map(opensQuote);
  if (!quoted.includes(true)) return null;
  const blocks: QuoteBlock[] = [];
  lines.forEach((line, i) => {
    const quote = quoted[i];
    const segs = quote ? withoutQuoteMark(line) : line;
    const last = blocks[blocks.length - 1];
    if (last && last.quote === quote) {
      last.segments.push(BREAK, ...segs);
      return;
    }
    if (last && !last.quote && (!last.segments.length || last.segments.at(-1) === BREAK)) {
      last.segments.push(BREAK);
    }
    blocks.push({ quote, segments: segs });
  });
  return blocks;
}

// Reads across segments, since a formatting change can fall between the two characters. The mark
// alone counts: MessageBody hides a quoted link's address when its picture is shown, and trims
// the space with it.
function opensQuote(line: RenderSegment[]): boolean {
  let head = '';
  for (const seg of line) {
    if (seg.spoiler) break;
    head += seg.text;
    if (head.length >= QUOTE_MARK.length) break;
  }
  return head.startsWith(QUOTE_MARK) || head === QUOTE_MARK.trimEnd();
}

function withoutQuoteMark(line: RenderSegment[]): RenderSegment[] {
  let left = QUOTE_MARK.length;
  const out: RenderSegment[] = [];
  for (const seg of line) {
    const take = Math.min(left, seg.text.length);
    left -= take;
    if (take < seg.text.length) out.push(take ? { ...seg, text: seg.text.slice(take) } : seg);
  }
  return out;
}

// Cuts between code points and drops trailing whitespace.
function clipUtf8(s: string, bytes: number): string {
  let used = 0;
  let out = '';
  for (const ch of s) {
    const n = byteLen(ch);
    if (used + n > bytes) break;
    used += n;
    out += ch;
  }
  return out.trimEnd();
}

// A character that cannot continue a nick: not a Unicode letter or digit (`\w` is ASCII-only), not
// whitespace, not an RFC 2812 nick special, or `bob_: hi` would address bob. MessageInput's
// address matching and stripReplyAddress must agree on it.
export const NOT_NICK_CHAR = '[^\\p{L}\\p{N}\\s_\\[\\]\\\\`^{|}-]';

// Drops the leading `nick: ` that halloy, goguma and the composer put on a reply for clients
// without replies. Only a nick followed by punctuation counts, and it never strips to nothing.
export function stripReplyAddress(text: string, nick: string): string {
  if (!nick) return text;
  const re = new RegExp(`^${escapeRegex(nick)}${NOT_NICK_CHAR}+\\s+`, 'iu');
  const stripped = text.replace(re, '');
  return stripped || text;
}
