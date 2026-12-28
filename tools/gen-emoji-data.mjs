// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Regenerates vue_client/src/utils/emojiData.ts — the `:shortcode:` → emoji
// table behind Slack-style emoji entry.
//
//   node tools/gen-emoji-data.mjs [gemoji-ref] [cldr-ref] [unicode-version]
//
// To pick up newer emoji, bump UNICODE_VERSION below (and CLDR_REF, for their
// search words) — regeneration is then deliberate and reproducible.
//
// The list of emoji is Unicode's own emoji-test.txt (#1777). Shortcodes come
// from github/gemoji db/emoji.json, the de-facto set shared by GitHub, Slack
// and Discord: each emoji's `aliases` become shortcode keys. gemoji stopped
// at Emoji 15.0, so an emoji it lacks gets a shortcode made from its Unicode
// name (`face with bags under eyes` → `face_with_bags_under_eyes`).
//
// Search words (#1660) come from gemoji's description and tags plus the
// English Unicode CLDR annotations, so `laugh` finds :joy:.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Pinned gemoji revision — keeps regeneration deterministic and dataset
// updates intentional. This is a master commit (2024-04-02) rather than a
// release tag: gemoji cuts releases rarely (latest is v4.1.0, 2023), so the
// tag would lag the data. Pass a different ref as argv[2] to override.
const GEMOJI_REF = process.argv[2] || '0eca75db9301421efc8710baf7a7576793ae452a';
const SRC = `https://raw.githubusercontent.com/github/gemoji/${GEMOJI_REF}/db/emoji.json`;
// Pinned cldr-json release tag. Pass a different one as argv[3] to override.
const CLDR_REF = process.argv[3] || '49.1.0';
const CLDR_BASE = `https://raw.githubusercontent.com/unicode-org/cldr-json/${CLDR_REF}`;
const CLDR_SRC = `${CLDR_BASE}/cldr-json/cldr-annotations-full/annotations/en/annotations.json`;
// Sequences (flags, ZWJ emoji) are annotated in a second file.
const CLDR_DERIVED_SRC = `${CLDR_BASE}/cldr-json/cldr-annotations-derived-full/annotationsDerived/en/annotations.json`;
const CLDR_LICENSE = `${CLDR_BASE}/LICENSE`;
// The Unicode version whose emoji list is used. Pass another as argv[4].
const UNICODE_VERSION = process.argv[4] || '17.0.0';
const UNICODE_SRC = `https://unicode.org/Public/${UNICODE_VERSION}/emoji/emoji-test.txt`;
const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, '..', 'vue_client', 'src', 'utils', 'emojiData.ts');

async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch ${url} failed: ${res.status}`);
  return res;
}
const gemoji = await (await get(SRC)).json();
const cldr = (await (await get(CLDR_SRC)).json()).annotations.annotations;
const cldrDerived = (await (await get(CLDR_DERIVED_SRC)).json()).annotationsDerived.annotations;
const cldrLicense = (await (await get(CLDR_LICENSE)).text()).trim();
const emojiTest = await (await get(UNICODE_SRC)).text();

// CLDR keys carry no variation selector; gemoji glyphs do.
const bare = (s) => s.replaceAll('\uFE0F', '');
const cldrByGlyph = new Map(
  [...Object.entries(cldrDerived), ...Object.entries(cldr)].map(([k, v]) => [bare(k), v]),
);

// Unicode's list, in its keyboard order. Skin tones are left out, as gemoji
// leaves them out: a tone is a modifier on an emoji, not one of its own.
const isTone = (cp) => cp >= 0x1f3fb && cp <= 0x1f3ff;
const unicode = [];
let group = '';
for (const line of emojiTest.split('\n')) {
  const g = line.match(/^# group: (.+)/);
  if (g) group = g[1];
  const m = line.match(/^([0-9A-F ]+?)\s*; fully-qualified\s*# \S+ E[\d.]+ (.+)$/);
  if (!m || group === 'Component') continue;
  const cps = m[1].split(' ').map((h) => parseInt(h, 16));
  if (cps.some(isTone)) continue;
  unicode.push({ emoji: String.fromCodePoint(...cps), name: m[2] });
}
if (unicode.length < 1900)
  throw new Error(`only ${unicode.length} emoji parsed from ${UNICODE_SRC}`);

// gemoji's entry where it has one, so no existing shortcode moves.
const gemojiByGlyph = new Map(gemoji.map((e) => [bare(e.emoji), e]));
const taken = new Set(gemoji.flatMap((e) => e.aliases || []));
// A flag is named for its place, as gemoji names them (`canada`, so `sark`).
const shortcodeFor = (name) =>
  name
    .toLowerCase()
    .replace(/^flag: /, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
let added = 0;
const data = unicode.map((u) => {
  const known = gemojiByGlyph.get(bare(u.emoji));
  if (known) {
    gemojiByGlyph.delete(bare(u.emoji));
    return known;
  }
  const alias = shortcodeFor(u.name);
  if (!alias || taken.has(alias)) throw new Error(`no free shortcode for ${u.emoji} (${u.name})`);
  taken.add(alias);
  added++;
  return { emoji: u.emoji, aliases: [alias], description: u.name, tags: [] };
});
if (gemojiByGlyph.size) {
  const lost = [...gemojiByGlyph.values()].map((e) => e.aliases[0]).join(', ');
  throw new Error(`gemoji emoji missing from Unicode ${UNICODE_VERSION}: ${lost}`);
}

/** @type {Record<string, string>} */
const map = {};
for (const e of data) {
  for (const alias of e.aliases || []) map[alias] = e.emoji;
}
const names = Object.keys(map).toSorted();

// One line per emoji, in Unicode's order (smileys first), which is the order
// equal matches are shown in: the first shortcode, then its
// phrases, all separated by `|`. One string, so the formatter leaves it be.
let annotated = 0;
const wordRows = data
  .filter((e) => e.aliases?.length)
  .map((e) => {
    const a = cldrByGlyph.get(bare(e.emoji));
    if (a) annotated++;
    const phrases = [e.description, ...(e.tags || []), ...(a?.tts || []), ...(a?.default || [])]
      .map((p) => String(p).toLowerCase().replaceAll('|', ' ').trim())
      .filter(Boolean);
    return [e.aliases[0], ...new Set(phrases)].join('|');
  })
  .join('\n');
if (/[`\\]|\$\{/.test(wordRows)) throw new Error('search words need escaping for a template');

