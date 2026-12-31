// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough, Writable } from 'stream';
import sharp from 'sharp';
import yauzl from 'yauzl';
import type { User } from '../../db/users.js';
import type { Network } from '../../db/networks.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

let db: typeof import('../../db/index.js').default;
let createUser: typeof import('../../db/users.js').createUser;
let createNetwork: typeof import('../../db/networks.js').createNetwork;
let buffers: typeof import('../../db/buffers.js');
let insertMessage: typeof import('../../db/messages.js').insertMessage;
let setUserSetting: typeof import('../../db/settings.js').setUserSetting;
let createRule: typeof import('../../db/highlightRules.js').createRule;
let setNote: typeof import('../../db/nickNotes.js').setNote;
let pinBuffer: typeof import('../../db/pinnedBuffers.js').pinBuffer;
let addRule: typeof import('../../db/ignoredMasks.js').addRule;
let addBookmark: typeof import('../../db/bookmarks.js').addBookmark;
let addReaction: typeof import('../../db/reactions.js').addReaction;
let removeReaction: typeof import('../../db/reactions.js').removeReaction;
function addMask(args: { userId: number; networkId: number; mask: string }) {
  return addRule({
    userId: args.userId,
    networkId: args.networkId,
    rule: {
      mask: args.mask,
      channels: null,
      pattern: null,
      patternKind: 'substr',
      levels: ['ALL'],
      isExcept: false,
      expiresAt: null,
    },
  });
}
let insertUpload: typeof import('../../db/uploadHistory.js').insertUpload;
let buildExportZip: typeof import('./exportService.js').buildExportZip;
let buildExportFilename: typeof import('./exportService.js').buildExportFilename;
let computeExportPreview: typeof import('./exportService.js').computeExportPreview;
let countExportMessages: typeof import('./exportService.js').countExportMessages;
let exportPreviewFor: typeof import('./exportService.js').exportPreviewFor;
let EXPORT_FORMAT_VERSION: typeof import('../../db/exportSchema.js').EXPORT_FORMAT_VERSION;

beforeAll(async () => {
  db = (await import('../../db/index.js')).default;
  ({ createUser } = await import('../../db/users.js'));
  ({ createNetwork } = await import('../../db/networks.js'));
  buffers = await import('../../db/buffers.js');
  ({ insertMessage } = await import('../../db/messages.js'));
  ({ insertUpload } = await import('../../db/uploadHistory.js'));
  ({ setUserSetting } = await import('../../db/settings.js'));
  ({ createRule } = await import('../../db/highlightRules.js'));
  ({ setNote } = await import('../../db/nickNotes.js'));
  ({ pinBuffer } = await import('../../db/pinnedBuffers.js'));
  ({ addRule } = await import('../../db/ignoredMasks.js'));
  ({ addBookmark } = await import('../../db/bookmarks.js'));
  ({ addReaction, removeReaction } = await import('../../db/reactions.js'));
  ({
    buildExportZip,
    buildExportFilename,
    computeExportPreview,
    countExportMessages,
    exportPreviewFor,
  } = await import('./exportService.js'));
  ({ EXPORT_FORMAT_VERSION } = await import('../../db/exportSchema.js'));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function readZipToMap(buffer: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      const out = new Map<string, Buffer>();
      zip.readEntry();
      zip.on('error', reject);
      zip.on('entry', (entry) => {
        if (entry.fileName.endsWith('/')) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (e2, stream) => {
          if (e2) return reject(e2);
          const chunks: Buffer[] = [];
          stream.on('data', (c: Buffer) => chunks.push(c));
          stream.on('end', () => {
            out.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
          stream.on('error', reject);
        });
      });
      zip.on('end', () => resolve(out));
    });
  });
}

async function runExport(userId: number, opts: { includeMessages: boolean }): Promise<Buffer> {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (c: Buffer) => chunks.push(c));
  await buildExportZip(db, userId, opts, sink);
  return Buffer.concat(chunks);
}

