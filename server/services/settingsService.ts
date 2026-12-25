// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { EventEmitter } from 'events';
import type { SettingValue } from '../../shared/settingsRegistry.js';
import { currentSettingKey, currentSettingWrite } from '../../shared/settingsRenames.js';
import { FORMERLY_THEMED_KEYS, THEME_POINTER_KEYS } from '../../shared/themePresets.js';
import { validate, getOption } from './settingsRegistry.js';
import { setUserSetting, deleteUserSetting, getUserSettings } from '../db/settings.js';

// The own-property check keeps inherited names (toString) from reading as overrides.
export function effectiveSetting(userId: number, key: string): SettingValue | undefined {
  const opt = getOption(key);
  if (!opt) return undefined;
  const stored = getUserSettings(userId);
  if (Object.prototype.hasOwnProperty.call(stored, key)) return stored[key] as SettingValue;
  return opt.default;
}

// effectiveSetting for several keys in one getUserSettings() read.
export function effectiveSettings(
  userId: number,
  keys: string[],
): Record<string, SettingValue | undefined> {
  const stored = getUserSettings(userId);
  const out: Record<string, SettingValue | undefined> = {};
  for (const key of keys) {
    const opt = getOption(key);
    if (!opt) {
      out[key] = undefined;
    } else if (Object.prototype.hasOwnProperty.call(stored, key)) {
      out[key] = stored[key] as SettingValue;
    } else {
      out[key] = opt.default;
    }
  }
  return out;
}

// Per-user cache for per-event paths (the IRC insert path). A write behind the
// service (an import replaces user_settings directly) is covered by the hub
// calling forgetCachedSettings at every snapshot.
const cached = new Map<number, Map<string, SettingValue | undefined>>();

export function cachedSetting(userId: number, key: string): SettingValue | undefined {
  let mine = cached.get(userId);
  if (!mine) {
    mine = new Map();
    cached.set(userId, mine);
  }
  if (!mine.has(key)) mine.set(key, effectiveSetting(userId, key));
  return mine.get(key);
}

export function forgetCachedSettings(userId: number): void {
  cached.delete(userId);
}

function valuesEqual(a: SettingValue, b: SettingValue): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  return false;
}

// Stored and different from the registry default: a default stored by an
// import is not a change.
export function changedSettings(userId: number, keys: readonly string[]): Set<string> {
  const stored = getUserSettings(userId);
  const out = new Set<string>();
  for (const key of keys) {
    const opt = getOption(key);
    if (!opt || !Object.prototype.hasOwnProperty.call(stored, key)) continue;
    if (!valuesEqual(stored[key] as SettingValue, opt.default)) out.add(key);
  }
  return out;
}

class SettingsService extends EventEmitter {
  // Nothing is written if any entry is invalid. The event's `changes` carries
  // { key: default } for each deleted key, for clients that predate `resets`.
  // The web client applies changes then resets, which tells a themed key's
  // reset from an override equal to the default.
  update(
    userId: number,
    changes: Record<string, unknown>,
    resets: string[] = [],
  ): { ok: false; error: string; key: string } | { ok: true; values: Record<string, unknown> } {
    // Older clients still write renamed keys and values (shared/settingsRenames.ts).
    resets = resets.map(currentSettingKey);
    // An older client applying a theme also resets the formerly themed keys,
    // which would drop the user's own values. Only a request that moves a theme
    // pointer skips them; a reset on its own still works.
    if (Object.keys(changes).some((key) => THEME_POINTER_KEYS.includes(currentSettingKey(key)))) {
      resets = resets.filter((key) => !FORMERLY_THEMED_KEYS.includes(key));
    }
    const validated: Record<string, SettingValue> = {};
    for (const [sentKey, sent] of Object.entries(changes)) {
      const [key, raw] = currentSettingWrite(sentKey, sent);
      const result = validate(key, raw);
      if (!result.ok) return { ok: false, error: result.error, key: sentKey };
      validated[key] = result.value;
    }
    for (const key of resets) {
      if (!getOption(key)) return { ok: false, error: `unknown setting: ${key}`, key };
    }
    const deleted = new Set<string>();
    for (const key of resets) {
      deleteUserSetting(userId, key);
      deleted.add(key);
    }
    for (const [key, value] of Object.entries(validated)) {
      const opt = getOption(key);
      // A value equal to its default drops the row. Themed keys are exempt:
      // their fallback is the active theme, not the registry default, so the
      // row is a real override and leaves only by an explicit reset.
      if (opt && !opt.themed && valuesEqual(value, opt.default)) {
        deleteUserSetting(userId, key);
        deleted.add(key);
      } else {
        setUserSetting(userId, key, value);
        deleted.delete(key);
      }
    }
    if (Object.keys(validated).length > 0 || deleted.size > 0) {
      forgetCachedSettings(userId);
      const eventChanges: Record<string, SettingValue> = { ...validated };
      for (const key of deleted) eventChanges[key] = getOption(key)!.default;
      this.emit('event', { userId, changes: eventChanges, resets: [...deleted] });
    }
    return { ok: true, values: getUserSettings(userId) };
  }

  reset(
    userId: number,
    key: string,
  ): { ok: false; error: string } | { ok: true; values: Record<string, unknown> } {
    key = currentSettingKey(key);
    const opt = getOption(key);
    if (!opt) return { ok: false, error: `unknown setting: ${key}` };
    deleteUserSetting(userId, key);
    forgetCachedSettings(userId);
    this.emit('event', { userId, changes: { [key]: opt.default }, resets: [key] });
    return { ok: true, values: getUserSettings(userId) };
  }
}

const settingsService = new SettingsService();
export default settingsService;
