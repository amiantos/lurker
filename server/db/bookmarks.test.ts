// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

let createUser: typeof import('./users.js').createUser;
let deleteUser: typeof import('./users.js').deleteUser;
let createNetwork: typeof import('./networks.js').createNetwork;
let insertMessage: typeof import('./messages.js').insertMessage;
let listMessages: typeof import('./messages.js').listMessages;
let addBookmark: typeof import('./bookmarks.js').addBookmark;
let removeBookmark: typeof import('./bookmarks.js').removeBookmark;
let isBookmarked: typeof import('./bookmarks.js').isBookmarked;
let listBookmarksForUser: typeof import('./bookmarks.js').listBookmarksForUser;
let redactMessage: typeof import('./messages.js').redactMessage;

beforeAll(async () => {
  ({ createUser, deleteUser } = await import('./users.js'));
  ({ createNetwork } = await import('./networks.js'));
  ({ insertMessage, listMessages, redactMessage } = await import('./messages.js'));
  ({ addBookmark, removeBookmark, isBookmarked, listBookmarksForUser } =
    await import('./bookmarks.js'));
});

// Reads through the paginated path the REST list uses; no all-ids accessor exists.
function savedIds(userId: number): number[] {
  return listBookmarksForUser(userId, { limit: 200 }).map((r) => r.id);
}

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function mkNetwork(userId: number, name: string) {
  return createNetwork(userId, {
    name,
    host: 'h',
    port: 6697,
    tls: true,
    nick: name,
  });
}

function chat(networkId: number, target: string, nick: string, text: string) {
  const result = insertMessage({
    networkId,
    target,
    time: new Date().toISOString(),
    type: 'message',
    nick,
    text,
    self: false,
  });
  return { id: Number(result.id), alt: result.alt };
}

describe('bookmarks', () => {
  it('add → isBookmarked → remove round-trips', () => {
    const u = createUser('bm-alice');
    const net = mkNetwork(u.id, 'libera');
    const { id } = chat(net!.id, '#meta', 'alice', 'hello');
    expect(isBookmarked(u.id, id)).toBe(false);
    expect(addBookmark(u.id, id)).toBe(true);
    expect(isBookmarked(u.id, id)).toBe(true);
    removeBookmark(u.id, id);
    expect(isBookmarked(u.id, id)).toBe(false);
  });

  it('add is idempotent', () => {
    const u = createUser('bm-bob');
    const net = mkNetwork(u.id, 'libera');
    const { id } = chat(net!.id, '#meta', 'bob', 'hi');
    addBookmark(u.id, id);
    addBookmark(u.id, id);
    expect(savedIds(u.id)).toEqual([id]);
  });

  it("rejects bookmarking another user's message (ownership check)", () => {
    const owner = createUser('bm-owner');
    const intruder = createUser('bm-intruder');
    const net = mkNetwork(owner.id, 'libera');
    const { id } = chat(net!.id, '#secret', 'owner', 'private');
    // The INSERT runs but writes zero rows: the ownership check is inside the statement.
    expect(addBookmark(intruder.id, id)).toBe(false);
    expect(savedIds(intruder.id)).toEqual([]);
  });

  it('lists ids newest-first', () => {
    const u = createUser('bm-carol');
    const net = mkNetwork(u.id, 'libera');
    const a = chat(net!.id, '#meta', 'x', 'a').id;
    const b = chat(net!.id, '#meta', 'x', 'b').id;
    const c = chat(net!.id, '#meta', 'x', 'c').id;
    addBookmark(u.id, a);
    addBookmark(u.id, b);
    addBookmark(u.id, c);
    expect(savedIds(u.id)).toEqual([c, b, a]);
  });

  it('listBookmarksForUser returns rows with networkName + cursor pagination', () => {
    const u = createUser('bm-dave');
    const net = mkNetwork(u.id, 'irc');
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(chat(net!.id, '#meta', 'dave', `m${i}`).id);
      addBookmark(u.id, ids[i]);
    }
    const page1 = listBookmarksForUser(u.id, { limit: 2 });
    expect(page1).toHaveLength(2);
    expect(page1[0].id).toBe(ids[4]);
    expect(page1[0].networkName).toBe('irc');
    const page2 = listBookmarksForUser(u.id, { before: page1[1].id, limit: 2 });
    expect(page2.map((r) => r.id)).toEqual([ids[2], ids[1]]);
  });

  it('lists a saved line that was deleted as its placeholder (#1013)', () => {
    const u = createUser('bm-redact');
    const net = mkNetwork(u.id, 'irc');
    const id = Number(
      insertMessage({
        networkId: net!.id,
        target: '#meta',
        time: new Date().toISOString(),
        type: 'message',
        nick: 'eve',
        text: 'take this back',
        self: false,
        msgid: 'm-gone',
      }).id,
    );
    addBookmark(u.id, id);
    const bufferId = listMessages(net!.id, '#meta').find((m) => m.id === id)!.bufferId!;
    expect(
      redactMessage({
        networkId: net!.id,
        bufferId,
        msgid: 'm-gone',
        by: 'opal',
        reason: 'off topic',
        time: '2026-11-05T00:00:00.000Z',
      }),
    ).toMatchObject({ id });
    const row = listBookmarksForUser(u.id, { limit: 10 }).find((r) => r.id === id)!;
    expect(row.text).toBeNull();
    expect(row.redaction).toEqual({
      by: 'opal',
      reason: 'off topic',
      time: '2026-11-05T00:00:00.000Z',
      text: 'take this back',
    });
  });

  it('cascades on user delete', () => {
    const u = createUser('bm-eve');
    const net = mkNetwork(u.id, 'libera');
    const { id } = chat(net!.id, '#meta', 'eve', 'goodbye');
    addBookmark(u.id, id);
    expect(savedIds(u.id)).toEqual([id]);
    deleteUser(u.id);
    expect(savedIds(u.id)).toEqual([]);
  });
});