describe('buildExportZip', () => {
  let alice: User;
  let aliceNetA: Network;
  let aliceMsg1: { id: number | bigint; alt: boolean };

  beforeAll(async () => {
    alice = createUser('alice');
    aliceNetA = createNetwork(alice.id, {
      name: 'libera',
      host: 'irc.libera.chat',
      port: 6697,
      tls: true,
      nick: 'alice',
    }) as Network;
    buffers.ensureOpen(alice.id, aliceNetA.id, '#general', { kind: 'channel', autojoin: true });

    aliceMsg1 = insertMessage({
      networkId: aliceNetA.id,
      target: '#general',
      time: '2026-05-17T10:00:00Z',
      type: 'message',
      nick: 'alice',
      text: 'hello world',
      self: true,
    });
    insertMessage({
      networkId: aliceNetA.id,
      target: '#general',
      time: '2026-05-17T10:01:00Z',
      type: 'message',
      nick: 'bob',
      text: 'hi alice',
      self: false,
    });

    setUserSetting(alice.id, 'appearance.theme.name', 'dark');
    createRule(alice.id, { pattern: 'alice', kind: 'plain', case_sensitive: false });
    setNote({ userId: alice.id, networkId: aliceNetA.id, nick: 'bob', note: 'lives in berlin' });
    addMask({ userId: alice.id, networkId: aliceNetA.id, mask: 'spammer!*@*' });
    pinBuffer(alice.id, aliceNetA.id, '#general');
    addBookmark(alice.id, aliceMsg1.id as number);

    insertUpload(alice.id, {
      provider: 'hoarder',
      url: 'https://example.com/foo.jpg',
      filename: 'foo.jpg',
      mime: 'image/jpeg',
      byte_size: 1234,
      width: 100,
      height: 100,
      thumbnail: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
    });
  });

  it('includes manifest.json with format version and counts', async () => {
    const buf = await runExport(alice.id, { includeMessages: false });
    const entries = await readZipToMap(buf);
    expect(entries.has('manifest.json')).toBe(true);
    const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8')) as {
      export_format_version: number;
      source_user_id: number;
      sections: string[];
      counts: Record<string, number>;
    };
    expect(manifest.export_format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(manifest.source_user_id).toBe(alice.id);
    expect(manifest.sections).toContain('data');
    expect(manifest.sections).not.toContain('messages');
    expect(manifest.counts.networks).toBe(1);
    expect(manifest.counts.messages).toBe(0);
  });

  it('omits messages.ndjson and bookmarks.json when includeMessages is false', async () => {
    const buf = await runExport(alice.id, { includeMessages: false });
    const entries = await readZipToMap(buf);
    expect(entries.has('messages.ndjson')).toBe(false);
    expect(entries.has('bookmarks.json')).toBe(false);
  });

  it('includes messages.ndjson and bookmarks.json when includeMessages is true', async () => {
    const buf = await runExport(alice.id, { includeMessages: true });
    const entries = await readZipToMap(buf);
    expect(entries.has('messages.ndjson')).toBe(true);
    expect(entries.has('bookmarks.json')).toBe(true);

    const lines = entries.get('messages.ndjson')!.toString('utf8').trim().split('\n');
    expect(lines.length).toBe(2);
    const rows = lines.map((l) => JSON.parse(l) as { text: string });
    expect(rows[0].text).toBe('hello world');
    expect(rows[1].text).toBe('hi alice');

    const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8')) as {
      sections: string[];
      counts: Record<string, number>;
    };
    expect(manifest.sections).toContain('messages');
    expect(manifest.sections).toContain('bookmarks');
    expect(manifest.counts.messages).toBe(2);
  });

  // #992
  it('writes reactions.json with history, and only the user’s reactions', async () => {
    addReaction({
      messageId: aliceMsg1.id as number,
      networkId: aliceNetA.id,
      nick: 'bob',
      userhost: 'bob!b@host',
      value: '👍',
      self: false,
      toSelf: true,
      time: '2026-05-17T10:02:00Z',
    });
    const eve = createUser('eve-reactions');
    const eveNet = createNetwork(eve.id, {
      name: 'oftc',
      host: 'irc.oftc.net',
      port: 6697,
      tls: true,
      nick: 'eve',
    }) as Network;
    const eveMsg = insertMessage({
      networkId: eveNet.id,
      target: '#elsewhere',
      time: '2026-05-17T10:00:00Z',
      type: 'message',
      nick: 'eve',
      text: 'not alice’s',
      self: true,
    });
    addReaction({
      messageId: eveMsg.id as number,
      networkId: eveNet.id,
      nick: 'mallory',
      value: '🎉',
      self: false,
      toSelf: true,
      time: '2026-05-17T10:02:00Z',
    });

    const withHistory = await readZipToMap(await runExport(alice.id, { includeMessages: true }));
    const reactions = JSON.parse(withHistory.get('reactions.json')!.toString('utf8')) as Array<
      Record<string, unknown>
    >;
    expect(reactions).toEqual([
      {
        message_id: Number(aliceMsg1.id),
        network_id: aliceNetA.id,
        nick: 'bob',
        nick_folded: 'bob',
        value: '👍',
        self: 0,
        to_self: 1,
        time: '2026-05-17T10:02:00Z',
        userhost: 'bob!b@host',
      },
    ]);
    const manifest = JSON.parse(withHistory.get('manifest.json')!.toString('utf8')) as {
      sections: string[];
      counts: Record<string, number>;
    };
    expect(manifest.sections).toContain('reactions');
    expect(manifest.counts.message_reactions).toBe(1);
    const data = JSON.parse(withHistory.get('data.json')!.toString('utf8')) as Record<
      string,
      unknown
    >;
    expect(data).not.toHaveProperty('message_reactions');

    const settingsOnly = await readZipToMap(await runExport(alice.id, { includeMessages: false }));
    expect(settingsOnly.has('reactions.json')).toBe(false);

    // A tombstone (#1009) is not exported: an older importer, knowing no
    // removed_at, would restore it as a live reaction.
    addReaction({
      messageId: aliceMsg1.id as number,
      networkId: aliceNetA.id,
      nick: 'carol',
      value: '🎉',
      self: false,
      toSelf: true,
      time: '2026-05-17T10:03:00Z',
    });
    removeReaction(aliceMsg1.id as number, 'carol', '🎉', false, '2026-05-17T10:04:00Z');
    const later = await readZipToMap(await runExport(alice.id, { includeMessages: true }));
    const exported = JSON.parse(later.get('reactions.json')!.toString('utf8')) as Array<{
      nick: string;
    }>;
    expect(exported.map((r) => r.nick)).toEqual(['bob']);
    expect(
      (await computeExportPreview(db, alice.id, { includeMessages: true })).message_reactions,
    ).toBe(1);
    expect(
      (await computeExportPreview(db, alice.id, { includeMessages: false })).message_reactions,
    ).toBe(0);
    expect(
      (await computeExportPreview(db, alice.id, { includeMessages: true })).message_reactions,
    ).toBe(1);
  });

  it('writes data.json with networks, buffers, and other per-user rows', async () => {
    const buf = await runExport(alice.id, { includeMessages: false });
    const entries = await readZipToMap(buf);
    const data = JSON.parse(entries.get('data.json')!.toString('utf8')) as {
      networks: Array<{ name: string }>;
      buffers: Array<{ target: string }>;
      users: Array<{ username: string }>;
    };
    expect(data.networks.length).toBe(1);
    expect(data.networks[0].name).toBe('libera');
    expect(data.buffers.length).toBe(1);
    expect(data.buffers[0].target).toBe('#general');
    expect(data.users.length).toBe(1);
    expect(data.users[0].username).toBe('alice');
  });

  it('emits upload thumbnails as separate zip entries and strips the blob from data.json', async () => {
    const buf = await runExport(alice.id, { includeMessages: false });
    const entries = await readZipToMap(buf);
    const data = JSON.parse(entries.get('data.json')!.toString('utf8')) as {
      upload_history: Array<{ id: number; hasThumbnail: boolean }>;
    };
    const upload = data.upload_history[0];
    expect(upload).toBeDefined();
    expect('thumbnail' in upload).toBe(false);
    expect(upload.hasThumbnail).toBe(true);
    expect(entries.has(`thumbnails/${upload.id}.jpg`)).toBe(true);
    expect(entries.get(`thumbnails/${upload.id}.jpg`)!.length).toBeGreaterThan(0);
  });

  // Rows predating #560 hold JPEG thumbnails and newer ones WebP, so the entry
  // name is sniffed per blob.
  it('names a WebP thumbnail .webp while a legacy JPEG one stays .jpg', async () => {
    const webpThumb = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .webp()
      .toBuffer();
    const webpUpload = insertUpload(alice.id, {
      provider: 'hoarder',
      url: 'https://example.com/new.webp',
      filename: 'new.webp',
      mime: 'image/webp',
      byte_size: 99,
      width: 8,
      height: 8,
      thumbnail: webpThumb,
    });

    const entries = await readZipToMap(await runExport(alice.id, { includeMessages: false }));
    expect(entries.has(`thumbnails/${webpUpload}.webp`)).toBe(true);
    // The JPEG row is seeded in beforeAll.
    expect([...entries.keys()].some((k) => k.endsWith('.jpg'))).toBe(true);
  });

  it('scopes data per-user (bob does not see alice)', async () => {
    const bob = createUser('bob_scope');
    createNetwork(bob.id, {
      name: 'bobnet',
      host: 'irc.bobnet',
      port: 6697,
      tls: true,
      nick: 'bob',
    });
    const bufBob = await runExport(bob.id, { includeMessages: true });
    const entriesBob = await readZipToMap(bufBob);
    const dataBob = JSON.parse(entriesBob.get('data.json')!.toString('utf8')) as {
      networks: Array<{ name: string }>;
    };
    expect(dataBob.networks.length).toBe(1);
    expect(dataBob.networks[0].name).toBe('bobnet');
    const lines = (entriesBob.get('messages.ndjson') || Buffer.from('')).toString('utf8').trim();
    expect(lines).toBe('');
  });
});

