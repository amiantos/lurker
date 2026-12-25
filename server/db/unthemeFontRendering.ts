// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Schema v30 migration: font size, weight and macOS smoothing leave themes
// (#1507). A saved theme could be the only place a user's value lived, so the
// active theme's values are copied to the user's settings before the keys are
// stripped from every saved theme.
//
// Takes `db` as an argument to avoid an import cycle with db/index.ts.

import type Database from 'better-sqlite3';
import { getOption } from '../../shared/settingsRegistry.js';
import { FORMERLY_THEMED_KEYS } from '../../shared/themePresets.js';

function parse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

// A theme's value is carried over only if the setting would accept it today.
function usable(key: string, value: unknown): boolean {
  const opt = getOption(key);
  if (!opt) return false;
  if (opt.type === 'bool') return typeof value === 'boolean';
  if (opt.type === 'int') {
    return (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= opt.min &&
      (opt.max === undefined || value <= opt.max)
    );
  }
  return false;
}

/**
 * Copies the font keys in `active` to the user's settings; returns how many
 * were written. An existing setting wins, unless its row is unparseable:
 * getUserSettings skips such a row, so the theme was supplying the value.
 */
export function liftFontValues(
  db: Database.Database,
  userId: number,
  active: Record<string, unknown>,
): number {
  const setting = db.prepare(`SELECT value FROM user_settings WHERE user_id = ? AND key = ?`);
  const write = db.prepare(
    `INSERT INTO user_settings (user_id, key, value, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  let lifted = 0;
  for (const key of FORMERLY_THEMED_KEYS) {
    const value = active[key];
    if (value === undefined) continue;
    const row = setting.get(userId, key) as { value: string } | undefined;
    if (row && parse(row.value) !== undefined) continue;
    if (!usable(key, value) || value === getOption(key)?.default) continue;
    lifted += write.run(userId, key, JSON.stringify(value)).changes;
  }
  return lifted;
}

/**
 * Row id of the user's active saved theme, or null for a built-in or nothing
 * readable. "Follow system" has two active themes; the dark one wins.
 */
export function activeSavedThemeId(read: (key: string) => unknown): number | null {
  const pointerKey = read('look.theme.mode') === 'system' ? 'look.theme.dark' : 'look.theme.active';
  // A pointer is a built-in's id or a saved theme's row id as a decimal string.
  const pointer = read(pointerKey);
  if (typeof pointer !== 'string' || String(Number(pointer)) !== pointer) return null;
  return Number(pointer);
}

/** `themes` is the user's saved themes by row id, with the font keys still in. */
export function liftFontRendering(
  db: Database.Database,
  userId: number,
  themes: ReadonlyMap<number, Record<string, unknown>>,
): number {
  const setting = db.prepare(`SELECT value FROM user_settings WHERE user_id = ? AND key = ?`);
  const id = activeSavedThemeId((key) => {
    const row = setting.get(userId, key) as { value: string } | undefined;
    return row ? parse(row.value) : undefined;
  });
  const active = id === null ? undefined : themes.get(id);
  return active ? liftFontValues(db, userId, active) : 0;
}

export function unthemeFontRendering(db: Database.Database): { lifted: number; themes: number } {
  return db
    .transaction(() => {
      const rows = db.prepare(`SELECT id, user_id, values_json FROM user_themes`).all() as Array<{
        id: number;
        user_id: number;
        values_json: string;
      }>;
      const byUser = new Map<number, Map<number, Record<string, unknown>>>();
      for (const row of rows) {
        const values = parse(row.values_json);
        if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
        if (!byUser.has(row.user_id)) byUser.set(row.user_id, new Map());
        byUser.get(row.user_id)!.set(row.id, values as Record<string, unknown>);
      }

      let lifted = 0;
      let stripped = 0;
      const rewrite = db.prepare(`UPDATE user_themes SET values_json = ? WHERE id = ?`);
      for (const [userId, themes] of byUser) {
        // A pointer resolves only among the user's own themes.
        lifted += liftFontRendering(db, userId, themes);
        for (const [id, values] of themes) {
          if (!FORMERLY_THEMED_KEYS.some((key) => key in values)) continue;
          const rest = { ...values };
          for (const key of FORMERLY_THEMED_KEYS) delete rest[key];
          rewrite.run(JSON.stringify(rest), id);
          stripped++;
        }
      }
      return { lifted, themes: stripped };
    })
    .immediate();
}
