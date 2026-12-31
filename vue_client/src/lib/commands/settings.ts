// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Argument parsing, coercion and display for /set and /get (#357).

import type { SettingOption, SettingValue } from '../../../../shared/settingsRegistry.js';

const BOOL_TRUE = new Set(['true', 'on', 'yes', '1']);
const BOOL_FALSE = new Set(['false', 'off', 'no', '0']);

export type SetArgs =
  | { kind: 'list' }
  | { kind: 'pair'; key: string; rawValue: string }
  | { kind: 'keyonly'; key: string };

/** `-buffer` or `-network` ahead of the key: the setting for this one only (#1768). */
export type SetWhere = 'buffer' | 'network';

const WHERE_FLAGS: Readonly<Record<string, SetWhere>> = {
  '-buffer': 'buffer',
  '-network': 'network',
  '-net': 'network',
};

export function scopeFlag(word: string): SetWhere | null {
  return WHERE_FLAGS[word.toLowerCase()] ?? null;
}

/** Takes a leading `-buffer` / `-network` off the line. */
export function splitScopeFlag(argLine: string): { where: SetWhere | null; rest: string } {
  const trimmed = argLine.trim();
  const sp = trimmed.search(/\s/);
  const first = sp === -1 ? trimmed : trimmed.slice(0, sp);
  const where = scopeFlag(first);
  if (!where) return { where: null, rest: argLine };
  return { where, rest: sp === -1 ? '' : trimmed.slice(sp + 1) };
}

function stripQuotes(s: string): string {
  if (s.length >= 2) {
    const a = s[0];
    const b = s[s.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) return s.slice(1, -1);
  }
  return s;
}

/**
 * The value is the rest of the line after the key (irssi's /set convention),
 * so spaces and commas need no quoting.
 */
export function splitSetArgs(argLine: string): SetArgs {
  const trimmed = argLine.trim();
  if (!trimmed || trimmed === '?') return { kind: 'list' };
  const sp = trimmed.search(/\s/);
  if (sp === -1) return { kind: 'keyonly', key: trimmed };
  const key = trimmed.slice(0, sp);
  const rawValue = stripQuotes(trimmed.slice(sp + 1).trim());
  return { kind: 'pair', key, rawValue };
}

export function coerceSettingValue(
  opt: SettingOption,
  raw: string,
): { ok: true; value: SettingValue } | { ok: false; error: string } {
  switch (opt.type) {
    case 'bool': {
      const v = raw.trim().toLowerCase();
      if (BOOL_TRUE.has(v)) return { ok: true, value: true };
      if (BOOL_FALSE.has(v)) return { ok: true, value: false };
      return { ok: false, error: `${opt.key} expects a boolean (on/off, true/false, yes/no, 1/0)` };
    }
    case 'int': {
      const n = Number(raw.trim());
      if (!Number.isInteger(n)) return { ok: false, error: `${opt.key} expects an integer` };
      // No `max`: the server sets the bound at runtime and clamps (#1131).
      if (n < opt.min || (opt.max != null && n > opt.max)) {
        const range = opt.max != null ? `between ${opt.min} and ${opt.max}` : `at least ${opt.min}`;
        return { ok: false, error: `${opt.key} must be ${range}` };
      }
      return { ok: true, value: n };
    }
    case 'enum': {
      if (!opt.choices.includes(raw)) {
        return { ok: false, error: `${opt.key} must be one of: ${opt.choices.join(', ')}` };
      }
      return { ok: true, value: raw };
    }
    case 'string-list': {
      const list = raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return { ok: true, value: list };
    }
    case 'string':
    case 'color':
    case 'secret':
      return { ok: true, value: raw };
    default: {
      // Fails to build when a SettingType has no case above.
      const unhandled: never = opt;
      return { ok: false, error: `${String(unhandled)}: unsupported setting type` };
    }
  }
}

/** Secrets are masked so they never land in a buffer or input history. */
export function formatSettingValue(opt: SettingOption, value: SettingValue | undefined): string {
  if (opt.type === 'secret') {
    return typeof value === 'string' && value.length > 0 ? '(set)' : '(unset)';
  }
  if (Array.isArray(value)) return value.length ? value.join(', ') : '(empty)';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === undefined) return '(unset)';
  const s = String(value);
  if (s === '') return '(empty)';
  // The id leads because it is what `/set` takes; the label is the Settings
  // pane's name for it.
  if (opt.type === 'enum') {
    const label = opt.choiceLabels?.[s];
    if (label && label !== s) return `${s} (${label})`;
  }
  return s;
}