describe('export under concurrent IRC writes (lurker#175 regression)', () => {
  it('does not throw "database connection is busy" when the bouncer writes mid-export', async () => {
    const u = createUser('concurrent-writer');
    const net = createNetwork(u.id, {
      name: 'libera',
      host: 'irc.libera.chat',
      port: 6697,
      tls: true,
      nick: 'c',
    }) as Network;
    // A small page size makes the stream cross page boundaries so the writer can
    // interleave; seeding enough rows to cross the production page timed out on
    // CI (#820).
    const PAGE = 25;
    const SEEDED = 300;
    for (let i = 0; i < SEEDED; i += 1) {
      insertMessage({
        networkId: net.id,
        target: '#c',
        time: '2026-05-17T10:00:00Z',
        type: 'message',
        nick: 'c',
        text: `seed ${i}`,
        self: false,
      });
    }

    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on('data', (c: Buffer) => chunks.push(c));

    // `total` is a COUNT(*) taken before the walk and the writer commits rows
    // after it, so the reported total has to be clamped up to `processed`.
    let progressBackwards = 0;
    const onProgress = (processed: number, total: number): void => {
      if (total < processed) progressBackwards += 1;
    };

    // Same shared connection as the export: a read cursor held across a yield
    // would throw "database connection is busy" (lurker#175). Capped, because an
    // unbounded writer keeps pushing ids past the keyset cursor forever.
    const LIVE_WRITE_CAP = 200;
    let liveWrites = 0;
    let writeError: unknown = null;
    let building = true;
    const pump = (): void => {
      if (!building || liveWrites >= LIVE_WRITE_CAP) return;
      try {
        insertMessage({
          networkId: net.id,
          target: '#c',
          time: '2026-05-17T10:05:00Z',
          type: 'message',
          nick: 'c',
          text: `live ${liveWrites}`,
          self: false,
        });
        liveWrites += 1;
      } catch (e) {
        writeError = e;
        building = false;
        return;
      }
      setImmediate(pump);
    };
    setImmediate(pump);

    try {
      await buildExportZip(
        db,
        u.id,
        { includeMessages: true, messagePageSize: PAGE },
        sink,
        onProgress,
      );
    } finally {
      building = false;
    }

    expect(writeError).toBeNull();
    expect(liveWrites).toBeGreaterThan(0);
    expect(Buffer.concat(chunks).slice(0, 2).toString()).toBe('PK');
    expect(progressBackwards).toBe(0);
    // The page count is not asserted here: the live writer pushes rows past the
    // keyset cursor, so it reads about the same whether or not the page size is
    // honoured. The next test covers it.
  });

  it('pages the stream at the requested size, so the fixture stays cheap', () => {
    // If the page size stopped being honoured, the test above would become a
    // single-page export and still pass (#820). No concurrent writer here, so
    // only the pages move the cursor.
    const u = createUser('paged-reader');
    const net = createNetwork(u.id, {
      name: 'libera',
      host: 'irc.libera.chat',
      port: 6697,
      tls: true,
      nick: 'p',
    }) as Network;
    for (let i = 0; i < 300; i += 1) {
      insertMessage({
        networkId: net.id,
        target: '#p',
        time: '2026-05-17T10:00:00Z',
        type: 'message',
        nick: 'p',
        text: `seed ${i}`,
        self: false,
      });
    }

    const sink = new PassThrough();
    sink.resume();
    let pages = 0;
    return buildExportZip(db, u.id, { includeMessages: true, messagePageSize: 25 }, sink, () => {
      pages += 1;
    }).then(() => {
      // 300 rows at 25 a page is 12 pages, plus the total reported before the
      // first page and the final progress report.
      expect(pages).toBe(14);
    });
  });

  it('falls back to the default page rather than building invalid SQL', async () => {
    // The page size is interpolated into the LIMIT. Infinity survives a plain
    // positive-integer clamp through Math.max and interpolates literally, as does
    // anything from 1e21 up in exponent form.
    const u = createUser('bad-page-size');
    createNetwork(u.id, {
      name: 'libera',
      host: 'irc.libera.chat',
      port: 6697,
      tls: true,
      nick: 'b',
    });
    for (const bad of [Number.POSITIVE_INFINITY, Number.NaN, 0, -5, 1e21]) {
      const sink = new PassThrough();
      sink.resume();
      await expect(
        buildExportZip(db, u.id, { includeMessages: true, messagePageSize: bad }, sink),
      ).resolves.toBeUndefined();
    }
  });
});

