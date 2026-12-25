// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Real database and real directory: the index and the bytes live in two places,
// so mocking either half tests neither.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { setupTestDb } from '../../test-utils/testApp.js';

// Delegates to the real module until `dbThrows` is set. Patching `db.prepare`
// does nothing: the statements are prepared at module scope.
let dbThrows = false;
vi.mock('../../db/previewCache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/previewCache.js')>();
  const boom = () => {
    throw new Error('SQLITE_BUSY: database is locked');
  };
  return {
    ...actual,
    lookupCached: (key: string) => (dbThrows ? boom() : actual.lookupCached(key)),
    recordCached: (entry: Parameters<typeof actual.recordCached>[0]) =>
      dbThrows ? boom() : actual.recordCached(entry),
    cachedBytes: (backend: string) => (dbThrows ? boom() : actual.cachedBytes(backend)),
  };
});

const ctx = setupTestDb('preview-cache');
const CACHE_DIR = path.join(ctx.tmpDir, 'preview-cache');

let mod: typeof import('./index.js');
let dbmod: typeof import('../../db/previewCache.js');

beforeAll(async () => {
  process.env.LURKER_PREVIEW_CACHE_MODE = 'local';
  process.env.LURKER_PREVIEW_CACHE_DIR = CACHE_DIR;
  // Two 1 KB objects fit; the third forces an eviction.
  process.env.LURKER_PREVIEW_CACHE_MAX_BYTES = '2048';
  await import('../../db/index.js');
  dbmod = await import('../../db/previewCache.js');
  mod = await import('./index.js');
});

afterAll(() => {
  delete process.env.LURKER_PREVIEW_CACHE_MODE;
  delete process.env.LURKER_PREVIEW_CACHE_DIR;
  delete process.env.LURKER_PREVIEW_CACHE_MAX_BYTES;
  ctx.cleanup();
});

beforeEach(async () => {
  const { default: db } = await import('../../db/index.js');
  db.prepare('DELETE FROM preview_cache').run();
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  mod.resetCacheConfigForTests();
});

/**
 * `n` bytes behind a real PNG signature: the store path sniffs the content and
 * refuses a non-image whatever the Content-Type says.
 */
