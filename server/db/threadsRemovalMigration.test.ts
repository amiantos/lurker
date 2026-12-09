// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

// Integration test for the schema-32 cleanup: the experimental reply
// threads (`chat.threads`) were removed in 2.9.0. The follows table and the
// setting go, and so does the unread counter's tally of hidden replies;
// replies, their roots and every other setting stay. A database that counted
// unread under the old triggers is recounted under the new.
//
// The fixture is the real schema with what an upgrading instance has
// put back: the table, the column the old
// triggers wrote, and the old insert trigger itself.

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-threads-removal-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.DATABASE_PATH = dbPath;

let db: typeof import('./index.js').default;
let bufferId = 0;

beforeAll(async () => {
  const fresh = (await import('./index.js')).default;
  fresh.close();

  const raw = new Database(dbPath);
  raw.prepare(`INSERT INTO users (id, username) VALUES (1, 'alice')`).run();
  raw
    .prepare(
      `INSERT INTO networks (id, user_id, name, host, port, tls, nick) VALUES (1, 1, 'n', 'h', 6697, 1, 'alice')`,
    )
    .run();
  bufferId = Number(
    raw
      .prepare(
        `INSERT INTO buffers (user_id, network_id, target, target_folded, kind) VALUES (1, 1, '#room', '#room', 'channel')`,
      )
      .run().lastInsertRowid,
  );
  const say = raw.prepare(
    `INSERT INTO messages (buffer_id, network_id, target, time, type, nick, text, msgid, reply_msgid, reply_root_msgid)
     VALUES (?, 1, '#room', '2026-12-01T00:00:00.000Z', 'message', 'bob', ?, ?, ?, ?)`,
  );
  say.run(bufferId, 'the question', 'q', null, null);
  say.run(bufferId, 'an answer', 'a', 'q', 'q');

  raw.exec(
    `CREATE TABLE thread_follows (user_id INTEGER NOT NULL, buffer_id INTEGER NOT NULL,
       root_msgid TEXT NOT NULL, read_id INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (user_id, buffer_id, root_msgid))`,
  );
  raw.exec(`CREATE INDEX idx_thread_follows_buffer ON thread_follows(buffer_id)`);
  raw.prepare(`INSERT INTO thread_follows VALUES (1, ?, 'q', 0)`).run(bufferId);
  const setting = raw.prepare(
    `INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (1, ?, ?, datetime('now'))`,
  );
  setting.run('chat.threads', 'true');
  setting.run('look.font.size', '15');

  // As 2.8 left it: the tally column, a stored count, and triggers that
  // name the column (all three, as there: SQLite will not drop a column a
  // trigger names).
  raw.exec(`ALTER TABLE buffers ADD COLUMN unread_replies INTEGER NOT NULL DEFAULT 0`);
  for (const [name, when, row, sign] of [
    ['messages_unread_ai', 'INSERT', 'new', '+'],
    ['messages_unread_ad', 'DELETE', 'old', '-'],
    ['messages_unread_au', 'UPDATE', 'new', '+'],
  ] as const) {
    raw.exec(`DROP TRIGGER ${name}`);
    raw.exec(
      `CREATE TRIGGER ${name} AFTER ${when} ON messages BEGIN
         UPDATE buffers SET unread_count = unread_count ${sign} 1, unread_replies = unread_replies ${sign} 1
          WHERE id = ${row}.buffer_id AND unread_count IS NOT NULL; END`,
    );
  }
  raw.prepare(`UPDATE buffers SET unread_count = 2, unread_replies = 1 WHERE id = ?`).run(bufferId);
  // The version is left where a fresh database put it: this is also what a
  // 2.8 build leaves behind when it is run after a rollback, and the cleanup
  // goes by what is there.
  raw.close();

  vi.resetModules();
  db = (await import('./index.js')).default;
});

afterAll(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('schema 32: reply threads are removed', () => {
  it('drops the follows table and its index', () => {
    const names = (
      db.prepare(`SELECT name FROM sqlite_master WHERE name LIKE '%thread_follows%'`).all() as {
        name: string;
      }[]
    ).map((r) => r.name);
    expect(names).toEqual([]);
  });

  it('removes the setting, and no other', () => {
    const keys = (
      db.prepare(`SELECT key FROM user_settings WHERE user_id = 1 ORDER BY key`).all() as {
        key: string;
      }[]
    ).map((r) => r.key);
    expect(keys).toEqual(['look.font.size']);
  });

  it('keeps replies and their roots', () => {
    const row = db
      .prepare(`SELECT reply_msgid, reply_root_msgid FROM messages WHERE msgid = 'a'`)
      .get();
    expect(row).toEqual({ reply_msgid: 'q', reply_root_msgid: 'q' });
  });

  it('drops the tally column, rebuilds the triggers without it, and drops the old counts', async () => {
    const columns = (db.prepare(`PRAGMA table_info(buffers)`).all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(columns).not.toContain('unread_replies');
    expect(columns).toContain('unread_count');
    const triggers = db
      .prepare(
        `SELECT name, sql FROM sqlite_master WHERE name LIKE 'messages_unread_a_' ORDER BY name`,
      )
      .all() as { name: string; sql: string }[];
    expect(triggers.map((t) => t.name)).toEqual([
      'messages_unread_ad',
      'messages_unread_ai',
      'messages_unread_au',
    ]);
    for (const t of triggers) expect(t.sql).not.toContain('unread_replies');
    expect(
      db.prepare(`SELECT unread_count AS count FROM buffers WHERE id = ?`).get(bufferId),
    ).toEqual({ count: null });

    // Counted again from the rows.
    const { readUnreadCount } = await import('./unreadCounts.js');
    expect(readUnreadCount(bufferId, 0)).toEqual({ count: 2 });
    db.prepare(
      `INSERT INTO messages (buffer_id, network_id, target, time, type, nick, text)
       VALUES (?, 1, '#room', '2026-12-02T00:00:00.000Z', 'message', 'bob', 'more')`,
    ).run(bufferId);
    expect(readUnreadCount(bufferId, 0)).toEqual({ count: 3 });
  });
});
