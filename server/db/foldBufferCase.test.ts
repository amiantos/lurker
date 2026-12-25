// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type DatabaseType from 'better-sqlite3';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-foldcase-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

let db: DatabaseType.Database;
let createUser: typeof import('./users.js').createUser;
let createNetwork: typeof import('./networks.js').createNetwork;
let insertMessage: typeof import('./messages.js').insertMessage;
let setReadState: typeof import('./bufferReads.js').setReadState;
let foldBufferCase: typeof import('./foldBufferCase.js').foldBufferCase;
let userId: number;

const T = '2026-06-01T00:00:00.000Z';

beforeAll(async () => {
  db = (await import('./index.js')).default;
  ({ createUser } = await import('./users.js'));
  ({ createNetwork } = await import('./networks.js'));
  ({ insertMessage } = await import('./messages.js'));
  ({ setReadState } = await import('./bufferReads.js'));
  ({ foldBufferCase } = await import('./foldBufferCase.js'));
  // The fold only runs against pre-registry DBs (the v9 migration block, or the
  // operator script pinned to v9 by FOLD_VALIDATED_SCHEMA_VERSION), where the
  // legacy channels/closed_buffers tables exist. The live schema does not create them.
  db.exec(`
    CREATE TABLE IF NOT EXISTS channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      network_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      joined INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      key TEXT,
      UNIQUE (network_id, name)
    );
    CREATE TABLE IF NOT EXISTS closed_buffers (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      target TEXT NOT NULL,
      closed_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, network_id, target)
    );
  `);
  userId = createUser('fold-alice').id;
});

function upsertChannel(networkId: number, name: string, joined: boolean, key?: string): void {
  db.prepare(
    `INSERT INTO channels (network_id, name, joined, key) VALUES (?, ?, ?, ?)
     ON CONFLICT (network_id, name) DO UPDATE SET joined = excluded.joined,
       key = COALESCE(excluded.key, channels.key)`,
  ).run(networkId, name, joined ? 1 : 0, key ?? null);
}
function listChannels(networkId: number): Array<{ name: string; key: string | null }> {
  return db
    .prepare(`SELECT name, key FROM channels WHERE network_id = ? ORDER BY name`)
    .all(networkId) as Array<{ name: string; key: string | null }>;
}

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function freshNetwork(): number {
  return createNetwork(userId, { name: 'libera', host: 'h', port: 6697, tls: true, nick: 'a' })!.id;
}
function seed(networkId: number, target: string, count: number) {
  for (let i = 0; i < count; i++)
    insertMessage({ networkId, target, time: T, type: 'message', nick: 'x', text: 'hi' });
}
function targetCounts(networkId: number): Record<string, number> {
  const rows = db
    .prepare(`SELECT target, COUNT(*) AS n FROM messages WHERE network_id = ? GROUP BY target`)
    .all(networkId) as { target: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.target, r.n]));
}

describe('foldBufferCase', () => {
  it('dry run reports forks without mutating', () => {
    const net = freshNetwork();
    seed(net, '#CoolChan', 3);
    seed(net, '#coolchan', 1);
    seed(net, 'Bob', 2);
    seed(net, 'bob', 1);

    const report = foldBufferCase(db, { scope: 'all', dryRun: true });

    expect(report.applied).toBe(false);
    expect(report.rowsAffected.messages).toBeGreaterThan(0);
    const chan = report.forks.find((f) => f.networkId === net && f.lkey === '#coolchan');
    const dm = report.forks.find((f) => f.networkId === net && f.lkey === 'bob');
    expect(chan?.canonical).toBe('#CoolChan');
    expect(dm?.canonical).toBe('Bob');
    expect(targetCounts(net)).toEqual({ '#CoolChan': 3, '#coolchan': 1, Bob: 2, bob: 1 });
  });

  it('folds channel and DM forks to the most-messages casing', () => {
    const net = freshNetwork();
    seed(net, '#CoolChan', 3);
    seed(net, '#coolchan', 1);
    seed(net, 'Bob', 2);
    seed(net, 'bob', 1);

    foldBufferCase(db, { scope: 'all' });

    expect(targetCounts(net)).toEqual({ '#CoolChan': 4, Bob: 3 });
  });

  it('preserves a +k channel key when folding a case-forked channel', () => {
    const net = freshNetwork();
    // The stray '#secret' row holds the key; the merge must move it onto the
    // canonical row before the stray row is deleted.
    seed(net, '#Secret', 3);
    seed(net, '#secret', 1);
    upsertChannel(net, '#Secret', true);
    upsertChannel(net, '#secret', true, 'strays-key');

    foldBufferCase(db, { scope: 'all' });

    const chans = listChannels(net);
    expect(chans.map((c) => c.name)).toEqual(['#Secret']);
    expect(chans[0].key).toBe('strays-key');
  });

  it('channels-only scope leaves DM forks untouched', () => {
    const net = freshNetwork();
    seed(net, '#CoolChan', 2);
    seed(net, '#coolchan', 1);
    seed(net, 'Bob', 2);
    seed(net, 'bob', 1);

    foldBufferCase(db, { scope: 'channels' });

    expect(targetCounts(net)).toEqual({ '#CoolChan': 3, Bob: 2, bob: 1 });
  });

  it('skips buffer_reads, where a case fork is unrepresentable (buffer_id key)', () => {
    // Both casings resolve to one buffer at write time; the fold's buffer_reads
    // section is shape-gated off.
    const net = freshNetwork();
    seed(net, '#Chan', 2);
    seed(net, '#chan', 1);
    setReadState(userId, net, '#Chan', 5);
    setReadState(userId, net, '#chan', 10); // same buffer, clamps to MAX

    foldBufferCase(db, { scope: 'all' }); // must not error on the id-keyed table

    const reads = db
      .prepare(
        `SELECT b.target AS target, r.last_read_message_id AS lr
         FROM buffer_reads r JOIN buffers b ON b.id = r.buffer_id
         WHERE b.network_id = ?`,
      )
      .all(net) as { target: string; lr: number }[];
    expect(reads).toHaveLength(1);
    expect(reads[0].target).toBe('#Chan');
    expect(reads[0].lr).toBe(10);
  });

  it('still folds with report:false (the migration path), returning an empty report', () => {
    const net = freshNetwork();
    seed(net, '#CoolChan', 3);
    seed(net, '#coolchan', 1);
    seed(net, 'Bob', 2);
    seed(net, 'bob', 1);

    const report = foldBufferCase(db, { scope: 'all', report: false });

    expect(targetCounts(net)).toEqual({ '#CoolChan': 4, Bob: 3 });
    expect(report.forks).toEqual([]);
    expect(report.rowsAffected).toEqual({});
  });

  it('is a no-op on an unforked database (idempotent)', () => {
    const net = freshNetwork();
    seed(net, '#solo', 3);
    seed(net, 'Carol', 2);

    const report = foldBufferCase(db, { scope: 'all' });

    expect(report.forks).toHaveLength(0);
    expect(report.rowsAffected.messages).toBe(0);
    expect(targetCounts(net)).toEqual({ '#solo': 3, Carol: 2 });
  });
});
