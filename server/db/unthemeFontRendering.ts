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

export function unthemeFontRendering(db: Database.Database): { lifted: number; themes: number } {
  return db
    .transaction(() => {
      const themes = db.prepare(`SELECT id, user_id, values_json FROM user_themes`).all() as Array<{
        id: number;
        user_id: number;
        values_json: string;
      }>;
      const byId = new Map<number, { userId: number; values: Record<string, unknown> }>();
      for (const row of themes) {
        const values = parse(row.values_json);
        if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
        byId.set(row.id, { userId: row.user_id, values: values as Record<string, unknown> });
      }

      const setting = db.prepare(`SELECT value FROM user_settings WHERE user_id = ? AND key = ?`);
      const read = (userId: number, key: string): unknown => {
        const row = setting.get(userId, key) as { value: string } | undefined;
        return row ? parse(row.value) : undefined;
      };
      const lift = db.prepare(
        `INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (?, ?, ?, datetime('now'))`,
      );

      let lifted = 0;
      for (const userId of new Set([...byId.values()].map((t) => t.userId))) {
        const pointerKey =
          read(userId, 'look.theme.mode') === 'system' ? 'look.theme.dark' : 'look.theme.active';
        // A pointer is a built-in's id or a saved theme's row id as a decimal
        // string. A built-in holds only the defaults: nothing to carry.
        const pointer = read(userId, pointerKey);
        const active = typeof pointer === 'string' ? byId.get(Number(pointer)) : undefined;
        if (!active || active.userId !== userId || String(Number(pointer)) !== pointer) continue;
        for (const key of FORMERLY_THEMED_KEYS) {
          const value = active.values[key];
          // The user's own row already wins over the theme; equal to the
          // default, the theme was saying nothing the default will not.
          if (value === undefined || read(userId, key) !== undefined) continue;
          if (!usable(key, value) || value === getOption(key)?.default) continue;
          lift.run(userId, key, JSON.stringify(value));
          lifted++;
        }
      }

      let stripped = 0;
      const rewrite = db.prepare(`UPDATE user_themes SET values_json = ? WHERE id = ?`);
      for (const [id, theme] of byId) {
        if (!FORMERLY_THEMED_KEYS.some((key) => key in theme.values)) continue;
        const rest = { ...theme.values };
        for (const key of FORMERLY_THEMED_KEYS) delete rest[key];
        rewrite.run(JSON.stringify(rest), id);
        stripped++;
      }
      return { lifted, themes: stripped };
    })
    .immediate();
}
