// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

// #1620 added `source` to user_relay_bots. A fresh DB gets it from the base
// DDL, so this puts the table back into its earlier shape (see
// inviteRevivalMigration.test.ts for why the fixture is built by downgrading a
// real schema) and boots again: the column arrives, and a mark that predates it
// reads as having no source.

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-relaysrc-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.DATABASE_PATH = dbPath;

let db: typeof import('./index.js').default;
let relayBots: typeof import('./relayBots.js');

beforeAll(async () => {
  const fresh = (await import('./index.js')).default;
  fresh.close();

  const raw = new Database(dbPath);
  raw.pragma('foreign_keys = OFF');
  raw.exec(`
    DROP TABLE user_relay_bots;
    CREATE TABLE user_relay_bots (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      nick TEXT NOT NULL COLLATE NOCASE,
      pattern TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (user_id, network_id, nick),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_user_relay_bots_user_net
      ON user_relay_bots(user_id, network_id);
    INSERT INTO user_relay_bots (user_id, network_id, nick, pattern)
      VALUES (1, 1, 'OldBot', '<{nick}> {message}');
  `);
  raw.close();

  vi.resetModules();
  db = (await import('./index.js')).default;
  relayBots = await import('./relayBots.js');
});

afterAll(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('user_relay_bots.source (#1620)', () => {
  it('adds the column to a table that predates it', () => {
    const cols = db.prepare(`PRAGMA table_info(user_relay_bots)`).all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain('source');
  });

  it('reads an earlier mark as having no source, pattern intact', () => {
    expect(relayBots.getRelayBot({ userId: 1, networkId: 1, nick: 'oldbot' })).toEqual({
      nick: 'OldBot',
      pattern: '<{nick}> {message}',
      source: '',
      continuationBytes: 0,
    });
  });
});
