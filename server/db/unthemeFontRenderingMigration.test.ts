// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

// Integration test for the schemaVersion-30 block: font size, weight and
// smoothing left themes. A saved theme could be the only place a user's font
// size lived, so the active theme's values move to the user's own settings
// before the keys are taken out of every theme.
//
// The fixture is the real schema with schema_version wound back to 29 (see
// inviteRevivalMigration.test.ts for why a hand-written old DB doesn't work).
// No table changes shape here.

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-unthemefont-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.DATABASE_PATH = dbPath;

let db: typeof import('./index.js').default;

const BIG = {
  'look.color.bg': '#101010',
  'look.font.family': 'Menlo',
  'look.font.size': 18,
  'look.font.size.mobile': 16,
  'look.font.weight': 500,
  'look.font.smoothing_macos': true,
};

beforeAll(async () => {
  const fresh = (await import('./index.js')).default;
  fresh.close();

  const raw = new Database(dbPath);
  const user = raw.prepare(`INSERT INTO users (id, username) VALUES (?, ?)`);
  const setting = raw.prepare(
    `INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (?, ?, ?, datetime('now'))`,
  );
  const theme = raw.prepare(
    `INSERT INTO user_themes (id, user_id, name, values_json) VALUES (?, ?, ?, ?)`,
  );
  for (let id = 1; id <= 9; id++) user.run(id, `user${id}`);

  // 1: on their own theme, nothing of their own set. Everything carries over.
  theme.run(11, 1, 'Big', JSON.stringify(BIG));
  setting.run(1, 'look.theme.active', JSON.stringify('11'));

  // 2: on their own theme, with a size of their own. Theirs stays.
  theme.run(21, 2, 'Big', JSON.stringify(BIG));
  setting.run(2, 'look.theme.active', JSON.stringify('21'));
  setting.run(2, 'look.font.size', JSON.stringify(12));

  // 3: owns a theme but is on a built-in. Nothing to carry.
  theme.run(31, 3, 'Big', JSON.stringify(BIG));
  setting.run(3, 'look.theme.active', JSON.stringify('light'));

  // 4: follows the system, with a different size in each theme. Dark wins.
  theme.run(41, 4, 'Day', JSON.stringify({ 'look.color.bg': '#ffffff', 'look.font.size': 20 }));
  theme.run(42, 4, 'Night', JSON.stringify({ 'look.color.bg': '#000000', 'look.font.size': 15 }));
  setting.run(4, 'look.theme.mode', JSON.stringify('system'));
  setting.run(4, 'look.theme.light', JSON.stringify('41'));
  setting.run(4, 'look.theme.dark', JSON.stringify('42'));
  // In single mode this pointer would win; in system mode it is not looked at.
  setting.run(4, 'look.theme.active', JSON.stringify('41'));

  // 5: the theme only restates the defaults. No row is made for a default.
  theme.run(
    51,
    5,
    'Plain',
    JSON.stringify({ 'look.color.bg': '#101010', 'look.font.size': 14, 'look.font.weight': 400 }),
  );
  setting.run(5, 'look.theme.active', JSON.stringify('51'));

  // 6: values the settings would refuse are not carried.
  theme.run(
    61,
    6,
    'Odd',
    JSON.stringify({
      'look.color.bg': '#101010',
      'look.font.size': 400,
      'look.font.size.mobile': '16',
      'look.font.weight': 450.5,
      'look.font.smoothing_macos': 'yes',
    }),
  );
  setting.run(6, 'look.theme.active', JSON.stringify('61'));

  // 7: points at somebody else's theme (never valid, never resolved).
  setting.run(7, 'look.theme.active', JSON.stringify('11'));
  theme.run(71, 7, 'Mine', JSON.stringify({ 'look.color.bg': '#101010' }));

  // 8: a theme that cannot be read, and a pointer at it.
  theme.run(81, 8, 'Broken', '{not json');
  setting.run(8, 'look.theme.active', JSON.stringify('81'));

  // 10: already has a size row, but one that cannot be read. The settings
  // reader skips such a row, so the theme was what supplied the size: the
  // migration must not fail on the row, and must not lose the size to it.
  user.run(10, 'user10');
  theme.run(101, 10, 'Big', JSON.stringify(BIG));
  setting.run(10, 'look.theme.active', JSON.stringify('101'));
  raw
    .prepare(
      `INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (10, 'look.font.size', 'abc', datetime('now'))`,
    )
    .run();

  // 9: no themes at all, and a size of their own.
  setting.run(9, 'look.font.size', JSON.stringify(22));

  raw.prepare(`UPDATE app_meta SET value = '29' WHERE key = 'schema_version'`).run();
  raw.close();

  vi.resetModules();
  ({ default: db } = await import('./index.js'));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const KEYS = [
  'look.font.size',
  'look.font.size.mobile',
  'look.font.weight',
  'look.font.smoothing_macos',
];

function fontSettings(userId: number): Record<string, unknown> {
  const rows = db
    .prepare(`SELECT key, value FROM user_settings WHERE user_id = ? AND key LIKE 'look.font.%'`)
    .all(userId) as Array<{ key: string; value: string }>;
  return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
}

function theme(id: number): string {
  return (
    db.prepare(`SELECT values_json FROM user_themes WHERE id = ?`).get(id) as {
      values_json: string;
    }
  ).values_json;
}

describe('schema v30: font size, weight and smoothing leave themes', () => {
  it('keeps what the active theme was giving the user, as their own settings', () => {
    expect(fontSettings(1)).toEqual({
      'look.font.size': 18,
      'look.font.size.mobile': 16,
      'look.font.weight': 500,
      'look.font.smoothing_macos': true,
    });
  });

  it('leaves a setting the user had set themselves, and carries the rest', () => {
    expect(fontSettings(2)).toEqual({
      'look.font.size': 12,
      'look.font.size.mobile': 16,
      'look.font.weight': 500,
      'look.font.smoothing_macos': true,
    });
  });

  it('carries nothing from a theme that is not the active one', () => {
    expect(fontSettings(3)).toEqual({});
    expect(fontSettings(7)).toEqual({});
  });

  it('takes the dark theme for someone who follows the system', () => {
    expect(fontSettings(4)).toEqual({ 'look.font.size': 15 });
  });

  it('makes no row for a value that is the default anyway', () => {
    expect(fontSettings(5)).toEqual({});
  });

  it('does not carry a value the setting would refuse', () => {
    expect(fontSettings(6)).toEqual({});
  });

  it('takes the four settings out of every saved theme and keeps the rest', () => {
    const kept = { 'look.color.bg': '#101010', 'look.font.family': 'Menlo' };
    for (const id of [11, 21, 31]) expect(JSON.parse(theme(id))).toEqual(kept);
    expect(JSON.parse(theme(41))).toEqual({ 'look.color.bg': '#ffffff' });
    expect(JSON.parse(theme(42))).toEqual({ 'look.color.bg': '#000000' });
    expect(JSON.parse(theme(51))).toEqual({ 'look.color.bg': '#101010' });
    expect(JSON.parse(theme(61))).toEqual({ 'look.color.bg': '#101010' });
    const left = db
      .prepare(
        `SELECT id FROM user_themes WHERE ${KEYS.map(() => `values_json LIKE ?`).join(' OR ')}`,
      )
      .all(...KEYS.map((k) => `%"${k}"%`));
    expect(left).toEqual([]);
  });

  it('steps over a theme it cannot read, and leaves other users alone', () => {
    expect(theme(81)).toBe('{not json');
    expect(fontSettings(8)).toEqual({});
    expect(fontSettings(9)).toEqual({ 'look.font.size': 22 });
  });

  it('replaces a setting row it cannot read with what the theme was supplying', () => {
    const rows = db
      .prepare(`SELECT key, value FROM user_settings WHERE user_id = 10 AND key LIKE 'look.font.%'`)
      .all() as Array<{ key: string; value: string }>;
    expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))).toEqual({
      'look.font.size': '18',
      'look.font.size.mobile': '16',
      'look.font.weight': '500',
      'look.font.smoothing_macos': 'true',
    });
    expect(JSON.parse(theme(101))).toEqual({
      'look.color.bg': '#101010',
      'look.font.family': 'Menlo',
    });
  });

  it('records the version', () => {
    const row = db.prepare(`SELECT value FROM app_meta WHERE key = 'schema_version'`).get() as {
      value: string;
    };
    expect(Number(row.value)).toBeGreaterThanOrEqual(30);
  });

  it('agrees with the registry about what a theme holds now', async () => {
    const { THEMED_KEYS } = await import('../../shared/settingsRegistry.js');
    for (const key of KEYS) expect(THEMED_KEYS).not.toContain(key);
    expect(THEMED_KEYS).toContain('look.font.family');
    expect(THEMED_KEYS).toContain('look.font.base');
  });
});
