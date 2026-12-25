// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Built-in theme presets and the naming rules for saved ones. Dark is the registry
// defaults; Light overrides only literal colours, so var() defaults track the palette.

import type { SettingValue } from './settingsRegistry.js';
import { themedDefaults } from './settingsRegistry.js';

export interface ThemePreset {
  /** 'dark' / 'light' for built-ins; the decimal user_themes row id for saved themes. */
  id: string;
  name: string;
  builtin: boolean;
  values: Record<string, SettingValue>;
}

// Reserved: the built-ins' display names, their ids (also /theme aliases) and 'default'.
export const THEME_NAME_MAX = 40;
export const RESERVED_THEME_NAMES: readonly string[] = Object.freeze([
  'default',
  'dark',
  'light',
  'monokai plus',
  'monokai plus light',
]);
export const MAX_THEMES_PER_USER = 50;

// The settings whose stored value is a theme id. look.theme.mode is a mode switch,
// not a pointer.
export const THEME_POINTER_KEYS: readonly string[] = Object.freeze([
  'look.theme.active',
  'look.theme.light',
  'look.theme.dark',
]);

// Settings a theme snapshotted before 2.8.1. Older files, exports and tabs still
// name them, so theme readers skip them instead of refusing.
export const FORMERLY_THEMED_KEYS: readonly string[] = Object.freeze([
  'look.font.size',
  'look.font.size.mobile',
  'look.font.weight',
  'look.font.smoothing_macos',
]);

export function normalizeThemeName(raw: string): string {
  return raw.trim();
}

/**
 * ASCII-only to match SQLite COLLATE NOCASE, the server's uniqueness domain,
 * which folds only A-Z.
 */
export function foldThemeName(name: string): string {
  return name.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** '' when valid, else the reason the name is rejected. */
export function themeNameError(raw: string): string {
  const name = normalizeThemeName(raw);
  if (!name) return 'theme name is required';
  if (name.length > THEME_NAME_MAX)
    return `theme name must be ${THEME_NAME_MAX} characters or fewer`;
  if (RESERVED_THEME_NAMES.includes(foldThemeName(name)))
    return `"${name}" is a reserved theme name`;
  return '';
}

// Monokai Pro Light's official values where it defines one (theme-monokai-pro-vscode
// 2.0.13). fg_muted is its semi-muted tier: the comment tier is 2.4:1 on this bg.
// Other hues use the iOS OKLCH mapping (lurker-ios NickColor.swift), >= 3:1; #3e96a4
// is its #409ba9 darkened to clear 3:1, and the apps carry the same value.
const LIGHT_OVERRIDES: Record<string, SettingValue> = {
  'look.color.bg': '#faf4f2',
  'look.color.bg_soft': '#ede7e5',
  'look.color.fg': '#29242a',
  'look.color.fg_muted': '#706b6e',
  'look.color.accent': '#7058be',
  'look.color.good': '#269d69',
  'look.color.warn': '#cc7a0a',
  'look.color.bad': '#e14775',
  'look.color.border': '#e0dad9',
  'look.color.message.alt_fg': '#4c474c',
  'look.color.member.owner': '#e14775',
  'look.color.member.admin': '#e16032',
  'look.color.member.op': '#7058be',
  'look.color.member.halfop': '#1c8ca8',
  'look.color.member.voice': '#269d69',
  // Same 19 hues and order as the dark nick palette.
  'look.nick.colors': [
    '#e14775',
    '#e16032',
    '#cc7a0a',
    '#269d69',
    '#1c8ca8',
    '#7058be',
    '#b52d55',
    '#9a5f30',
    '#a68500',
    '#688f2d',
    '#3d8f9b',
    '#7061b1',
    '#c12d5b',
    '#b66621',
    '#759247',
    '#3e96a4',
    '#7767bd',
    '#4268c5',
    '#3163c0',
  ],
  // Slots 0/1/14/15 are the same literals as the dark preset: a mIRC code names a
  // colour, and senders pair white/black/grey with a background of their own.
  'look.color.mirc_colors': [
    '#ffffff', // 0  white
    '#000000', // 1  black
    '#3163c0', // 2  navy
    '#269d69', // 3  green
    '#e14775', // 4  red
    '#b52d55', // 5  maroon
    '#7058be', // 6  purple
    '#e16032', // 7  orange
    '#cc7a0a', // 8  yellow
    '#688f2d', // 9  lime
    '#1c8ca8', // 10 teal
    '#3e96a4', // 11 cyan
    '#4268c5', // 12 blue
    '#c12d5b', // 13 magenta
    '#7f7f7f', // 14 gray
    '#d2d2d2', // 15 light gray
  ],
};

// Fresh array copies per call: REGISTRY's freeze is shallow and LIGHT_OVERRIDES'
// arrays are singletons, so a consumer's in-place edit would corrupt the defaults.
function copyValues(values: Record<string, SettingValue>): Record<string, SettingValue> {
  const out: Record<string, SettingValue> = {};
  for (const [key, value] of Object.entries(values)) {
    out[key] = Array.isArray(value) ? [...value] : value;
  }
  return out;
}

export function builtinThemes(): ThemePreset[] {
  const dark = themedDefaults();
  return [
    { id: 'dark', name: 'Monokai Plus', builtin: true, values: copyValues(dark) },
    {
      id: 'light',
      name: 'Monokai Plus Light',
      builtin: true,
      values: { ...copyValues(dark), ...copyValues(LIGHT_OVERRIDES) },
    },
  ];
}

export function isBuiltinThemeId(id: string): boolean {
  return id === 'dark' || id === 'light';
}

export function getBuiltinTheme(id: string): ThemePreset | null {
  return builtinThemes().find((t) => t.id === id) || null;
}
