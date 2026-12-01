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
import { COLOR_VARS, COLOR_VAR_NAMES } from './themeColorVars.js';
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
  'light-dark',
  'var',
]);
const COLOR_CHARS_RE = /^[a-z0-9#%.,/\s()+-]*$/i;
const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const NAMED_COLOR_RE = /^[a-z]{3,24}$/i;
const VAR_RE = /var\(\s*(--[a-z0-9-]+)\s*\)/gi;
const FONT_FAMILY_MAX_LENGTH = 200;

// The colour properties a theme may leave unset (your own message text, the
// event line colours, …): the ones whose setting defaults to empty. A
// reference to one would go blank whenever it is.
const UNSET_BY_DEFAULT: ReadonlySet<string> = new Set(
  Object.entries(COLOR_VARS)
    .filter(([key]) => getOption(key)?.default === '')
    .map(([, cssVar]) => cssVar),
);

/**
 * The last word on a value the rules in themeColorError let through: is it a
 * colour at all? Asked of the engine, where there is one. Reached through
 * globalThis because this file is the server's too, which has no CSS (and
 * never imports a theme file).
 */
function engineColorError(v: string): string {
  const engine = (globalThis as { CSS?: { supports?: (property: string, v: string) => boolean } })
    .CSS;
  if (typeof engine?.supports === 'function' && !engine.supports('color', v)) {
    return 'is not a color this browser knows';
  }
  return '';
}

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
  if (!v.includes('(')) return NAMED_COLOR_RE.test(v) ? engineColorError(v) : 'is not a color';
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
  // And the property is one of the theme's own colours. Any other is a way
  // around this whole function: --mono is built from the font family, a
  // setting that is free text, and `var(--mono)` as a background would paint
  // whatever that text says.
  // The name exactly as written: custom property names are case-sensitive,
  // and --BG is not --bg but a property nothing sets.
  for (const m of v.matchAll(VAR_RE)) {
    const name = m[1];
    if (!COLOR_VAR_NAMES.has(name)) return `refers to ${name}, which is not a theme color`;
    if (UNSET_BY_DEFAULT.has(name)) return `refers to ${name}, which can be empty`;
  }
  // Everything above is about what a value may NOT be. Whether what is left is
  // a colour (`banana` is letters, `rgb(not-a-color)` is a known function) is
  // the engine's to say, where there is one: the import runs in a browser. A
  // value with a var() in it is only decided when it is used, so the engine
  // passes those, and the cycle check below is what covers them.
  return engineColorError(v);
}

/**
 * '' when `value` is a font list a theme file may carry: names, commas and
 * quotes. No parentheses, so no function, and nothing that could open a
 * comment or end a declaration. The font setting is free text when typed by
 * hand; from a file it ends up in a custom property like the colours do.
 */
export function themeFontFamilyError(value: unknown): string {
  if (typeof value !== 'string') return 'must be text';
  if (value.length > FONT_FAMILY_MAX_LENGTH) {
    return `must be ${FONT_FAMILY_MAX_LENGTH} characters or fewer`;
  }
  if (!/^[\p{L}\p{N} ,'"._-]*$/u.test(value)) return 'has characters a font list cannot contain';
  // An unclosed quote would swallow the base style's stack that is appended
  // after this list, as part of one long font name.
  for (const name of value.split(',')) {
    const n = name.trim();
    const quoted = /^(['"]).*\1$/.test(n) && n.length >= 2;
    if (!quoted && /['"]/.test(n)) return 'has a quote that is not closed';
    if (quoted && n.slice(1, -1).includes(n[0])) return 'has a quote that is not closed';
  }
  return '';
}

/**
 * The settings caught in a var() loop once a theme with these values is
 * applied: `bg: var(--header-bg)` while the top bar's background is still its
 * default, `var(--bg)`. A custom property in a cycle is no colour at all, the
 * browser reports nothing, and the surfaces painted with it go blank. A
 * setting the theme leaves out counts at its default, which is what it will
 * be: applying a theme clears every override.
 */
export function themeVarCycle(values: Record<string, unknown>): string[] {
  const keyOfVar = new Map(Object.entries(COLOR_VARS).map(([key, cssVar]) => [cssVar, key]));
  const defaults = themedDefaults();
  const edges = (key: string): string[] => {
    const value = values[key] ?? defaults[key];
    if (typeof value !== 'string') return [];
    return [...value.matchAll(VAR_RE)]
      .map((m) => keyOfVar.get(m[1]))
      .filter((k): k is string => !!k);
  };
  const inCycle = new Set<string>();
  const done = new Set<string>();
  const walk = (key: string, path: string[]): void => {
    const at = path.indexOf(key);
    if (at >= 0) {
      for (const k of path.slice(at)) inCycle.add(k);
      return;
    }
    if (done.has(key)) return;
    for (const next of edges(key)) walk(next, [...path, key]);
    done.add(key);
  };
  for (const key of Object.keys(COLOR_VARS)) walk(key, []);
  return [...inCycle];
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
    let value = current[key] ?? defaults[key];
    // A colour cleared by hand is stored as '' and drawn as its default (the
    // custom property is removed and the stylesheet's own value shows), so
    // that is what the file says. Only a colour whose default IS empty may be.
    if (value === '' && getOption(key)?.type === 'color') value = defaults[key];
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
 * Only what ends up in a stylesheet is judged here: the colours and the font
 * list. Types and ranges are the server's to check when the theme is created,
 * as for any other theme.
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
    // The one themed string: the custom font.
    if (opt.type === 'string') {
      const err = themeFontFamilyError(value);
      if (err) return { ok: false, error: `${key} ${err}` };
    }
    values[key] = value as SettingValue;
  }
  if (Object.keys(values).length === 0) {
    return { ok: false, error: 'that file has no theme settings this Lurker knows' };
  }
  const cycle = themeVarCycle(values);
  if (cycle.length > 0) {
    return { ok: false, error: `${cycle[0]} points at a color that points back at it` };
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
