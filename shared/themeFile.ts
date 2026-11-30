// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The theme file (#1507): what `/theme export` writes and `/theme import`
// reads. Its core is `{name, values}`, the body POST /api/themes takes; the
// rest describes the file and a reader may ignore it.
//
// Reading one is where a theme made by SOMEBODY ELSE enters an account, so it
// is also where a colour has to be a colour. Everywhere else a colour setting
// is any string (settingsRegistry validate): the only person a hand-typed
// value can hurt is the one who typed it. A file is different. useTheme writes
// each colour into a custom property and `body { background: var(--bg) }`
// paints it, so a "colour" of url(https://…) in a shared theme would have
// every importer's browser fetch that address on every load.

import type { SettingValue } from './settingsRegistry.js';
import { THEMED_KEYS, getOption, themedDefaults } from './settingsRegistry.js';
import { withCurrentSettingKeys } from './settingsRenames.js';
import {
  FORMERLY_THEMED_KEYS,
  THEME_NAME_MAX,
  foldThemeName,
  themeNameError,
} from './themePresets.js';

export const THEME_FILE_FORMAT = 'lurker-theme';
export const THEME_FILE_VERSION = 1;
export const THEME_FILE_EXTENSION = '.lurker-theme.json';
/** Far above any real theme (about 3 KB); refuses a file that is not one. */
export const THEME_FILE_MAX_BYTES = 64 * 1024;

const COLOR_MAX_LENGTH = 100;