describe('bookmarked flag on message rows', () => {
  it('rides on the row, and only for the rows actually saved', () => {
    const u = createUser('bmcol-alice');
    const net = mkNetwork(u.id, 'libera');
    const plain = chat(net!.id, '#meta', 'alice', 'unsaved').id;
    const saved = chat(net!.id, '#meta', 'alice', 'saved').id;
    addBookmark(u.id, saved);

    const byId = new Map(listMessages(net!.id, '#meta').map((e) => [e.id, e]));
    expect(byId.get(saved)!.bookmarked).toBe(true);
    // Absent, not `false`: nearly every backlog row is unbookmarked.
    expect(byId.get(plain)).not.toHaveProperty('bookmarked');
  });

  it('clears when the bookmark is removed', () => {
    const u = createUser('bmcol-bob');
    const net = mkNetwork(u.id, 'libera');
    const { id } = chat(net!.id, '#meta', 'bob', 'hi');
    addBookmark(u.id, id);
    expect(listMessages(net!.id, '#meta')[0].bookmarked).toBe(true);
    removeBookmark(u.id, id);
    expect(listMessages(net!.id, '#meta')[0]).not.toHaveProperty('bookmarked');
  });

  it("does not leak another user's bookmark onto a row", () => {
    // Catches the flag's derivation being loosened to a bare message_id match
    // instead of resolving the user through the message's own network.
    const owner = createUser('bmcol-owner');
    const other = createUser('bmcol-other');
    const net = mkNetwork(owner.id, 'libera');
    const { id } = chat(net!.id, '#meta', 'owner', 'mine');
    expect(addBookmark(other.id, id)).toBe(false);
    expect(listMessages(net!.id, '#meta')[0]).not.toHaveProperty('bookmarked');
    expect(isBookmarked(owner.id, id)).toBe(false);
  });

  it('cannot be forged by a stray key in the message extra blob', () => {
    // `extra` is network-supplied; rowToEvent applies the column after the extra
    // spread.
    const u = createUser('bmcol-carol');
    const net = mkNetwork(u.id, 'libera');
    insertMessage({
      networkId: net!.id,
      target: '#meta',
      time: new Date().toISOString(),
      type: 'message',
      nick: 'mallory',
      text: 'trust me',
      self: false,
      extra: { bookmarked: true },
    });
    expect(listMessages(net!.id, '#meta')[0]).not.toHaveProperty('bookmarked');
  });

  // Same reply-to-you stamp as every other read (#993).
  it('carries the reply-to-you stamp, and only from the column', () => {
    const u = createUser('bm-replies');
    const net = mkNetwork(u.id, 'libera');
    const toMe = Number(
      insertMessage({
        networkId: net!.id,
        target: '#meta',
        time: new Date().toISOString(),
        type: 'message',
        nick: 'bob',
        text: 'good question',
        replyMsgid: 'm1',
        replyToSelf: true,
      }).id,
    );
    const forged = Number(
      insertMessage({
        networkId: net!.id,
        target: '#meta',
        time: new Date().toISOString(),
        type: 'message',
        nick: 'bob',
        text: 'not to you',
        extra: { replyToSelf: true },
      }).id,
    );
    addBookmark(u.id, toMe);
    addBookmark(u.id, forged);
    const rows = listBookmarksForUser(u.id, { limit: 10 });
    expect(rows.find((r) => r.id === toMe)).toMatchObject({ matched: true, replyToSelf: true });
    expect(rows.find((r) => r.id === forged)).not.toHaveProperty('replyToSelf');
  });

  // A saved reply quotes what it answers, as in the timeline (#998).
  it('carries the quote of a saved reply, and only from the column', () => {
    const u = createUser('bm-quotes');
    const net = mkNetwork(u.id, 'libera');
    const line = (text: string, over: Record<string, unknown> = {}) =>
      Number(
        insertMessage({
          networkId: net!.id,
          target: '#meta',
          time: new Date().toISOString(),
          type: 'message',
          nick: 'bob',
          text,
          ...over,
        }).id,
      );
    const parent = line('which branch?', { nick: 'alice', msgid: 'p1' });
    const reply = line('alice: the release one', { replyMsgid: 'p1' });
    const orphan = line('to nothing', { replyMsgid: 'gone' });
    const forged = line('not a reply', {
      extra: { replyTo: { msgid: 'p1', parent: { id: parent, nick: 'alice' } } },
    });
    for (const id of [reply, orphan, forged, parent]) addBookmark(u.id, id);
    const rows = listBookmarksForUser(u.id, { limit: 10 });
    const row = (id: number) => rows.find((r) => r.id === id);
    expect(row(reply)?.replyTo).toEqual({
      msgid: 'p1',
      parent: {
        id: parent,
        nick: 'alice',
        type: 'message',
        text: 'which branch?',
        userhost: null,
        self: false,
      },
    });
    expect(row(orphan)?.replyTo).toEqual({ msgid: 'gone', parent: null });
    expect(row(forged)).not.toHaveProperty('replyTo');
    expect(row(parent)).not.toHaveProperty('replyTo');
    const paged = listBookmarksForUser(u.id, { before: orphan, limit: 10 });
    expect(paged.find((r) => r.id === reply)?.replyTo).toEqual(row(reply)?.replyTo);
  });
});