describe('buildExportFilename', () => {
  it('includes username and date and a settings suffix when no messages', () => {
    const name = buildExportFilename('alice', { includeMessages: false });
    expect(name).toMatch(/^lurker-export-alice-\d{8}-settings\.lurk$/);
  });
  it('omits suffix when messages are included', () => {
    const name = buildExportFilename('alice', { includeMessages: true });
    expect(name).toMatch(/^lurker-export-alice-\d{8}\.lurk$/);
  });
  it('sanitizes special chars', () => {
    const name = buildExportFilename('al ice/!.', { includeMessages: true });
    expect(name).toMatch(/^lurker-export-al_ice___-\d{8}\.lurk$/);
  });
});

describe('buildExportZip with a failing destination', () => {
  // The message count yields, so a destination error can land while nothing
  // else awaits the archive: it must fail the build, not go unhandled.
  it('rejects when the destination fails during the message count', async () => {
    const aliceRow = db.prepare(`SELECT id FROM users WHERE username = 'alice'`).get() as {
      id: number;
    };
    const dest = new Writable({ write: (_chunk, _enc, cb) => cb() });
    dest.destroy(new Error('disk full'));
    const progress: Array<[number, number]> = [];
    await expect(
      buildExportZip(db, aliceRow.id, { includeMessages: true }, dest, (p, t) =>
        progress.push([p, t]),
      ),
    ).rejects.toThrow('disk full');
    expect(progress).toEqual([]);
  });

  it('rejects when the destination closes early without an error', async () => {
    const aliceRow = db.prepare(`SELECT id FROM users WHERE username = 'alice'`).get() as {
      id: number;
    };
    const dest = new Writable({ write: (_chunk, _enc, cb) => cb() });
    dest.destroy();
    await expect(buildExportZip(db, aliceRow.id, { includeMessages: true }, dest)).rejects.toThrow(
      'closed before the archive was written',
    );
  });

  it('reports the total before the first page', async () => {
    const aliceRow = db.prepare(`SELECT id FROM users WHERE username = 'alice'`).get() as {
      id: number;
    };
    const progress: Array<[number, number]> = [];
    const dest = new Writable({ write: (_chunk, _enc, cb) => cb() });
    await buildExportZip(db, aliceRow.id, { includeMessages: true }, dest, (p, t) =>
      progress.push([p, t]),
    );
    expect(progress[0]![0]).toBe(0);
    expect(progress[0]![1]).toBeGreaterThan(0);
  });
});