const COLOR_FUNCTIONS: ReadonlySet<string> = new Set([
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'hwb',
  'lab',
  'lch',
  'oklab',
  'oklch',
  'color',
  'color-mix',
  'var',
]);
const COLOR_CHARS_RE = /^[a-z0-9#%.,/\s()+-]*$/i;
const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const NAMED_COLOR_RE = /^[a-z]{3,24}$/i;
const VAR_RE = /var\(\s*--[a-z0-9-]+\s*\)/gi;

/**
 * '' when `value` is a colour a theme file may carry, else the reason it is
 * not: a hex literal, a named colour, a colour function, or a var() naming one
 * custom property. A list of what is allowed, not of what is dangerous, so
 * url(), image-set(), attr(), env() and whatever CSS grows next are all
 * refused by the same line.
 */
export function themeColorError(value: unknown, allowEmpty = false): string {
  if (typeof value !== 'string') return 'must be a color';
  const v = value.trim();
  if (!v) return allowEmpty ? '' : 'a color is required';
  if (v.length > COLOR_MAX_LENGTH) return `must be ${COLOR_MAX_LENGTH} characters or fewer`;
  if (v.startsWith('#')) return HEX_RE.test(v) ? '' : 'is not a hex color';
  if (!COLOR_CHARS_RE.test(v)) return 'has characters a color cannot contain';
  if (!v.includes('(')) return NAMED_COLOR_RE.test(v) ? '' : 'is not a color';
  let depth = 0;
  for (const ch of v) {
    if (ch === '(') depth++;
    if (ch === ')' && --depth < 0) return 'has unbalanced parentheses';
  }
  if (depth !== 0) return 'has unbalanced parentheses';
  if (!/^[a-z][a-z-]*\(.*\)$/is.test(v)) return 'is not a color';
  // Every parenthesis must open a function on the list: `(` after anything
  // else (a bare group, an unknown name) is refused.
  const withoutCalls = v.replace(/([a-z][a-z0-9-]*)\(/gi, (whole, name: string) =>
    COLOR_FUNCTIONS.has(name.toLowerCase()) ? '' : whole,
  );
  if (withoutCalls.includes('(')) return 'uses a function that is not a color';
  // A var() names one property and nothing else: its fallback is a second
  // value, and the cheapest way to check that is not to have one.
  if (/var\s*\(/i.test(v.replace(VAR_RE, ''))) return 'has a var() that is not a plain reference';
  return '';
}

export interface ThemeFile {
  format: typeof THEME_FILE_FORMAT;
  version: typeof THEME_FILE_VERSION;
  name: string;
  /** The Lurker release whose themed settings the file was written against. */
  lurker: string;
  values: Record<string, SettingValue>;
}

/**
 * The file for a theme. Every themed setting is written, in registry order: a
 * saved theme may hold only some of them (the rest resolve to the defaults),
 * and a file that says so outright still looks the same after the defaults
 * move, and is the same bytes on every export.
 */
export function buildThemeFile(
  name: string,
  values: Record<string, SettingValue>,
  lurkerVersion: string,
): ThemeFile {
  const defaults = themedDefaults();
  const current = withCurrentSettingKeys(values);
  const complete: Record<string, SettingValue> = {};
  for (const key of THEMED_KEYS) {
    const value = current[key] ?? defaults[key];
    complete[key] = Array.isArray(value) ? [...value] : value;
  }
  return {
    format: THEME_FILE_FORMAT,
    version: THEME_FILE_VERSION,
    name,
    lurker: lurkerVersion,
    values: complete,
  };
}

export function serializeThemeFile(file: ThemeFile): string {
  return JSON.stringify(file, null, 2) + '\n';
}

/** `gruvbox-dark.lurker-theme.json` for "Gruvbox Dark". */
export function themeFileName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${slug || 'theme'}${THEME_FILE_EXTENSION}`;
}

/** What to tell someone whose file had settings this Lurker left out. */
export function droppedSettingsNote(count: number): string {
  return `${count} setting${count === 1 ? '' : 's'} this version of Lurker does not have ${count === 1 ? 'was' : 'were'} left out.`;
}

/** A theme name from a file's name, for a file that carries none inside. */
export function themeNameFromFileName(fileName: string): string {
  return fileName
    .replace(/\.json$/i, '')
    .replace(/\.lurker-theme$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim()
    .slice(0, THEME_NAME_MAX);
}

export type ParsedThemeFile =
  | { ok: false; error: string }
  | {
      ok: true;
      /** The file's own name when it has a usable one, else ''. */
      name: string;
      values: Record<string, SettingValue>;
      /** Keys in the file that are not themed settings here, left out. */
      dropped: string[];
    };

function colorValueError(key: string, value: unknown, allowEmpty: boolean): string {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const err = themeColorError(value[i]);
      if (err) return `${key}: color ${i + 1} ${err}`;
    }
    return '';
  }
  const err = themeColorError(value, allowEmpty);
  return err ? `${key} ${err}` : '';
}

/**
 * Read a theme file's text. A bare `{name, values}` opens as well as a full
 * file. A setting this Lurker does not theme is left out and reported, so a
 * file written by a newer release still opens on an older one. A colour that
 * is not a colour refuses the whole file: a theme with one colour quietly
 * missing is not the theme that was shared.
 *
 * Only the colours are judged here. Types and ranges are the server's to
 * check when the theme is created, as for any other theme.
 */
export function parseThemeFile(text: string): ParsedThemeFile {
  if (text.length > THEME_FILE_MAX_BYTES) {
    return { ok: false, error: 'that file is too large to be a theme' };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: 'that is not a JSON file' };
  }
  const file = data as { name?: unknown; values?: unknown } | null;
  const raw = file?.values;
  if (!file || typeof file !== 'object' || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'that is not a theme file' };
  }
  const values: Record<string, SettingValue> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(
    withCurrentSettingKeys(raw as Record<string, unknown>),
  )) {
    // No longer part of a theme: passed over without a word, since the
    // importer loses nothing they would have wanted from someone else's file.
    if (FORMERLY_THEMED_KEYS.includes(key)) continue;
    const opt = getOption(key);
    if (!opt?.themed) {
      dropped.push(key);
      continue;
    }
    // A themed list is a palette: every entry is painted as a colour.
    if (opt.type === 'color' || opt.type === 'string-list') {
      const err = colorValueError(key, value, opt.default === '');
      if (err) return { ok: false, error: err };
    }
    values[key] = value as SettingValue;
  }
  if (Object.keys(values).length === 0) {
    return { ok: false, error: 'that file has no theme settings this Lurker knows' };
  }
  const name = typeof file.name === 'string' ? file.name.trim() : '';
  return { ok: true, name: name.length <= THEME_NAME_MAX ? name : '', values, dropped };
}

/**
 * A name for an imported theme that can be saved as it stands: the wanted one,
 * or that with the first free number after it. `taken` is the names already
 * in use. A reserved or missing name gets the same treatment as a taken one.
 */
export function freeThemeName(wanted: string, taken: readonly string[]): string {
  const used = new Set(taken.map(foldThemeName));
  const base = wanted.trim() || 'Imported theme';
  const usable = (name: string): boolean => !themeNameError(name) && !used.has(foldThemeName(name));
  if (usable(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = ` ${n}`;
    const name = `${base.slice(0, THEME_NAME_MAX - suffix.length).trimEnd()}${suffix}`;
    if (usable(name)) return name;
  }
}
