// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The theme file (#1507): what `/theme export` writes and `/theme import` reads.
// Colours from a file are validated here because each is written into a custom
// property: url(...) in a shared theme would have every importer's browser fetch it.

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
/** Far above any real theme (about 3 KB). */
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

// Colour properties whose setting defaults to empty: a reference to one can go blank.
const UNSET_BY_DEFAULT: ReadonlySet<string> = new Set(
  Object.entries(COLOR_VARS)
    .filter(([key]) => getOption(key)?.default === '')
    .map(([, cssVar]) => cssVar),
);

/** Reached through globalThis: the server shares this file and has no CSS. */
function engineColorError(v: string): string {
  const engine = (globalThis as { CSS?: { supports?: (property: string, v: string) => boolean } })
    .CSS;
  if (typeof engine?.supports === 'function' && !engine.supports('color', v)) {
    return 'is not a color this browser knows';
  }
  return '';
}

/**
 * '' when `value` is a colour a theme file may carry, else the reason. An
 * allowlist, so url(), image-set(), attr() and env() are all refused.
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
  // Every parenthesis must open a function on the list.
  const withoutCalls = v.replace(/([a-z][a-z0-9-]*)\(/gi, (whole, name: string) =>
    COLOR_FUNCTIONS.has(name.toLowerCase()) ? '' : whole,
  );
  if (withoutCalls.includes('(')) return 'uses a function that is not a color';
  // A var() may not carry a fallback, which would be a second value to check.
  if (/var\s*\(/i.test(v.replace(VAR_RE, ''))) return 'has a var() that is not a plain reference';
  // Only the theme's own colour properties: --mono is built from the free-text font
  // setting. Custom property names are case-sensitive, so --BG is not --bg.
  for (const m of v.matchAll(VAR_RE)) {
    const name = m[1];
    if (!COLOR_VAR_NAMES.has(name)) return `refers to ${name}, which is not a theme color`;
    if (UNSET_BY_DEFAULT.has(name)) return `refers to ${name}, which can be empty`;
  }
  // The engine accepts any value containing var(); themeVarCycle covers those.
  return engineColorError(v);
}

/**
 * '' when `value` is a font list a theme file may carry. No parentheses, so no
 * function: the value ends up in a custom property.
 */
export function themeFontFamilyError(value: unknown): string {
  if (typeof value !== 'string') return 'must be text';
  if (value.length > FONT_FAMILY_MAX_LENGTH) {
    return `must be ${FONT_FAMILY_MAX_LENGTH} characters or fewer`;
  }
  if (!/^[\p{L}\p{N} ,'"._-]*$/u.test(value)) return 'has characters a font list cannot contain';
  // An unclosed quote would swallow the base font stack appended after this list.
  for (const name of value.split(',')) {
    const n = name.trim();
    const quoted = /^(['"]).*\1$/.test(n) && n.length >= 2;
    if (!quoted && /['"]/.test(n)) return 'has a quote that is not closed';
    if (quoted && n.slice(1, -1).includes(n[0])) return 'has a quote that is not closed';
  }
  return '';
}

/**
 * The settings caught in a var() cycle once these values are applied. A property
 * in a cycle is invalid and its surfaces go blank. A setting left out counts at
 * its default, since applying a theme clears every override.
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
 * Every themed setting is written, in registry order, so a file survives later
 * default changes and exports are byte-stable.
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
    // A colour stored as '' is drawn as its default, so the file carries the default.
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

export function droppedSettingsNote(count: number): string {
  return `${count} setting${count === 1 ? '' : 's'} this version of Lurker does not have ${count === 1 ? 'was' : 'were'} left out.`;
}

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
      /** Keys in the file that are not themed settings here. */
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
 * Accepts a bare `{name, values}` too. Unknown settings are dropped and reported,
 * so a newer release's file still opens. An invalid colour refuses the whole file.
 * Only colours and the font list are judged; the server checks types and ranges.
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
    // Not reported as dropped.
    if (FORMERLY_THEMED_KEYS.includes(key)) continue;
    const opt = getOption(key);
    if (!opt?.themed) {
      dropped.push(key);
      continue;
    }
    // A themed list is a palette: every entry is a colour.
    if (opt.type === 'color' || opt.type === 'string-list') {
      const err = colorValueError(key, value, opt.default === '');
      if (err) return { ok: false, error: err };
    }
    // The one themed string is the custom font.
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
 * The wanted name, or that with the first free number after it. A reserved or
 * missing name is treated as taken.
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
