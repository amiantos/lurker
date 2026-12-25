// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mimeMatchesKind } from '../../shared/uploadKinds.js';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-uploads-db-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

let createUser: typeof import('./users.js').createUser;
let mod: typeof import('./uploadHistory.js');
let alice: ReturnType<typeof import('./users.js').createUser>;
let bob: ReturnType<typeof import('./users.js').createUser>;

beforeAll(async () => {
  ({ createUser } = await import('./users.js'));
  mod = await import('./uploadHistory.js');
  alice = createUser('uh-alice');
  bob = createUser('uh-bob');
});

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function insert(
  userId: number,
  overrides: Partial<import('./uploadHistory.js').InsertUploadFields> = {},
): number {
  return mod.insertUpload(userId, {
    provider: 'x0',
    url: 'https://x0.at/test',
    filename: 'a.png',
    mime: 'image/png',
    byte_size: 1024,
    width: 16,
    height: 16,
    thumbnail: Buffer.from([1, 2, 3]),
    ...overrides,
  });
}

describe('insertUpload / listUploads', () => {
  it('newest-first ordering, scoped to user', () => {
    const idA = insert(alice.id, { url: 'https://x0.at/a' });
    insert(bob.id, { url: 'https://x0.at/bob' });
    const idC = insert(alice.id, { url: 'https://x0.at/c' });
    const aliceList = mod.listUploads(alice.id);
    expect(aliceList[0].id).toBe(idC);
    expect(aliceList[1].id).toBe(idA);
    expect(aliceList.every((r) => r.url.startsWith('https://x0.at/'))).toBe(true);
  });

  it('has_thumbnail flag exposed without shipping bytes', () => {
    const id = insert(alice.id, { thumbnail: null, mime: 'text/plain' });
    const list = mod.listUploads(alice.id);
    const row = list.find((r) => r.id === id)!;
    expect(row.has_thumbnail).toBe(0);
    expect(row).not.toHaveProperty('thumbnail');
  });

  it('paginates by id < before', () => {
    const ids: number[] = [];
    for (let i = 0; i < 4; i += 1) ids.push(insert(bob.id, { url: `https://x0.at/p${i}` }));
    const page1 = mod.listUploads(bob.id, { limit: 2 });
    const page2 = mod.listUploads(bob.id, { limit: 2, before: page1[page1.length - 1].id });
    expect(page2.length).toBeGreaterThan(0);
    expect(Math.max(...page2.map((r) => r.id))).toBeLessThan(page1[page1.length - 1].id);
  });

  it('clamps limit between 1 and 200', () => {
    expect(mod.listUploads(alice.id, { limit: 99999 }).length).toBeLessThanOrEqual(200);
    expect(mod.listUploads(alice.id, { limit: 0 }).length).toBeGreaterThanOrEqual(1);
  });
});

