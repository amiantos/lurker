// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import db from './index.js';
import { DATABASE_FILE } from './schema/connection.js';

// Another process holding the write lock: Litestream around a checkpoint, or
// the other server of a takeover.
let other: Database.Database;
let budget: number;

beforeAll(() => {
  db.exec('CREATE TABLE tx_default_probe (id INTEGER PRIMARY KEY, v TEXT)');
  other = new Database(DATABASE_FILE);
  budget = db.pragma('busy_timeout', { simple: true }) as number;
  db.pragma('busy_timeout = 150');
});
afterAll(() => {
  other.close();
  db.pragma(`busy_timeout = ${budget}`);
  db.exec('DROP TABLE tx_default_probe');
});

function underForeignWriteLock(fn: () => void): { code: string | undefined; ms: number } {
  other.exec('BEGIN IMMEDIATE');
  const started = Date.now();
  let code: string | undefined;
  try {
    fn();
  } catch (err) {
    code = (err as { code?: string }).code;
  } finally {
    other.exec('ROLLBACK');
  }
  return { code, ms: Date.now() - started };
}

describe('db.transaction', () => {
  const read = () => db.prepare('SELECT v FROM tx_default_probe WHERE id = 1').get();
  const write = () => db.prepare('INSERT INTO tx_default_probe (v) VALUES (?)').run('x');
  const readThenWrite = db.transaction(() => {
    read();
    write();
  });

  it('waits out the lock budget when it reads before it writes', () => {
    const { code, ms } = underForeignWriteLock(() => readThenWrite());
    expect(code).toBe('SQLITE_BUSY');
    expect(ms).toBeGreaterThanOrEqual(100);
  });

  // The failure the default exists for, so the test above cannot pass by luck.
  it('fails at once under an explicit deferred BEGIN', () => {
    const { code, ms } = underForeignWriteLock(() => readThenWrite.deferred());
    expect(code).toBe('SQLITE_BUSY');
    expect(ms).toBeLessThan(100);
  });

  it('commits, returns the value and passes arguments', () => {
    const add = db.transaction((v: string) => {
      read();
      return db.prepare('INSERT INTO tx_default_probe (v) VALUES (?)').run(v).changes;
    });
    expect(add('y')).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM tx_default_probe WHERE v = 'y'").get()).toEqual({
      n: 1,
    });
  });

  it('nests as a savepoint and rolls back on a throw', () => {
    const inner = db.transaction(() => {
      write();
      throw new Error('inner');
    });
    const outer = db.transaction(() => {
      db.prepare('INSERT INTO tx_default_probe (v) VALUES (?)').run('outer');
      try {
        inner();
      } catch {
        // the savepoint is gone, the outer row stays
      }
    });
    const before = db.prepare("SELECT COUNT(*) AS n FROM tx_default_probe WHERE v = 'x'").get();
    outer();
    expect(db.prepare("SELECT COUNT(*) AS n FROM tx_default_probe WHERE v = 'x'").get()).toEqual(
      before,
    );
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM tx_default_probe WHERE v = 'outer'").get(),
    ).toEqual({ n: 1 });
  });
});

// A call that finds its row has nothing to write, so it must not wait on the
// write lock the transaction takes.
describe('reads that usually write nothing', () => {
  it('ensureOpen and ensureExists return an existing buffer under a foreign write lock', async () => {
    const { createUser } = await import('./users.js');
    const { ensureOpen, ensureExists } = await import('./buffers.js');
    const user = createUser('txdefault');
    const made = ensureOpen(user.id, null, 'someone');
    expect(made.created).toBe(true);
    let open: ReturnType<typeof ensureOpen> | undefined;
    let exists: ReturnType<typeof ensureExists> | undefined;
    const { code, ms } = underForeignWriteLock(() => {
      open = ensureOpen(user.id, null, 'someone');
      exists = ensureExists(user.id, null, 'someone');
    });
    expect(code).toBeUndefined();
    expect(ms).toBeLessThan(100);
    expect(open).toEqual({ record: made.record, created: false, reopened: false });
    expect(exists).toEqual({ record: made.record, created: false });
  });
});