const bytes = (n: number, fill = 0x61) => {
  const buf = Buffer.alloc(n, fill);
  PNG_SIGNATURE.copy(buf, 0, 0, Math.min(PNG_SIGNATURE.length, n));
  return buf;
};
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('preview byte cache — local', () => {
  it('stores bytes and gives them back verbatim', async () => {
    const body = bytes(1024, 0x7f);
    expect(await mod.store('a'.repeat(64), body, 'image/png')).toBe(true);

    const hit = await mod.lookup('a'.repeat(64));
    expect(hit?.kind).toBe('buffer');
    if (hit?.kind !== 'buffer') throw new Error('unreachable');
    // Byte equality, not length: the right number of wrong bytes must fail.
    expect(hit.body.equals(body)).toBe(true);
    expect(hit.contentType).toBe('image/png');
  });

  it('shards the directory instead of piling everything in one', async () => {
    const { objectPath } = await import('./local.js');
    const cfg = mod.cacheConfig();
    if (cfg.mode !== 'local') throw new Error('unreachable');
    const key = 'ab' + 'c'.repeat(62);
    expect(path.dirname(objectPath(cfg, key))).toBe(path.join(CACHE_DIR, 'ab'));
  });

  it('MISSES when the index says yes but the bytes are gone, and repairs itself', async () => {
    // Row and file live in different places: a wiped volume, a restored backup or
    // a manual `rm` leaves rows that claim a hit, and nothing else revisits them.
    const key = 'd'.repeat(64);
    await mod.store(key, bytes(512), 'image/gif');
    expect(dbmod.countCached()).toBe(1);

    fs.rmSync(CACHE_DIR, { recursive: true, force: true });

    expect(await mod.lookup(key)).toBeNull();
    expect(dbmod.countCached()).toBe(0);
  });

  it('evicts the coldest entry once the ceiling is passed', async () => {
    await mod.store('1'.repeat(64), bytes(1024), 'image/png');
    await mod.store('2'.repeat(64), bytes(1024), 'image/png');
    expect(dbmod.cachedBytes('local')).toBe(2048);

    await mod.store('3'.repeat(64), bytes(1024), 'image/png');

    // Exactly two: catches the eviction loop's `<=` becoming `<`, which
    // over-evicts by one.
    expect(dbmod.countCached()).toBe(2);
    expect(dbmod.cachedBytes('local')).toBe(2048);
    // No named victim: `last_access` has one-second resolution, so which of the
    // first two is coldest is a tie decided by SQLite.
    expect(await mod.lookup('3'.repeat(64))).not.toBeNull();
  });

  it('refuses an object bigger than the whole ceiling, without wiping the cache', async () => {
    // Eviction can never reach the ceiling for such an object, so without the
    // refusal it discards up to a full batch of live entries and stores the
    // object anyway.
    await mod.store('1'.repeat(64), bytes(1024), 'image/png');
    expect(dbmod.countCached()).toBe(1);

    expect(await mod.store('9'.repeat(64), bytes(4096), 'image/png')).toBe(false);

    expect(dbmod.countCached()).toBe(1);
    expect(await mod.lookup('1'.repeat(64))).not.toBeNull();
  });

  it('settles rather than hanging when the write stream errors', async () => {
    // ENOTDIR at open: the shard directory is replaced by a file, which fails the
    // same way on every platform. Does not distinguish `handle.end(cb)` from
    // waiting on `close`: the callback fires for every errno reachable here.
    const key = 'c'.repeat(64);
    const cfg = mod.cacheConfig();
    if (cfg.mode !== 'local') throw new Error('unreachable');
    const shard = path.dirname(mod.objectPath(cfg, key));
    fs.mkdirSync(cfg.dir, { recursive: true });
    fs.writeFileSync(shard, 'not a directory');

    try {
      // The timeout is the assertion: a store that never settles yields 'HUNG'.
      const settled = await Promise.race([
        mod.store(key, bytes(64), 'image/png'),
        new Promise<'HUNG'>((r) => setTimeout(() => r('HUNG'), 3000)),
      ]);
      expect(settled).toBe(false);
      expect(dbmod.countCached()).toBe(0);
    } finally {
      fs.rmSync(shard, { force: true });
    }
  });

  it('stores timestamps as ISO-8601 with Z, which is what Date.parse needs', async () => {
    // `datetime('now')` yields "YYYY-MM-DD HH:MM:SS", which V8 parses as local
    // time. The age test below cannot catch that: it backdates further than any
    // timezone offset.
    const key = '5'.repeat(64);
    await mod.store(key, bytes(32), 'image/png');
    const { default: db } = await import('../../db/index.js');
    const row = db
      .prepare<[string], { created_at: string; last_access: string }>(
        'SELECT created_at, last_access FROM preview_cache WHERE cache_key = ?',
      )
      .get(key);
    const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    expect(row?.created_at).toMatch(ISO_Z);
    expect(row?.last_access).toMatch(ISO_Z);
    expect(Math.abs(Date.now() - Date.parse(row!.created_at))).toBeLessThan(60_000);
  });

  it('stops serving an entry once it is past the age bound', async () => {
    // Eviction is by pressure, so without an age bound a changed image at a stable
    // address (an avatar, a `latest.png`) is served indefinitely. The bound is
    // MAX_AGE_MS, not the metadata TTL.
    const key = '7'.repeat(64);
    await mod.store(key, bytes(64), 'image/png');
    expect(await mod.lookup(key)).not.toBeNull();

    const { default: db } = await import('../../db/index.js');
    db.prepare(`UPDATE preview_cache SET created_at = datetime('now', '-30 days')`).run();

    expect(await mod.lookup(key)).toBeNull();
    expect(dbmod.countCached()).toBe(0);
    const cfg = mod.cacheConfig();
    if (cfg.mode !== 'local') throw new Error('unreachable');
    expect(fs.existsSync(mod.objectPath(cfg, key))).toBe(false);
  });

  it('keeps the index row when a read fails for a reason other than ENOENT', async () => {
    // A transient EMFILE or an EACCES must not drop the row: the object is still on
    // disk and would be orphaned. EISDIR rather than chmod: a permissions test
    // passes vacuously when the suite runs as root.
    const key = '8'.repeat(64);
    await mod.store(key, bytes(128), 'image/png');
    const cfg = mod.cacheConfig();
    if (cfg.mode !== 'local') throw new Error('unreachable');
    const at = mod.objectPath(cfg, key);
    fs.rmSync(at);
    fs.mkdirSync(at);

    expect(await mod.lookup(key)).toBeNull();
    expect(dbmod.countCached()).toBe(1);

    fs.rmdirSync(at);
  });

  it('leaves no file behind for an entry it evicted', async () => {
    for (const n of ['1', '2', '3', '4']) await mod.store(n.repeat(64), bytes(1024), 'image/png');
    const onDisk: string[] = [];
    for (const shard of fs.readdirSync(CACHE_DIR)) {
      for (const f of fs.readdirSync(path.join(CACHE_DIR, shard))) onDisk.push(f);
    }
    // Unlinking after forgetting the row would leak a file nothing can find.
    expect(onDisk.length).toBe(dbmod.countCached());
    expect(onDisk.some((f) => f.endsWith('.tmp'))).toBe(false);
  });

  it('forgets, not just skips, a row left by another backend', async () => {
    // A row merely skipped stays unreachable and uncounted, so its bytes are never
    // reclaimed.
    const key = 'e'.repeat(64);
    await mod.store(key, bytes(64), 'image/png');
    dbmod.recordCached({ key, backend: 'somewhere-else', contentType: 'image/png', size: 64 });
    expect(await mod.lookup(key)).toBeNull();
    expect(dbmod.countCached()).toBe(0);
  });

  it('MISSES a file that is present but the wrong size, and clears it out', async () => {
    // The writer does not fsync before renaming, so a crash can leave a short file
    // under a row claiming the full length. `readFile` succeeds, and a zero-length
    // Buffer is truthy, so a presence check misses it.
    const key = 'f'.repeat(64);
    await mod.store(key, bytes(1024), 'image/png');
    const cfg = mod.cacheConfig();
    if (cfg.mode !== 'local') throw new Error('unreachable');
    fs.writeFileSync(mod.objectPath(cfg, key), Buffer.alloc(10));

    expect(await mod.lookup(key)).toBeNull();
    expect(dbmod.countCached()).toBe(0);
    expect(fs.existsSync(mod.objectPath(cfg, key))).toBe(false);
  });

  it('never throws out of lookup or store, whatever the database does', async () => {
    // `lookupCached` takes a WAL write lock for its `last_access` touch, even when
    // it matches zero rows, so SQLITE_BUSY can be thrown from a plain lookup.
    dbThrows = true;
    try {
      await expect(mod.lookup('a'.repeat(64))).resolves.toBeNull();
      await expect(mod.store('b'.repeat(64), bytes(16), 'image/png')).resolves.toBe(false);
    } finally {
      dbThrows = false;
    }
  });
});