// Its own user: the suites above keep adding rows to alice and bob, which would
// break exact-count assertions.
describe('listUploads — search + kind filter (#547)', () => {
  let carol: ReturnType<typeof import('./users.js').createUser>;
  const names = (rows: Array<{ filename: string | null }>) => rows.map((r) => r.filename);

  // Written oldest-first, so `id DESC` returns this list reversed.
  const SEEDED: Array<[string, string]> = [
    ['vacation.png', 'image/webp'],
    ['screenshot-march.png', 'image/webp'],
    ['notes.txt', 'text/plain'],
    // The text dialects. IANA files `application/json` outside `text/`, so a bare
    // prefix match drops it from every kind filter (#788).
    ['README.md', 'text/markdown'],
    ['data.json', 'application/json'],
    ['clip.mp4', 'video/mp4'],
    ['song.mp3', 'audio/mpeg'],
    ['SCREAMING-SHOT.PNG', 'image/webp'],
    // Filenames containing LIKE metacharacters.
    ['100%-zoom.png', 'image/webp'],
    ['snap_shot.png', 'image/webp'],
  ];

  beforeAll(() => {
    carol = createUser('uh-carol');
    for (const [filename, mime] of SEEDED) {
      insert(carol.id, { filename, mime, url: `https://x0.at/${filename}` });
    }
  });

  it('matches a filename substring, newest first', () => {
    expect(names(mod.listUploads(carol.id, { q: 'sho' }))).toEqual([
      'snap_shot.png',
      'SCREAMING-SHOT.PNG',
      'screenshot-march.png',
    ]);
  });

  // SQLite's LIKE is case-insensitive for ASCII only.
  it('is case-insensitive', () => {
    expect(names(mod.listUploads(carol.id, { q: 'SCREAMING' }))).toEqual(['SCREAMING-SHOT.PNG']);
  });

  it('treats % as a literal, not a wildcard', () => {
    expect(names(mod.listUploads(carol.id, { q: '100%' }))).toEqual(['100%-zoom.png']);
    // Unescaped, a bare `%` would match the whole history.
    expect(names(mod.listUploads(carol.id, { q: '%' }))).toEqual(['100%-zoom.png']);
  });

  it('treats _ as a literal, not a single-character wildcard', () => {
    expect(names(mod.listUploads(carol.id, { q: 'snap_shot' }))).toEqual(['snap_shot.png']);
    // Unescaped, `_` would match every filename with at least one character.
    expect(names(mod.listUploads(carol.id, { q: '_' }))).toEqual(['snap_shot.png']);
  });

  it('finds nothing for a term that matches nothing', () => {
    expect(mod.listUploads(carol.id, { q: 'nonexistent' })).toEqual([]);
  });

  it.each([
    ['image', 5],
    ['video', 1],
    ['audio', 1],
    // .txt, .md and .json.
    ['text', 3],
  ] as const)('filters to kind=%s', (kind, count) => {
    const rows = mod.listUploads(carol.id, { kind });
    expect(rows.length).toBe(count);
    expect(rows.every((r) => mimeMatchesKind(r.mime, kind))).toBe(true);
  });

  // Asserted by name, not count, so widening the seed cannot mask a missing
  // `.json` (#788).
  it('finds a .json under text, whose mime sits outside the text/ prefix', () => {
    expect(names(mod.listUploads(carol.id, { kind: 'text' }))).toEqual([
      'data.json',
      'README.md',
      'notes.txt',
    ]);
  });

  it('does not leak an extra-mime row into a neighbouring kind', () => {
    for (const kind of ['image', 'video', 'audio'] as const) {
      expect(names(mod.listUploads(carol.id, { kind }))).not.toContain('data.json');
    }
  });

  // The extra mimes are OR'd with the prefix; that group must stay AND'd with the rest.
  it('still ANDs the search term against an extra-mime row', () => {
    expect(names(mod.listUploads(carol.id, { q: 'data', kind: 'text' }))).toEqual(['data.json']);
    expect(mod.listUploads(carol.id, { q: 'data', kind: 'audio' })).toEqual([]);
  });

  it('ANDs the search term with the kind', () => {
    expect(names(mod.listUploads(carol.id, { q: 'clip', kind: 'video' }))).toEqual(['clip.mp4']);
    // If the clauses OR'd, this would return the mp4.
    expect(mod.listUploads(carol.id, { q: 'clip', kind: 'image' })).toEqual([]);
  });

  // A cursor that ignored the filter would page the unfiltered sequence and skip matches.
  it('pages a filtered result set with the id cursor', () => {
    const all = mod.listUploads(carol.id, { kind: 'image' });
    expect(all.length).toBe(5);

    const page1 = mod.listUploads(carol.id, { kind: 'image', limit: 2 });
    expect(names(page1)).toEqual(names(all.slice(0, 2)));

    const page2 = mod.listUploads(carol.id, {
      kind: 'image',
      limit: 2,
      before: page1[page1.length - 1].id,
    });
    expect(names(page2)).toEqual(names(all.slice(2, 4)));
  });

  it('scopes a filtered query to the asking user', () => {
    insert(bob.id, { filename: 'vacation.png', mime: 'image/webp' });
    // Both own a 'vacation.png'; neither sees the other's.
    expect(mod.listUploads(carol.id, { q: 'vacation' }).length).toBe(1);
    expect(mod.listUploads(bob.id, { q: 'vacation' }).length).toBe(1);
    expect(mod.listUploads(bob.id, { q: 'SCREAMING' })).toEqual([]);
  });
});

describe('getThumbnail / deleteUpload', () => {
  it('returns thumbnail bytes only for owned rows', () => {
    const id = insert(alice.id);
    expect(mod.getThumbnail(alice.id, id)!.thumbnail).toEqual(Buffer.from([1, 2, 3]));
    expect(mod.getThumbnail(bob.id, id)).toBeUndefined();
  });

  it('deleteUpload is owner-scoped', () => {
    const id = insert(alice.id);
    expect(mod.deleteUpload(bob.id, id)).toBe(false);
    expect(mod.deleteUpload(alice.id, id)).toBe(true);
    expect(mod.getThumbnail(alice.id, id)).toBeUndefined();
  });
});
