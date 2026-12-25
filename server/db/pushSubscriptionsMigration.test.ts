// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Runs the #490 push_subscriptions rebuild against a database seeded in the
// pre-migration shape with live rows. setupTestDb only rebuilds an empty table,
// so a wrong column list in the copy would drop user data unnoticed.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import type BetterSqlite3 from 'better-sqlite3';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-pushmig-'));
const dbPath = path.join(tmpDir, 'test.db');

// The migration runs when db/index.js is imported, so the seed must be on disk first.
{
  const seed = new Database(dbPath);
  // Pre-#490 schema copied verbatim, not imported: it must match a deployed
  // database, not the current code.
  seed.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_push_subs_user ON push_subscriptions(user_id);
  `);
  seed.prepare(`INSERT INTO users (id, username) VALUES (1, 'alice'), (2, 'bob')`).run();
  seed
    .prepare(
      `INSERT INTO push_subscriptions
         (id, user_id, endpoint, p256dh, auth, user_agent, enabled, created_at, last_seen_at)
       VALUES
         (10, 1, 'https://push.test/alice', 'kA', 'aA', 'Firefox', 1, '2026-01-01T00:00:00.000Z', '2026-02-02T00:00:00.000Z'),
         (11, 1, 'https://push.test/alice2', 'kA2', 'aA2', NULL, 0, '2026-01-03T00:00:00.000Z', '2026-02-04T00:00:00.000Z'),
         (12, 2, 'https://push.test/bob', 'kB', 'aB', 'Chrome', 1, '2026-01-05T00:00:00.000Z', '2026-02-06T00:00:00.000Z')`,
    )
    .run();
  seed.close();
}

process.env.DATABASE_PATH = dbPath;

let db: BetterSqlite3.Database;
let mod: typeof import('./pushSubscriptions.js');

beforeAll(async () => {
  db = (await import('./index.js')).default;
  mod = await import('./pushSubscriptions.js');
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface ColumnInfo {
  name: string;
  notnull: number;
}

const columns = (): ColumnInfo[] =>
  db.prepare(`PRAGMA table_info(push_subscriptions)`).all() as ColumnInfo[];

describe('push_subscriptions rebuild (#490)', () => {
  it('preserves every existing row, with ids and metadata intact', () => {
    const rows = db.prepare(`SELECT * FROM push_subscriptions ORDER BY id`).all() as Array<
      Record<string, unknown>
    >;
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.id)).toEqual([10, 11, 12]);
    expect(rows[0]).toMatchObject({
      user_id: 1,
      endpoint: 'https://push.test/alice',
      p256dh: 'kA',
      auth: 'aA',
      user_agent: 'Firefox',
      enabled: 1,
      created_at: '2026-01-01T00:00:00.000Z',
      last_seen_at: '2026-02-02T00:00:00.000Z',
    });
    // Catches a copy that defaults enabled and resurrects a disabled subscription.
    expect(rows[1]).toMatchObject({ id: 11, enabled: 0, user_agent: null });
    expect(rows[2]).toMatchObject({ id: 12, user_id: 2, endpoint: 'https://push.test/bob' });
  });

  it('backfills existing rows as webpush', () => {
    const rows = db.prepare(`SELECT transport FROM push_subscriptions`).all() as Array<{
      transport: string;
    }>;
    expect(rows.every((r) => r.transport === 'webpush')).toBe(true);
  });

  it('backfills fail_count rather than leaving it null', () => {
    // fail_count comes from ensureColumn (#441). NULL would keep `fail_count + 1`
    // in recordFailure NULL, so the disable threshold would never trigger.
    const rows = db.prepare(`SELECT fail_count FROM push_subscriptions`).all() as Array<{
      fail_count: number;
    }>;
    expect(rows.every((r) => r.fail_count === 0)).toBe(true);
  });

  it('drops NOT NULL from the Web Push crypto columns', () => {
    const cols = columns();
    expect(cols.find((c) => c.name === 'p256dh')?.notnull).toBe(0);
    expect(cols.find((c) => c.name === 'auth')?.notnull).toBe(0);
    expect(cols.find((c) => c.name === 'user_id')?.notnull).toBe(1);
    expect(cols.find((c) => c.name === 'endpoint')?.notnull).toBe(1);
    expect(cols.find((c) => c.name === 'transport')?.notnull).toBe(1);
  });

  it('recreates the user index the rebuild dropped with the table', () => {
    const idx = db.prepare(`PRAGMA index_list(push_subscriptions)`).all() as Array<{
      name: string;
    }>;
    expect(idx.some((i) => i.name === 'idx_push_subs_user')).toBe(true);
  });

  it('keeps endpoint unique', () => {
    expect(() =>
      db
        .prepare(`INSERT INTO push_subscriptions (user_id, endpoint, transport) VALUES (1, ?, ?)`)
        .run('https://push.test/alice', 'webpush'),
    ).toThrow(/UNIQUE/);
  });

  it('ends with oauth_token_id, so an app’s subscriptions go with its token (#891)', () => {
    // The column is added after the rebuild: added before it, the rebuild's
    // explicit column list would drop it.
    expect(columns().some((c) => c.name === 'oauth_token_id')).toBe(true);
    const appId = Number(
      db
        .prepare(`INSERT INTO oauth_apps (client_id, client_name, redirect_uris) VALUES (?, ?, ?)`)
        .run('migration-app', 'Migration app', '[]').lastInsertRowid,
    );
    const tokenId = Number(
      db
        .prepare(`INSERT INTO oauth_tokens (token_hash, app_id, user_id) VALUES (?, ?, 2)`)
        .run('migration-token-hash', appId).lastInsertRowid,
    );
    mod.upsertSubscription(
      2,
      { transport: 'webpush', endpoint: 'https://push.test/bob-app', p256dh: 'k', auth: 'a' },
      tokenId,
    );
    expect(mod.getByEndpoint('https://push.test/bob-app')).not.toBeNull();
    db.prepare(`DELETE FROM oauth_tokens WHERE id = ?`).run(tokenId);
    expect(mod.getByEndpoint('https://push.test/bob-app')).toBeNull();
    expect(mod.getByEndpoint('https://push.test/bob')).not.toBeNull();
  });

  it('accepts a native subscription with no keys — the point of the rebuild', () => {
    const out = mod.upsertSubscription(1, {
      transport: 'apns',
      endpoint: 'apns-device-token-abc',
      userAgent: 'Lurker/1.0 (iPhone)',
    });
    expect(out.ok).toBe(true);
    const sub = mod.getByEndpoint('apns-device-token-abc');
    expect(sub).toMatchObject({ transport: 'apns', p256dh: null, auth: null, user_id: 1 });
  });

  it('still refuses to hand a webpush endpoint to another user', () => {
    const out = mod.upsertSubscription(2, {
      transport: 'webpush',
      endpoint: 'https://push.test/alice',
      p256dh: 'stolen',
      auth: 'stolen',
    });
    expect(out).toEqual({ ok: false, error: 'endpoint_owned_by_other_user' });
    expect(mod.getByEndpoint('https://push.test/alice')?.user_id).toBe(1);
  });

  it('rebinds a native device token to whoever signed in last', () => {
    // One app install has one signed-in user, so the same token under a new user
    // means the phone changed hands. Refusing would strand the new user.
    mod.upsertSubscription(1, { transport: 'apns', endpoint: 'apns-shared-phone' });
    const out = mod.upsertSubscription(2, { transport: 'apns', endpoint: 'apns-shared-phone' });
    expect(out.ok).toBe(true);
    expect(mod.getByEndpoint('apns-shared-phone')?.user_id).toBe(2);
    expect(mod.listEnabledForUser(1).some((s) => s.endpoint === 'apns-shared-phone')).toBe(false);
    expect(mod.listEnabledForUser(2).some((s) => s.endpoint === 'apns-shared-phone')).toBe(true);
  });

  it('re-enables and clears the failure streak when a device re-registers', () => {
    mod.upsertSubscription(1, { transport: 'fcm', endpoint: 'fcm-token-1' });
    const sub = mod.getByEndpoint('fcm-token-1')!;
    mod.recordFailure(sub.id);
    mod.recordFailure(sub.id);
    mod.disableSubscription(sub.id);
    expect(mod.getByEndpoint('fcm-token-1')?.enabled).toBe(false);

    mod.upsertSubscription(1, { transport: 'fcm', endpoint: 'fcm-token-1' });
    expect(mod.getByEndpoint('fcm-token-1')).toMatchObject({ enabled: true, fail_count: 0 });
  });
});
