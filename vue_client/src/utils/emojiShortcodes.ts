// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { EmojiMatch } from './emojiData.js';

// Parsing and ranking for `:shortcode:` emoji entry. Holds no emoji table, so
// it loads eagerly while `emojiData.ts` stays a lazy chunk.

// The gemoji shortcode character set.
const NAME_CHARS = '[a-z0-9_+-]';
const NAME = `${NAME_CHARS}+`;
// The lookbehind keeps `12:00` and `http://` from opening a shortcode.
const OPEN_RE = new RegExp(`(?<!${NAME_CHARS}):(${NAME})$`, 'i');
const CLOSE_RE = new RegExp(`(?<!${NAME_CHARS}):(${NAME}):$`, 'i');

// Every completed `:name:`, by the composer's auto-convert rule. A fresh
// instance per call: a global regex carries `lastIndex`.
export function shortcodeScanRegex(): RegExp {
  return new RegExp(`(?<!${NAME_CHARS}):(${NAME}):`, 'gi');
}

export interface ShortcodeToken {
  /** Lowercased, colons stripped. */
  name: string;
  start: number;
  /** Index just past the token. */
  end: number;
}

// An in-progress shortcode ending at the caret: `:bo|`. A lone `:` never matches.
export function findActiveShortcode(text: string, caret: number): ShortcodeToken | null {
  const m = OPEN_RE.exec(text.slice(0, caret));
  if (!m) return null;
  return { name: m[1].toLowerCase(), start: caret - m[1].length - 1, end: caret };
}

// A shortcode whose closing `:` sits just before the caret. `name` may not be
// a real emoji.
export function findCompletedShortcode(text: string, caret: number): ShortcodeToken | null {
  const m = CLOSE_RE.exec(text.slice(0, caret));
  if (!m) return null;
  return { name: m[1].toLowerCase(), start: caret - m[1].length - 2, end: caret };
}

// `names` must be lowercase. Exact match first, then prefix, then substring;
// shorter names first within a tier.
export function rankShortcodes(names: string[], query: string): string[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const scored: { name: string; rank: number }[] = [];
  for (const name of names) {
    const idx = name.indexOf(q);
    if (idx === -1) continue;
    scored.push({ name, rank: name === q ? 0 : idx === 0 ? 1 : 2 });
  }
  scored.sort(
    (a, b) => a.rank - b.rank || a.name.length - b.name.length || a.name.localeCompare(b.name),
  );
  return scored.map((s) => s.name);
}

// A failed import clears the cache so the next caller retries.
let emojiModule: Promise<typeof import('./emojiData.js')> | null = null;
// Null until the chunk loads.
let loadedTable: Record<string, string> | null = null;
// Cached so the picker search does not re-key the map on every keystroke.
let loadedNames: string[] = [];
// One-shot. Kept across a failed load so a later load from any caller still
// notifies.
const loadedListeners = new Set<() => void>();
function notifyEmojiLoaded(): void {
  const cbs = [...loadedListeners];
  loadedListeners.clear();
  for (const cb of cbs) cb();
}
export function loadEmoji(): Promise<typeof import('./emojiData.js')> {
  if (!emojiModule) {
    emojiModule = import('./emojiData.js');
    emojiModule
      .then((mod) => {
        loadedTable = mod.EMOJI;
        loadedNames = Object.keys(mod.EMOJI);
        notifyEmojiLoaded();
        return mod;
      })
      .catch(() => {
        emojiModule = null;
      });
  }
  return emojiModule;
}

// Fires immediately when the table is already loaded.
export function onEmojiLoaded(cb: () => void): void {
  if (loadedTable) {
    cb();
    return;
  }
  loadedListeners.add(cb);
}

// Null for an unknown name or while the table has not loaded.
export function emojiGlyph(name: string): string | null {
  return loadedTable?.[name.toLowerCase()] ?? null;
}

// A whole `:shortcode:` (closing colon optional) becomes its glyph; anything
// else, an unknown shortcode included, is sent as typed.
export function reactionFromInput(raw: string): string {
  const text = raw.trim();
  const m = text.match(/^:([\w+-]+):?$/);
  return (m && emojiGlyph(m[1])) || text;
}

// Reads the cached table so it can run inside a Vue computed. Empty until the
// chunk loads.
export function searchEmojiSync(query: string, limit = 30): EmojiMatch[] {
  if (!loadedTable) return [];
  const table = loadedTable;
  return rankShortcodes(loadedNames, query)
    .slice(0, limit)
    .map((name) => ({ name, emoji: table[name] }));
}