describe('computeExportPreview', () => {
  it('returns 0 for messages section when includeMessages is false', async () => {
    const aliceRow = db.prepare(`SELECT id FROM users WHERE username = 'alice'`).get() as {
      id: number;
    };
    const counts = await computeExportPreview(db, aliceRow.id, { includeMessages: false });
    expect(counts.messages).toBe(0);
    expect(counts.networks).toBeGreaterThan(0);
  });
  it('returns real message counts when includeMessages is true', async () => {
    const aliceRow = db.prepare(`SELECT id FROM users WHERE username = 'alice'`).get() as {
      id: number;
    };
    const counts = await computeExportPreview(db, aliceRow.id, { includeMessages: true });
    expect(counts.messages).toBeGreaterThan(0);
  });
  it('counts messages with yields, and one count serves every caller meanwhile', async () => {
    const aliceRow = db.prepare(`SELECT id FROM users WHERE username = 'alice'`).get() as {
      id: number;
    };
    let yields = 0;
    const real = globalThis.setImmediate;
    const spy = vi.spyOn(globalThis, 'setImmediate').mockImplementation(((
      fn: () => void,
      ...args: []
    ) => {
      yields++;
      return real(fn, ...args);
    }) as typeof setImmediate);
    try {
      const first = exportPreviewFor(db, aliceRow.id);
      expect(exportPreviewFor(db, aliceRow.id)).toBe(first);
      const preview = await first;
      expect(preview.settingsOnly.messages).toBe(0);
      expect(preview.withMessages.messages).toBeGreaterThan(0);
      expect(yields).toBeGreaterThan(0);
      // Settled, so the next caller counts afresh.
      const next = exportPreviewFor(db, aliceRow.id);
      expect(next).not.toBe(first);
      await next;
    } finally {
      spy.mockRestore();
    }
  });
  // One row per page: the count crosses page ends and networks, with a yield
  // between pages, and still agrees with a plain COUNT(*).
  it('counts messages in pages, yielding between them', async () => {
    const aliceRow = db.prepare(`SELECT id FROM users WHERE username = 'alice'`).get() as {
      id: number;
    };
    const plain = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM messages
            WHERE network_id IN (SELECT id FROM networks WHERE user_id = ?)`,
        )
        .get(aliceRow.id) as { n: number }
    ).n;
    expect(plain).toBeGreaterThan(1);
    let yields = 0;
    const real = globalThis.setImmediate;
    const spy = vi.spyOn(globalThis, 'setImmediate').mockImplementation(((
      fn: () => void,
      ...args: []
    ) => {
      yields++;
      return real(fn, ...args);
    }) as typeof setImmediate);
    try {
      expect(await countExportMessages(db, aliceRow.id, 1)).toBe(plain);
    } finally {
      spy.mockRestore();
    }
    expect(yields).toBeGreaterThanOrEqual(plain);
  });
});
