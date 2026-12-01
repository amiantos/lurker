// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The schema v30 migration: font size (desktop and mobile), weight and macOS
// smoothing stopped being part of a theme. They are about the reader's eyes
// and screen, not about a look, and as themed keys they were reset by every
// theme switch and would have been set by anyone's imported theme (#1507).
//
// A themed key resolves override → active theme → registry default, so a
// saved theme could be the ONLY place a user's font size lived. Dropping the
// `themed` flag alone would snap those users back to the default. So each
// user's active theme hands its values for these keys to the user's own
// settings first, and then the keys leave every saved theme: a client that
// reads a theme's values whole must not find a size in one.
//
// "Follow system" has two active themes and one of them has to win: the dark
// one (Brad, 2026-11-30).
//
// Passed `db` rather than importing it, to avoid an import cycle with
// db/index.ts, as foldMutedIntoIgnoreRules and seedUploaderConfig are.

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
 * Give a user the font size, weight and smoothing in `active` (the values of
 * the theme that was supplying them) as settings of their own. Returns how
 * many were written.
 *
 * A setting the user already has wins, as it did over the theme. A row that
 * cannot be READ is not one of those: getUserSettings skips it, so until now
 * the theme was what supplied the value, and the row is replaced with it.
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
    // Equal to the default, the theme was saying nothing the default will not.
    if (!usable(key, value) || value === getOption(key)?.default) continue;
    lifted += write.run(userId, key, JSON.stringify(value)).changes;
  }
  return lifted;
}

/**
 * The saved theme a user's settings make active, as its row id, or null for a
 * built-in or nothing readable. `read` gives a setting's parsed value. "Follow
 * system" has two active themes and one has to win: the dark one.
 */
export function activeSavedThemeId(read: (key: string) => unknown): number | null {
  const pointerKey = read('look.theme.mode') === 'system' ? 'look.theme.dark' : 'look.theme.active';
  // A pointer is a built-in's id or a saved theme's row id as a decimal string.
  const pointer = read(pointerKey);
  if (typeof pointer !== 'string' || String(Number(pointer)) !== pointer) return null;
  return Number(pointer);
}

/**
 * liftFontValues for the theme the user's stored settings point at. `themes`
 * is that user's saved themes by row id, with the values they held before the
 * keys were taken out.
 */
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
        // A user's pointer only ever resolves among that user's own themes.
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