describe('preview byte cache — what is worth caching', () => {
  it('takes whole images and refuses everything else', () => {
    expect(mod.cacheable('image/png', false)).toBe(true);
    expect(mod.cacheable('image/webp', false)).toBe(true);
    // Video and audio are read by range, so a cached copy would have to answer
    // partial reads.
    expect(mod.cacheable('video/mp4', false)).toBe(false);
    expect(mod.cacheable('audio/mpeg', false)).toBe(false);
    expect(mod.cacheable('text/html', false)).toBe(false);
    expect(mod.cacheable(undefined, false)).toBe(false);
    // A range request must not get the whole object.
    expect(mod.cacheable('image/png', true)).toBe(false);
  });

  it('is off, and answers nothing, when the mode is off', async () => {
    process.env.LURKER_PREVIEW_CACHE_MODE = 'off';
    mod.resetCacheConfigForTests();
    try {
      expect(mod.cacheEnabled()).toBe(false);
      expect(mod.cacheable('image/png', false)).toBe(false);
      expect(await mod.store('f'.repeat(64), bytes(16), 'image/png')).toBe(false);
      expect(await mod.lookup('f'.repeat(64))).toBeNull();
    } finally {
      process.env.LURKER_PREVIEW_CACHE_MODE = 'local';
      mod.resetCacheConfigForTests();
    }
  });
});
