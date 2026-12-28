// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { createUrlRegex } from '../../../shared/urlPattern.js';
import { mediaKindForUrl } from './uploadHostMatch.js';
import {
  isBracketedUrl,
  hidesText,
  parseIrcFormatting,
  trimTrailingPunctuation,
  type RenderSegment,
} from './nickColor.js';

/** Cap on cards per message. Each card costs real vertical space. */
export const MAX_CARDS_PER_MESSAGE = 3;

/**
 * Cap on media per message; bounds spam and server-side fetches. Mosaic cells cost little height.
 * Extensionless image hosts (imgur, twimg) are charged to the card budget but can render as
 * tiles, so the real tile bound is MAX_MEDIA_PER_MESSAGE + MAX_CARDS_PER_MESSAGE.
 */
export const MAX_MEDIA_PER_MESSAGE = 20;

export interface PreviewToggles {
  inlineMedia: boolean;
  linkPreviews: boolean;
}

/**
 * URLs in a message body worth resolving. The extension test only picks which setting covers a
 * URL; the server decides from Content-Type. Runs on parsed IRC formatting so a spoiler's URL is
 * never resolved and formatting codes stay out of the address.
 */
export function previewableUrls(
  text: string | null | undefined,
  { inlineMedia, linkPreviews }: PreviewToggles,
): string[] {
  if (!inlineMedia && !linkPreviews) return [];
  if (!text) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  let mediaCount = 0;
  let cardCount = 0;

  for (const run of parseIrcFormatting(text)) {
    // Must be the renderer's spoiler test exactly: slots above 15 paint nothing, so a 99,99 run
    // is not hidden and its links are ordinary links.
    if (hidesText(run.fg, run.bg)) continue;

    for (const match of run.text.matchAll(createUrlRegex())) {
      const raw = match[0];
      // The shared pattern also matches bare `www.` hosts and email addresses.
      if (!/^https?:\/\//i.test(raw)) continue;

      // `<url>` suppresses the preview for that occurrence only, so it is skipped before `seen`.
      if (isBracketedUrl(run.text, match.index, raw)) continue;

      // The linkifier's balance-aware trimmer, so the resolved URL is the one the anchor links to.
      const url = trimTrailingPunctuation(raw);
      if (!url || seen.has(url)) continue;

      // mediaKindForUrl returns null for both a page and an extensionless URL (imgur, twimg), so
      // unknowns are wanted under either toggle and charged to the card budget.
      const isMedia = mediaKindForUrl(url) !== null;
      const wanted = isMedia ? inlineMedia : linkPreviews || inlineMedia;
      if (!wanted) continue;
      if (isMedia ? mediaCount >= MAX_MEDIA_PER_MESSAGE : cardCount >= MAX_CARDS_PER_MESSAGE)
        continue;

      if (isMedia) mediaCount++;
      else cardCount++;
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

interface UrlSpan {
  /** The address, trailing punctuation trimmed. */
  url: string;
  /** Offset in the visible body: formatting codes removed, spoiler text kept. */
  start: number;
  /**
   * End of the address plus any trailing sentence punctuation (ABSORBABLE_PUNCTUATION), so a URL
   * followed by a full stop still counts as ending the message (#774). segmentsWithoutUrls
   * deletes the same characters.
   */
  end: number;
}

/**
 * Sentence punctuation a URL may absorb. Quotes and brackets are excluded: their partner sits
 * before the address, and absorbing one would strand the other.
 */
const ABSORBABLE_PUNCTUATION = '.,;:!?…';

/**
 * Every resolvable URL in `text`, with offsets into the visible text. Spoiler runs contribute
 * their text but none of their URLs.
 */
function urlSpans(text: string): { visible: string; spans: UrlSpan[] } {
  let visible = '';
  const spans: UrlSpan[] = [];
  for (const run of parseIrcFormatting(text)) {
    const base = visible.length;
    visible += run.text;
    if (hidesText(run.fg, run.bg)) continue;
    for (const match of run.text.matchAll(createUrlRegex())) {
      const raw = match[0];
      if (!/^https?:\/\//i.test(raw)) continue;
      if (isBracketedUrl(run.text, match.index, raw)) continue;
      const url = trimTrailingPunctuation(raw);
      if (!url) continue;
      spans.push({ url, start: base + match.index, end: base + match.index + url.length });
    }
  }
  // Measured on `visible`, not the match, so the span crosses a formatting code between the
  // address and its punctuation.
  for (const span of spans) {
    let end = span.end;
    while (end < visible.length && ABSORBABLE_PUNCTUATION.includes(visible[end])) end++;
    span.end = end;
  }
  return { visible, spans };
}

/**
 * Candidates whose URL text may be removed: only whitespace and other hideable URLs sit between
 * them and an end of the message. Peeled from each end so a middle URL in a run of links counts;
 * the peel stops at a non-candidate. Hiding is by URL string, so a URL hidden at an edge loses
 * every occurrence.
 */
export function hideableUrls(
  text: string | null | undefined,
  candidates: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  if (!text || candidates.size === 0) return out;
  const { visible, spans } = urlSpans(text);

  let cursor = 0;
  for (const span of spans) {
    if (!candidates.has(span.url)) break;
    if (visible.slice(cursor, span.start).trim() !== '') break;
    out.add(span.url);
    cursor = span.end;
  }

  cursor = visible.length;
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    if (!candidates.has(span.url)) break;
    if (visible.slice(span.end, cursor).trim() !== '') break;
    out.add(span.url);
    cursor = span.start;
  }

  return out;
}

/**
 * Whether whitespace in this segment is invisible. Background, reverse (#558), underline and
 * strike all paint their spaces.
 */
function isTrimmableText(seg: RenderSegment): boolean {
  return (
    !seg.url &&
    !seg.channel &&
    !seg.spoiler &&
    seg.bg == null &&
    !seg.reverse &&
    !seg.underline &&
    !seg.strike
  );
}

/**
 * `seg` without the leading punctuation the dropped URL absorbed (#774). Strips exactly
 * ABSORBABLE_PUNCTUATION so it matches UrlSpan.end; decorated segments are left alone.
 */
function withoutAbsorbedPunctuation(seg: RenderSegment): RenderSegment {
  if (!isTrimmableText(seg)) return seg;
  let n = 0;
  while (n < seg.text.length && ABSORBABLE_PUNCTUATION.includes(seg.text[n])) n++;
  return n === 0 ? seg : { ...seg, text: seg.text.slice(n) };
}

/**
 * The body with `hidden`'s URL segments removed and the gap trimmed. Returns the original array
 * when nothing is dropped.
 */
export function segmentsWithoutUrls(
  segments: RenderSegment[],
  hidden: ReadonlySet<string>,
): RenderSegment[] {
  if (!hidden.size) return segments;
  const kept: RenderSegment[] = [];
  let dropped = 0;
  let absorbing: boolean = false;
  for (const seg of segments) {
    // By its text too: a bare `example.com` has the same address as a hidden
    // `https://example.com` and is still part of the sentence.
    if (seg.url && seg.text === seg.url && hidden.has(seg.url)) {
      dropped++;
      absorbing = true;
      continue;
    }
    const stripped: RenderSegment = absorbing ? withoutAbsorbedPunctuation(seg) : seg;
    kept.push(stripped);
    // The span crosses formatting boundaries, so punctuation can be split across segments
    // (`\x02.\x02.`); keep absorbing while a segment is consumed whole.
    absorbing = absorbing && stripped.text === '';
  }
  if (!dropped) return segments;

  let lo = 0;
  let hi = kept.length;
  while (lo < hi && isTrimmableText(kept[lo]) && kept[lo].text.trim() === '') lo++;
  while (hi > lo && isTrimmableText(kept[hi - 1]) && kept[hi - 1].text.trim() === '') hi--;

  const out = kept.slice(lo, hi);
  if (!out.length) return out;
  // Copied, never mutated: MessageList memoises these segments and passes them as a prop.
  if (isTrimmableText(out[0])) out[0] = { ...out[0], text: out[0].text.replace(/^\s+/, '') };
  const last = out.length - 1;
  if (isTrimmableText(out[last]))
    out[last] = { ...out[last], text: out[last].text.replace(/\s+$/, '') };
  return out;
}
