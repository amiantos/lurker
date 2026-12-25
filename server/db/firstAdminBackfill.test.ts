// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Set before any db import. A node cell has no operator-admin, so promoting
// the first user on restart would make a tenant an admin.
process.env.LURKER_EDITION = 'node';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-firstadmin-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

// Seeded before importing ./index.js so the module-load migration and
// backfillFirstAdmin() see pre-existing rows, as on a cell restart.
{
  const seed = new Database(process.env.DATABASE_PATH);
  seed.exec(
    `CREATE TABLE users (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       username TEXT UNIQUE NOT NULL,
       created_at TEXT NOT NULL DEFAULT (datetime('now'))
     )`,
  );
  const insert = seed.prepare('INSERT INTO users (username) VALUES (?)');
  insert.run('tenant-a');
  insert.run('tenant-b');
  seed.close();
}

let index: typeof import('./index.js');
let users: typeof import('./users.js');

beforeAll(async () => {
  index = await import('./index.js');
  users = await import('./users.js');
});

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('backfillFirstAdmin in node edition', () => {
  it('does not promote a pre-existing tenant on startup (the cell-restart path)', () => {
    expect(users.countAdmins()).toBe(0);
    expect(users.listUsers().every((u) => u.role === 'user')).toBe(true);

    index.backfillFirstAdmin();
    expect(users.countAdmins()).toBe(0);
  });
});
