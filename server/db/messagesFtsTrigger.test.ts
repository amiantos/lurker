// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The messages_au guard lets a buffer rename (target only) skip the FTS reindex.
// Match assertions catch a guard that skips a needed reindex; `integrity-check`
// finds only structural damage and returns OK on a content desync.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-fts-trigger-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

let db: typeof import('./index.js').default;
let createUser: typeof import('./users.js').createUser;
let createNetwork: typeof import('./networks.js').createNetwork;
let insertMessage: typeof import('./messages.js').insertMessage;
let networkId: number;

function integrityCheck(): void {
  db.exec(`INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')`);
}

function ftsMatches(q: string): number[] {
  return (
    db
      .prepare(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rowid`)
      .all(q) as Array<{ rowid: number }>
  ).map((r) => r.rowid);
}

function add(target: string, text: string): number {
  return Number(
    insertMessage({
      networkId,
      target,
      time: new Date().toISOString(),
      type: 'message',
      nick: 'alice',
      text,
    }).id,
  );
}

beforeAll(async () => {
  ({ default: db } = await import('./index.js'));
  ({ createUser } = await import('./users.js'));
  ({ createNetwork } = await import('./networks.js'));
  ({ insertMessage } = await import('./messages.js'));
  const user = createUser('fts-trigger-user');
  const network = createNetwork(user.id, {
    name: 'libera',
    host: 'irc.libera.chat',
    nick: 'alice',
  });
  if (!network) throw new Error('fixture: createNetwork returned undefined');
  networkId = network.id;
});

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('messages_au trigger definition', () => {
  it('is installed with the guard on every indexed input', () => {
    const row = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'messages_au'`)
      .get() as { sql: string } | undefined;
    expect(row?.sql).toBeTruthy();
    // Without a WHEN clause the trigger fires on a target-only rename.
    expect(row?.sql).toMatch(
      /WHEN old\.id IS NOT new\.id OR old\.text IS NOT new\.text OR old\.buffer_id IS NOT new\.buffer_id OR old\.network_id IS NOT new\.network_id BEGIN/,
    );
  });
});

describe('renaming a buffer (target-only update)', () => {
  it('leaves the FTS index consistent and still searchable', () => {
    const a = add('#old', 'renameable haddock');
    const b = add('#old', 'another haddock here');
    const c = add('#other', 'unrelated haddock');

    expect(ftsMatches('renameable')).toEqual([a]);

    db.prepare(`UPDATE messages SET target = ? WHERE network_id = ? AND target = ?`).run(
      '#new',
      networkId,
      '#old',
    );

    const moved = db
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE network_id = ? AND target = ?`)
      .get(networkId, '#new') as { n: number };
    expect(moved.n).toBe(2);

    integrityCheck();
    expect(ftsMatches('renameable')).toEqual([a]);
    // Each matches exactly once: rows are indexed by id, so the renamed ones need no reindex.
    expect(ftsMatches('haddock')).toEqual([a, b, c]);
  });
});

describe('updates that DO change indexed columns', () => {
  it('reindexes when text changes', () => {
    const id = add('#edit', 'original wobbegong');
    expect(ftsMatches('wobbegong')).toContain(id);

    db.prepare(`UPDATE messages SET text = ? WHERE id = ?`).run('replaced pilchard', id);

    expect(ftsMatches('wobbegong')).not.toContain(id);
    expect(ftsMatches('pilchard')).toContain(id);
    integrityCheck();
  });

  it('reindexes when text becomes NULL and back', () => {
    // `NULL <> NULL` is NULL, so a `<>` guard would skip these transitions and
    // strand the old text in the index.
    const id = add('#edit', 'nullable barramundi');
    expect(ftsMatches('barramundi')).toContain(id);

    db.prepare(`UPDATE messages SET text = NULL WHERE id = ?`).run(id);
    expect(ftsMatches('barramundi')).not.toContain(id);
    integrityCheck();

    db.prepare(`UPDATE messages SET text = ? WHERE id = ?`).run('barramundi returns', id);
    expect(ftsMatches('barramundi')).toContain(id);
    integrityCheck();
  });

  it('still removes index entries on delete', () => {
    const id = add('#gone', 'deletable tilapia');
    expect(ftsMatches('tilapia')).toContain(id);

    db.prepare(`DELETE FROM messages WHERE id = ?`).run(id);

    expect(ftsMatches('tilapia')).not.toContain(id);
    integrityCheck();
  });
});

// Each row's buffer and network are indexed as terms (`buf<id>`, `net<id>`)
// (#1302). A row moved between buffers must move its index entry with it.
describe('the scope columns', () => {
  const inBuffer = (word: string, bufferId: number) =>
    ftsMatches(`text:("${word}") AND buffer:("buf${bufferId}")`);
  const bufferOf = (id: number) =>
    (db.prepare(`SELECT buffer_id FROM messages WHERE id = ?`).get(id) as { buffer_id: number })
      .buffer_id;

  it('indexes each row under its buffer and its network', () => {
    const a = add('#scope-a', 'gurnard one');
    const b = add('#scope-b', 'gurnard two');
    expect(inBuffer('gurnard', bufferOf(a))).toEqual([a]);
    expect(inBuffer('gurnard', bufferOf(b))).toEqual([b]);
    expect(ftsMatches(`text:("gurnard") AND network:("net${networkId}")`)).toEqual([a, b]);
    expect(ftsMatches(`text:("gurnard") AND network:("net${networkId + 1000}")`)).toEqual([]);
  });

  it('follows a row moved to another buffer (a buffer merge)', () => {
    const a = add('#merge-from', 'mackerel moved');
    const kept = add('#merge-into', 'mackerel stayed');
    const from = bufferOf(a);
    const into = bufferOf(kept);

    db.prepare(`UPDATE messages SET buffer_id = ? WHERE buffer_id = ?`).run(into, from);

    expect(inBuffer('mackerel', from)).toEqual([]);
    expect(inBuffer('mackerel', into)).toEqual([a, kept]);
    integrityCheck();
    // The delete must replay the buffer the row is currently indexed under.
    db.prepare(`DELETE FROM messages WHERE id = ?`).run(a);
    expect(inBuffer('mackerel', into)).toEqual([kept]);
    integrityCheck();
  });

  it('never matches a search term against a scope term', async () => {
    const { searchMessages } = await import('./messages.js');
    const user = (
      db.prepare(`SELECT user_id FROM networks WHERE id = ?`).get(networkId) as { user_id: number }
    ).user_id;
    const id = add('#ids', 'plain sprat');
    // The row's own scope terms are in the index but must not be reachable as text.
    for (const word of [`buf${bufferOf(id)}`, `net${networkId}`]) {
      expect(searchMessages(user, { query: word }).map((m) => m.id)).not.toContain(id);
    }
    // Typed in chat, the same word is text like any other.
    const typed = add('#ids', `see buf${bufferOf(id)} for details`);
    expect(searchMessages(user, { query: `buf${bufferOf(id)}` }).map((m) => m.id)).toEqual([typed]);
  });

  it('drops a NUL from the query instead of failing on it', async () => {
    const { searchMessages } = await import('./messages.js');
    const user = (
      db.prepare(`SELECT user_id FROM networks WHERE id = ?`).get(networkId) as { user_id: number }
    ).user_id;
    const id = add('#nul', 'halibut steak');
    expect(searchMessages(user, { query: 'hali\0but' }).map((m) => m.id)).toEqual([id]);
    expect(searchMessages(user, { query: '\0' })).toEqual([]);
  });
});
