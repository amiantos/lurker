// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

// `used_by_user_id ... ON DELETE SET NULL` handed a deleted user's spent invite
// back to whoever still had the link (#590).
//
// The fixture is the real schema with only invite_tokens downgraded and
// schema_version wound back to 19. A hand-written v19 DB cannot work: other
// tables reach their current shape through version-gated rebuilds that pinning
// an old version would skip.

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-invmig-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.DATABASE_PATH = dbPath;

let db: typeof import('./index.js').default;
let invites: typeof import('./invites.js');

interface FkRow {
  from: string;
  on_delete: string;
}

beforeAll(async () => {
  const fresh = (await import('./index.js')).default;
  fresh.close();

  const raw = new Database(dbPath);
  raw.pragma('foreign_keys = OFF');
  raw.exec(`
    DROP TABLE invite_tokens;
    CREATE TABLE invite_tokens (
      token TEXT PRIMARY KEY,
      created_by INTEGER NOT NULL,
      expires_at TEXT,
      used_by_user_id INTEGER,
      used_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (used_by_user_id) REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_invite_tokens_unused
      ON invite_tokens(token) WHERE used_by_user_id IS NULL;
    INSERT INTO users (id, username) VALUES (1, 'admin'), (2, 'joined');
    UPDATE app_meta SET value = '19' WHERE key = 'schema_version';

    -- still redeemable: must survive untouched
    INSERT INTO invite_tokens (token, created_by, expires_at)
      VALUES ('tok-pending', 1, NULL);
    -- properly consumed by a user who still exists
    INSERT INTO invite_tokens (token, created_by, used_by_user_id, used_at)
      VALUES ('tok-consumed', 1, 2, '2026-01-01T00:00:00.000Z');
    -- ALREADY RESURRECTED: consumed, then its redeemer was deleted and SET NULL
    -- wiped the only column anyone was reading
    INSERT INTO invite_tokens (token, created_by, used_by_user_id, used_at)
      VALUES ('tok-revived', 1, NULL, '2026-01-02T00:00:00.000Z');
  `);
  raw.close();

  // The second import runs migrate() against the downgraded table.
  vi.resetModules();
  ({ default: db } = await import('./index.js'));
  invites = await import('./invites.js');
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('invite_tokens v20 migration (#590)', () => {
  it('rewrites the redeemer foreign key to CASCADE', () => {
    const fk = (db.prepare(`PRAGMA foreign_key_list(invite_tokens)`).all() as FkRow[]).find(
      (f) => f.from === 'used_by_user_id',
    );
    expect(fk?.on_delete).toBe('CASCADE');
  });

  it('closes an invite the old constraint already resurrected', () => {
    expect(invites.inviteStatus('tok-revived').status).toBe('unknown');
    expect(invites.consumeInvite('tok-revived', 2)).toBe(false);
  });

  it('leaves a genuinely pending invite redeemable', () => {
    expect(invites.inviteStatus('tok-pending').status).toBe('valid');
  });

  it('keeps a consumed invite whose redeemer still exists', () => {
    expect(invites.inviteStatus('tok-consumed').status).toBe('consumed');
    expect(invites.listInvites().find((i) => i.token === 'tok-consumed')?.usedByUsername).toBe(
      'joined',
    );
  });

  it('restores the partial index the rebuild drops', () => {
    const idx = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`)
      .get('idx_invite_tokens_unused');
    expect(idx).toBeTruthy();
  });

  it('bumps schema_version so the rebuild is one-shot', () => {
    const row = db.prepare(`SELECT value FROM app_meta WHERE key = 'schema_version'`).get() as
      | { value: string }
      | undefined;
    expect(parseInt(row!.value, 10)).toBeGreaterThanOrEqual(20);
  });
});
