// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

// Integration test for the schemaVersion-31 block: RPE2E was removed in 2.9.0
// and its seven keyring tables are dropped. What it decrypted stays: those are
// ordinary message rows, flagged `e2e` in their `extra`.
//
// The fixture is the real schema with schema_version wound back to 30 and the
// tables put back as an upgrading instance has them, one with a row in it.

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-rpe2e-removal-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.DATABASE_PATH = dbPath;

const TABLES = [
  'e2e_identity',
  'e2e_peers',
  'e2e_incoming_sessions',
  'e2e_outgoing_sessions',
  'e2e_channel_config',
  'e2e_autotrust',
  'e2e_outgoing_recipients',
];

let db: typeof import('./index.js').default;
let freshNames: string[] = [];

const tableNames = (conn: { prepare: (sql: string) => { all: () => unknown[] } }) =>
  (
    conn.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'index')`).all() as Array<{
      name: string;
    }>
  ).map((r) => r.name);

beforeAll(async () => {
  const fresh = (await import('./index.js')).default;
  freshNames = tableNames(fresh);
  fresh.close();

  const raw = new Database(dbPath);
  raw.prepare(`INSERT INTO users (id, username) VALUES (1, 'alice')`).run();
  raw
    .prepare(
      `INSERT INTO networks (id, user_id, name, host, port, tls, nick) VALUES (1, 1, 'n', 'h', 6697, 1, 'alice')`,
    )
    .run();
  const buffer = raw
    .prepare(
      `INSERT INTO buffers (user_id, network_id, target, target_folded, kind) VALUES (1, 1, '#room', '#room', 'channel')`,
    )
    .run().lastInsertRowid;
  raw
    .prepare(
      `INSERT INTO messages (buffer_id, network_id, target, time, type, nick, text, extra)
       VALUES (?, 1, '#room', '2026-12-01T00:00:00.000Z', 'message', 'bob', 'it was secret', ?)`,
    )
    .run(buffer, JSON.stringify({ e2e: true }));
  // The shapes don't matter to a DROP; that the tables hold data does.
  raw
    .prepare(
      `INSERT INTO buffers (user_id, network_id, target, target_folded, kind) VALUES (1, 1, '#plain', '#plain', 'channel')`,
    )
    .run();
  // rfc1459 folds `[` to `{`: the buffer's fold is not SQLite's NOCASE.
  raw.prepare(`UPDATE networks SET casemapping = 'rfc1459' WHERE id = 1`).run();
  raw
    .prepare(
      `INSERT INTO buffers (user_id, network_id, target, target_folded, kind) VALUES (1, 1, '#brackets{', '#brackets{', 'channel')`,
    )
    .run();
  for (const table of TABLES) {
    if (table === 'e2e_channel_config') continue;
    raw.exec(
      `CREATE TABLE ${table} (user_id INTEGER NOT NULL, network_id INTEGER, channel TEXT, body TEXT)`,
    );
    raw
      .prepare(
        `INSERT INTO ${table} (user_id, network_id, channel, body) VALUES (1, 1, '#room', 'x')`,
      )
      .run();
  }
  // On for #room (spelled as it was typed), off for #plain.
  raw.exec(
    `CREATE TABLE e2e_channel_config (user_id INTEGER NOT NULL, network_id INTEGER NOT NULL,
       channel TEXT NOT NULL COLLATE NOCASE, enabled INTEGER NOT NULL DEFAULT 0, mode TEXT NOT NULL DEFAULT 'normal')`,
  );
  raw.exec(
    `INSERT INTO e2e_channel_config (user_id, network_id, channel, enabled) VALUES (1, 1, '#ROOM', 1), (1, 1, '#plain', 0), (1, 1, '#gone', 1), (1, 1, '#Brackets[', 1)`,
  );
  raw.exec(
    `CREATE INDEX idx_e2e_incoming_channel ON e2e_incoming_sessions(user_id, network_id, channel)`,
  );
  raw.prepare(`UPDATE app_meta SET value = '30' WHERE key = 'schema_version'`).run();
  raw.close();

  vi.resetModules();
  db = (await import('./index.js')).default;
});

afterAll(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('schema 31: the RPE2E keyring is dropped', () => {
  it('a fresh database never has the tables', () => {
    expect(freshNames.length).toBeGreaterThan(0);
    expect(freshNames.filter((n) => n.includes('e2e'))).toEqual([]);
  });

  it('drops all seven tables and their indexes', () => {
    expect(tableNames(db).filter((n) => n.includes('e2e'))).toEqual([]);
  });

  it('says so, once, in each channel it was on for and holds a buffer of', () => {
    const said = db
      .prepare(`SELECT target, text FROM messages WHERE type = 'error' ORDER BY id`)
      .all() as Array<{ target: string; text: string }>;
    expect(said.map((r) => r.target).sort()).toEqual(['#brackets{', '#room']);
    expect(said[0]!.text).toContain('no longer encrypted');
    expect(said[0]!.text).toContain('/setkey');
  });

  it('keeps the lines it had decrypted', () => {
    const row = db.prepare(`SELECT text, extra FROM messages WHERE type = 'message'`).get() as {
      text: string;
      extra: string;
    };
    expect(row.text).toBe('it was secret');
    expect(JSON.parse(row.extra)).toEqual({ e2e: true });
  });

  it('records the new schema version', () => {
    const row = db.prepare(`SELECT value FROM app_meta WHERE key = 'schema_version'`).get() as {
      value: string;
    };
    expect(Number(row.value)).toBeGreaterThanOrEqual(31);
  });
});
