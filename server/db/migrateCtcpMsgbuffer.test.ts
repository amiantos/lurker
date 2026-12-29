// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-ctcpmsgbuffer-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.DATABASE_PATH = dbPath;

let db: typeof import('./index.js').default;

// user id → [ctcp.msgbuffer, chat.notice_buffer] as saved before the rename.
const before: Record<number, [string | undefined, string | undefined]> = {
  1: ['private', 'private'],
  2: ['system', undefined],
  3: [undefined, 'private'],
  4: ['auto', 'server'],
};

function stored(userId: number, key: string): unknown {
  const row = db
    .prepare(`SELECT value FROM user_settings WHERE user_id = ? AND key = ?`)
    .get(userId, key) as { value: string } | undefined;
  return row === undefined ? undefined : JSON.parse(row.value);
}

beforeAll(async () => {
  const fresh = (await import('./index.js')).default;
  fresh.close();

  // No schema_version is wound back: the drop runs on every boot.
  const raw = new Database(dbPath);
  const user = raw.prepare(`INSERT INTO users (id, username) VALUES (?, ?)`);
  const setting = raw.prepare(
    `INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (?, ?, ?, datetime('now'))`,
  );
  for (const [id, [ctcp, notice]] of Object.entries(before)) {
    user.run(Number(id), `user${id}`);
    if (ctcp) setting.run(Number(id), 'ctcp.msgbuffer', JSON.stringify(ctcp));
    if (notice) setting.run(Number(id), 'chat.notice_buffer', JSON.stringify(notice));
  }
  raw.close();

  vi.resetModules();
  ({ default: db } = await import('./index.js'));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('ctcp.msgbuffer private → auto, the default (#1707)', () => {
  it('drops a saved `private` at boot, and nothing else', () => {
    expect(stored(1, 'ctcp.msgbuffer')).toBeUndefined();
    expect(stored(2, 'ctcp.msgbuffer')).toBe('system');
    expect(stored(3, 'ctcp.msgbuffer')).toBeUndefined();
    expect(stored(4, 'ctcp.msgbuffer')).toBe('auto');
  });

  it('reads as auto for a user who had it saved', async () => {
    const { effectiveSetting } = await import('../services/settingsService.js');
    expect(effectiveSetting(1, 'ctcp.msgbuffer')).toBe('auto');
  });

  // chat.notice_buffer has a `private` of its own, which stays.
  it('leaves the same word under another key', () => {
    expect(stored(1, 'chat.notice_buffer')).toBe('private');
    expect(stored(3, 'chat.notice_buffer')).toBe('private');
    expect(stored(4, 'chat.notice_buffer')).toBe('server');
  });

  it('counts what it dropped, and drops nothing the second time', async () => {
    const { dropCtcpPrivateBuffer } = await import('./migrateCtcpMsgbuffer.js');
    db.prepare(`UPDATE user_settings SET value = ? WHERE key = 'ctcp.msgbuffer'`).run(
      JSON.stringify('private'),
    );
    expect(dropCtcpPrivateBuffer(db)).toBe(2);
    expect(dropCtcpPrivateBuffer(db)).toBe(0);
    expect(stored(2, 'ctcp.msgbuffer')).toBeUndefined();
  });
});
