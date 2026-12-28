// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Generated avatar tiles (#607): which image of a set a nick gets. Shared so
// the web client, the apps and the server pick the same image for a nick.
//
// The nick is trimmed and lowercased as the nick colour is (weechat's
// gui_nick_find_color), then hashed with djb2, salted: the 16-entry palette and
// a 100-tile set share a factor, so the colour's own hash modulo the count
// would leave three in four colour-and-tile pairs unreachable.

// Also the fallback for a dangling look.avatars.set pointer.
export const DEFAULT_AVATAR_SET = 'initial';
// Ealain pieces with the colour keyed out (tools/build-avatar-set.mjs).
export const EALAIN_AVATAR_SET = 'ealain';

// What a letter, silhouette or glyph is drawn in over a tile's colour.
export type AvatarInk = 'light' | 'dark';

/**
 * `tiles`: static files under `url` with a manifest.json. `initial`: no files,
 * the client draws the name's first letter. `plain`: one silhouette in both
 * inks (`urls`), picked by the tile's colour.
 */
export interface BuiltinAvatarSet {
  id: string;
  name: string;
  kind: 'tiles' | 'initial' | 'plain';
  url?: string;
  urls?: Readonly<Record<AvatarInk, string>>;
}
export const BUILTIN_AVATAR_SETS: readonly BuiltinAvatarSet[] = [
  { id: EALAIN_AVATAR_SET, name: 'Ealain', kind: 'tiles', url: '/avatars/ealain' },
  {
    id: 'plain',
    name: 'Plain',
    kind: 'plain',
    urls: { light: '/avatars/plain-light', dark: '/avatars/plain-dark' },
  },
  { id: 'initial', name: 'Initial', kind: 'initial' },
];
export function isBuiltinAvatarSetId(id: string): boolean {
  return BUILTIN_AVATAR_SETS.some((set) => set.id === id);
}
// Retired per-ink set ids a stored pointer may still hold, and the set each became.
const LEGACY_AVATAR_SETS: Readonly<Record<string, string>> = {
  'initial-light': 'initial',
  'initial-dark': 'initial',
  'plain-light': 'plain',
  'plain-dark': 'plain',
};
export const LEGACY_AVATAR_SET_IDS: readonly string[] = Object.keys(LEGACY_AVATAR_SETS);
export function currentAvatarSetId(id: string): string {
  return Object.prototype.hasOwnProperty.call(LEGACY_AVATAR_SETS, id) ? LEGACY_AVATAR_SETS[id] : id;
}

// Above this relative luminance a tile takes dark ink. It sits between the
// built-in palettes (light stops at 0.268, dark starts at 0.305) and below the
// dark theme's muted grey (#939293, 0.289), which must keep dark ink: the apps
// draw a server line's mark on it. Every client carries this number.
export const AVATAR_INK_LUMINANCE = 0.28;

function linearChannel(c: number): number {
  const cs = c / 255;
  return cs <= 0.04045 ? cs / 12.92 : ((cs + 0.055) / 1.055) ** 2.4;
}
/** WCAG 2 relative luminance of an sRGB colour (channels 0..255), 0 (black) .. 1 (white). */
export function relativeLuminance({ r, g, b }: { r: number; g: number; b: number }): number {
  return 0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b);
}
/** Null (an unresolvable colour) takes dark ink, as the default palette's tiles do. */
export function avatarInk(color: { r: number; g: number; b: number } | null): AvatarInk {
  if (!color) return 'dark';
  return relativeLuminance(color) > AVATAR_INK_LUMINANCE ? 'dark' : 'light';
}
// The nick colour's default stop characters (look.nick.color_stop_chars).
export const DEFAULT_STOP_CHARS = '_|';

export interface AvatarSetManifest {
  count: number;
  ext: string;
}

const TILE_SALT = 'avatar-tile:';

function trimForHash(nick: string, stopChars: string): string {
  let out = '';
  let seenOther = false;
  for (const ch of nick) {
    const isStop = stopChars.includes(ch);
    if (isStop && seenOther) break;
    if (!isStop) seenOther = true;
    out += ch;
  }
  return out;
}

function djb2(str: string): number {
  let h = 5381 >>> 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0) as number;
    const term = (((h << 5) >>> 0) + (h >>> 2) + cp) >>> 0;
    h = (h ^ term) >>> 0;
  }
  return h;
}

/** The index in a set of `count` tiles for a nick, or -1 for nothing to pick. */
/**
 * The letter an Initial set draws for `name` (#1769): its first letter or
 * digit, upper-cased, so `[EWG]Fartbarf` gets an E and not a bracket. A name
 * with neither (`^_^`, an emoji) keeps its first character. Alphabetic, not
 * just letters: circled and squared ones (`ⓐ`, `🅳`) are symbols to Unicode.
 */
export function avatarInitial(name: string): string | null {
  // Composed, so an accent typed as its own mark stays on its letter.
  const chars = Array.from(name.normalize('NFC').trim());
  // Not a mark: some vowel points are alphabetic and draw nothing alone.
  const first =
    chars.find((c) => /[\p{Alphabetic}\p{Nd}]/u.test(c) && !/\p{M}/u.test(c)) ?? chars[0];
  return first ? first.toUpperCase() : null;
}

export function tileIndex(
  nick: string | null | undefined,
  count: number,
  stopChars: string = DEFAULT_STOP_CHARS,
): number {
  if (!nick || !Number.isFinite(count) || count <= 0) return -1;
  const normalized = trimForHash(nick, stopChars || '').toLowerCase();
  if (!normalized) return -1;
  return djb2(TILE_SALT + normalized) % Math.floor(count);
}

/** `<base>/<nnn>.<ext>`: tiles are numbered from 000 in file-name order. */
export function tileUrl(baseUrl: string, index: number, ext: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${String(index).padStart(3, '0')}.${ext}`;
}