const entries = names.map((n) => `  ${JSON.stringify(n)}: ${JSON.stringify(map[n])},`).join('\n');

const file = `// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0
//
// AUTO-GENERATED by tools/gen-emoji-data.mjs — do not edit by hand.
//
// The wrapper code in this file (searchEmoji / emojiForShortcode) is part of
// Lurker, MPL-2.0. The list of emoji is Unicode's emoji-test.txt, version
// ${UNICODE_VERSION}, under the Unicode License below. The shortcodes in the
// EMOJI table are derived from github/gemoji db/emoji.json — the de-facto
// \`:shortcode:\` set shared by GitHub, Slack and Discord — pinned at revision
// ${GEMOJI_REF}.
// ${data.length} emoji, ${names.length} shortcode aliases. The ${added} emoji gemoji lacks take
// a shortcode from their Unicode name.
//
// The search words in EMOJI_WORDS add the English annotations from Unicode
// CLDR (unicode-org/cldr-json, tag ${CLDR_REF}; ${annotated} of the emoji have
// one) to gemoji's descriptions and tags.
//
// gemoji is distributed under the MIT License:
//
//   Copyright (c) 2019 GitHub, Inc.
//
//   Permission is hereby granted, free of charge, to any person obtaining a
//   copy of this software and associated documentation files (the
//   "Software"), to deal in the Software without restriction, including
//   without limitation the rights to use, copy, modify, merge, publish,
//   distribute, sublicense, and/or sell copies of the Software, and to permit
//   persons to whom the Software is furnished to do so, subject to the
//   following conditions:
//
//   The above copyright notice and this permission notice shall be included
//   in all copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
//   OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
//   MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
//   NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
//   DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
//   OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
//   USE OR OTHER DEALINGS IN THE SOFTWARE.
//
// CLDR and emoji-test.txt are distributed under the Unicode License:
//
${cldrLicense
  .split('\n')
  .map((l) => (l.trim() ? `//   ${l.trimEnd()}` : '//'))
  .join('\n')}
//
// This module is deliberately a separate chunk: it is dynamically imported
// the first time a \`:shortcode:\` query actually needs the table (see
// \`loadEmoji\` in emojiShortcodes.ts), so its weight never lands in the
// initial bundle.

import { rankShortcodes } from './emojiShortcodes.js';

// Shortcode body (no surrounding colons) → emoji glyph.
export const EMOJI: Record<string, string> = {
${entries}
};

// One line per emoji: its first shortcode, then search phrases, split by \`|\`
// (#1660).
export const EMOJI_WORDS = \`${wordRows}\`;

const NAMES = Object.keys(EMOJI);

export interface EmojiMatch {
  /** Shortcode body, no colons. */
  name: string;
  /** The emoji glyph. */
  emoji: string;
}

// Ranked shortcode matches for the suggester strip.
export function searchEmoji(query: string, limit = 30): EmojiMatch[] {
  return rankShortcodes(NAMES, query)
    .slice(0, limit)
    .map((name) => ({ name, emoji: EMOJI[name] }));
}

// Resolve a single shortcode (case-insensitive) to its emoji, or null if it
// is not a known shortcode.
export function emojiForShortcode(name: string): string | null {
  return EMOJI[name.toLowerCase()] ?? null;
}
`;

writeFileSync(OUT, file);
console.log(
  `wrote ${names.length} shortcodes to ${OUT} (Unicode ${UNICODE_VERSION}, ${added} beyond gemoji ${GEMOJI_REF})`,
);
