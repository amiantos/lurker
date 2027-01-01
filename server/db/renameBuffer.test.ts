// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-rename-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

let db: typeof import('./index.js').default;
let createUser: typeof import('./users.js').createUser;
let createNetwork: typeof import('./networks.js').createNetwork;
let buffers: typeof import('./buffers.js');
let renameBuffer: typeof import('./renameBuffer.js').renameBuffer;
let insertMessage: typeof import('./messages.js').insertMessage;
let listMessages: typeof import('./messages.js').listMessages;
let bufferReads: typeof import('./bufferReads.js');
let pinned: typeof import('./pinnedBuffers.js');
let favorites: typeof import('./favoriteBuffers.js');
let drafts: typeof import('./drafts.js');
let userId: number;
let networkId: number;

function seed(target: string, text: string): number {
  return Number(
    insertMessage({
      networkId,
      target,
      time: new Date().toISOString(),
      type: 'message',
      nick: 'peer',
      text,
    }).id,
  );
}

beforeAll(async () => {
  ({ default: db } = await import('./index.js'));
  ({ createUser } = await import('./users.js'));
  ({ createNetwork } = await import('./networks.js'));
  buffers = await import('./buffers.js');
  ({ renameBuffer } = await import('./renameBuffer.js'));
  ({ insertMessage, listMessages } = await import('./messages.js'));
  bufferReads = await import('./bufferReads.js');
  pinned = await import('./pinnedBuffers.js');
  favorites = await import('./favoriteBuffers.js');
  drafts = await import('./drafts.js');
  userId = createUser('rename-alice').id;
  networkId = createNetwork(userId, {
    name: 'libera',
    host: 'h',
    port: 6697,
    tls: true,
    nick: 'a',
  })!.id;
});

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('plain rename', () => {
  it('is one row update: same id, new name, satellites follow for free', () => {
    buffers.ensureOpen(userId, networkId, 'oldnick');
    const before = buffers.getBuffer(userId, networkId, 'oldnick')!;
    seed('oldnick', 'hello');
    bufferReads.setReadState(userId, networkId, 'oldnick', 1_000_000);
    drafts.upsertDraft(userId, networkId, 'oldnick', 'wip');

    const result = renameBuffer(userId, networkId, 'oldnick', 'newnick')!;
    expect(result).toMatchObject({
      renamed: true,
      bufferId: before.id,
      from: 'oldnick',
      to: 'newnick',
      merged: false,
    });

    expect(buffers.getBuffer(userId, networkId, 'oldnick')).toBeUndefined();
    expect(buffers.getBuffer(userId, networkId, 'newnick')?.id).toBe(before.id);
    expect(listMessages(networkId, 'newnick').map((m) => m.text)).toEqual(['hello']);
    expect(bufferReads.getReadState(userId, networkId, 'newnick')).toBe(1_000_000);
    expect(drafts.listForUser(userId).find((d) => d.target === 'newnick')?.body).toBe('wip');
  });

  it('casing-only: adopts the display casing, same identity, no merge', () => {
    buffers.ensureOpen(userId, networkId, 'carol');
    const id = buffers.getBuffer(userId, networkId, 'carol')!.id;
    const result = renameBuffer(userId, networkId, 'carol', 'Carol')!;
    expect(result).toMatchObject({ renamed: true, merged: false, bufferId: id, to: 'Carol' });
    expect(buffers.getBuffer(userId, networkId, 'carol')?.target).toBe('Carol');
  });

  it('a true no-op (same casing) reports renamed: false', () => {
    buffers.ensureOpen(userId, networkId, 'dave');
    expect(renameBuffer(userId, networkId, 'dave', 'dave')?.renamed).toBe(false);
  });

  it('unknown source returns undefined; sentinels refuse', () => {
    expect(renameBuffer(userId, networkId, 'nobody-here', 'x')).toBeUndefined();
    expect(renameBuffer(userId, networkId, `:server:${networkId}`, 'x')?.renamed).toBe(false);
  });
});

describe('merge (a buffer already holds the new name): SOURCE survives', () => {
  it('keeps the live id, repoints history, merges pointers, unions visibility', () => {
    buffers.ensureOpen(userId, networkId, 'erin_away');
    const absorbedId = buffers.getBuffer(userId, networkId, 'erin_away')!.id;
    const oldMsg = seed('erin_away', 'ancient chat');
    bufferReads.setReadState(userId, networkId, 'erin_away', oldMsg);
    pinned.pinBuffer(userId, networkId, 'erin_away');
    favorites.favoriteBuffer(userId, networkId, 'erin_away');
    buffers.close(userId, networkId, 'erin_away');

    buffers.ensureOpen(userId, networkId, 'erin');
    const liveId = buffers.getBuffer(userId, networkId, 'erin')!.id;
    const liveMsg = seed('erin', 'current chat');
    bufferReads.setReadState(userId, networkId, 'erin', liveMsg);
    drafts.upsertDraft(userId, networkId, 'erin', 'live draft');

    const result = renameBuffer(userId, networkId, 'erin', 'erin_away')!;
    expect(result).toMatchObject({
      renamed: true,
      merged: true,
      bufferId: liveId,
      mergedFromBufferId: absorbedId,
      to: 'erin_away',
    });

    const survivor = buffers.getBuffer(userId, networkId, 'erin_away')!;
    expect(survivor.id).toBe(liveId);
    expect(survivor.state).toBe('open');
    expect(db.prepare(`SELECT 1 FROM buffers WHERE id = ?`).get(absorbedId)).toBeUndefined();

    expect(listMessages(networkId, 'erin_away').map((m) => m.text)).toEqual([
      'ancient chat',
      'current chat',
    ]);
    // The furthest read pointer wins.
    expect(bufferReads.getReadState(userId, networkId, 'erin_away')).toBe(liveMsg);
    expect(pinned.listPinnedForUserNetwork(userId, networkId)).toContain('erin_away');
    expect(favorites.listFavoritesForUser(userId)).toContainEqual({
      networkId,
      target: 'erin_away',
      bufferId: liveId,
    });
    expect(drafts.getDraftForBuffer(userId, liveId)?.body).toBe('live draft');
    expect(result.draftChanged).toBe(false);
  });

  it('adopts the absorbed draft when the survivor has none, and says so', () => {
    buffers.ensureOpen(userId, networkId, 'frank2');
    drafts.upsertDraft(userId, networkId, 'frank2', 'stashed');
    buffers.ensureOpen(userId, networkId, 'frank');
    const liveId = buffers.getBuffer(userId, networkId, 'frank')!.id;

    const result = renameBuffer(userId, networkId, 'frank', 'frank2')!;
    expect(result.merged).toBe(true);
    expect(result.draftChanged).toBe(true);
    expect(drafts.getDraftForBuffer(userId, liveId)?.body).toBe('stashed');
  });
});

// Custom categories (#1531): a merge adopts each placement on its own.
describe('merge keeps one home per buffer', () => {
  let categories: typeof import('./categories.js');
  beforeAll(async () => {
    categories = await import('./categories.js');
  });
  const filed = () =>
    categories.listCategoriesForUser(userId).flatMap((c) => c.buffers.map((b) => b.target));

  it('a favorite survivor does not take the absorbed row’s category', () => {
    const work = categories.createCategory(userId, 'merge-work')!;
    buffers.ensureOpen(userId, networkId, 'fay');
    favorites.favoriteBuffer(userId, networkId, 'fay');
    buffers.ensureOpen(userId, networkId, 'fay_');
    expect(categories.setBufferCategory(userId, networkId, 'fay_', work)).toBe(true);

    renameBuffer(userId, networkId, 'fay', 'fay_');
    expect(filed()).toEqual([]);
    expect(favorites.listFavoritesForUser(userId).map((f) => f.target)).toContain('fay_');
  });

  it('a filed survivor does not take the absorbed row’s pin', () => {
    const id = categories.listCategoriesForUser(userId).find((c) => c.name === 'merge-work')!.id;
    buffers.ensureOpen(userId, networkId, 'gus');
    expect(categories.setBufferCategory(userId, networkId, 'gus', id)).toBe(true);
    buffers.ensureOpen(userId, networkId, 'gus_');
    pinned.pinBuffer(userId, networkId, 'gus_');

    renameBuffer(userId, networkId, 'gus', 'gus_');
    expect(filed()).toEqual(['gus_']);
    expect(pinned.listPinnedForUserNetwork(userId, networkId)).not.toContain('gus_');
  });

  it('an unplaced survivor still takes the absorbed row’s category', () => {
    const id = categories.listCategoriesForUser(userId).find((c) => c.name === 'merge-work')!.id;
    buffers.ensureOpen(userId, networkId, 'hal');
    buffers.ensureOpen(userId, networkId, 'hal_');
    expect(categories.setBufferCategory(userId, networkId, 'hal_', id)).toBe(true);
    renameBuffer(userId, networkId, 'hal', 'hal_');
    expect(filed()).toEqual(['gus_', 'hal_']);
  });
});

describe('mergeBuffers: a merge the user asked for (#1007)', () => {
  let mergeBuffers: typeof import('./renameBuffer.js').mergeBuffers;
  beforeAll(async () => {
    ({ mergeBuffers } = await import('./renameBuffer.js'));
  });

  const idOf = (target: string, net = networkId) => buffers.getBuffer(userId, net, target)!.id;

  it('folds one DM into another: the destination keeps its id and name', () => {
    // Two rows for one person: the nick they left under and the one they came back with.
    buffers.ensureOpen(userId, networkId, 'lou_');
    const oldMsg = seed('lou_', 'said as lou_');
    bufferReads.setReadState(userId, networkId, 'lou_', oldMsg);
    pinned.pinBuffer(userId, networkId, 'lou_');
    drafts.upsertDraft(userId, networkId, 'lou_', 'half a thought');
    buffers.ensureOpen(userId, networkId, 'lou');
    const newMsg = seed('lou', 'said as lou');
    const fromId = idOf('lou_');
    const intoId = idOf('lou');

    const result = mergeBuffers(userId, fromId, intoId);
    expect(result).toMatchObject({
      networkId,
      bufferId: intoId,
      mergedFromBufferId: fromId,
      from: 'lou_',
      to: 'lou',
      kind: 'dm',
      open: true,
      // The destination had no draft, so it took the source's.
      draftChanged: true,
    });

    expect(buffers.getBuffer(userId, networkId, 'lou_')).toBeUndefined();
    expect(db.prepare(`SELECT 1 FROM buffers WHERE id = ?`).get(fromId)).toBeUndefined();
    expect(idOf('lou')).toBe(intoId);
    expect(listMessages(networkId, 'lou').map((m) => m.text)).toEqual([
      'said as lou_',
      'said as lou',
    ]);
    expect(bufferReads.getReadState(userId, networkId, 'lou')).toBe(oldMsg);
    expect(newMsg).toBeGreaterThan(oldMsg);
    expect(pinned.listPinnedForUserNetwork(userId, networkId)).toContain('lou');
    expect(drafts.getDraftForBuffer(userId, intoId)?.body).toBe('half a thought');
  });

  it('opens a closed destination when the source was open, and stays closed when both were', () => {
    buffers.ensureOpen(userId, networkId, 'moe_');
    seed('moe_', 'one');
    buffers.ensureOpen(userId, networkId, 'moe');
    seed('moe', 'two');
    buffers.close(userId, networkId, 'moe');
    const opened = mergeBuffers(userId, idOf('moe_'), idOf('moe'));
    expect(opened).toMatchObject({ open: true });
    expect(buffers.getBuffer(userId, networkId, 'moe')!.state).toBe('open');

    for (const nick of ['ivy_', 'ivy']) {
      buffers.ensureOpen(userId, networkId, nick);
      seed(nick, 'x');
      buffers.close(userId, networkId, nick);
    }
    const closed = mergeBuffers(userId, idOf('ivy_'), idOf('ivy'));
    expect(closed).toMatchObject({ open: false });
    expect(buffers.getBuffer(userId, networkId, 'ivy')!.state).toBe('closed');
  });

  it('moves a rule scoped to the gone name onto the one that stays', async () => {
    const ignores = await import('./ignoredMasks.js');
    for (const chan of ['#oldhome', '#newhome']) {
      buffers.ensureOpen(userId, networkId, chan);
      seed(chan, 'x');
    }
    ignores.addRule({
      userId,
      networkId,
      rule: {
        mask: '*!*@*',
        channels: ['#oldhome'],
        pattern: null,
        patternKind: 'substr',
        levels: ['NOUNREAD'],
        isExcept: false,
        expiresAt: null,
      },
    });
    const result = mergeBuffers(userId, idOf('#oldhome'), idOf('#newhome'));
    expect(result).toMatchObject({ kind: 'channel', rulesMoved: { ignore: [networkId] } });
    expect(ignores.listRules({ userId, networkId }).map((r) => r.channels)).toContainEqual([
      '#newhome',
    ]);
  });

  it('leaves a long history to the background drain, and nothing is lost', async () => {
    const { drainMergesNow } = await import('./bufferMergeDrain.js');
    buffers.ensureOpen(userId, networkId, 'jo_');
    for (let i = 0; i < 5; i++) seed('jo_', `old ${i}`);
    buffers.ensureOpen(userId, networkId, 'jo');
    seed('jo', 'new');
    const fromId = idOf('jo_');
    const result = mergeBuffers(userId, fromId, idOf('jo'), 2);
    expect(result).toMatchObject({ mergedFromBufferId: fromId });
    // The source row stays while it drains, hidden from lookups by name or id.
    expect(buffers.getBuffer(userId, networkId, 'jo_')).toBeUndefined();
    expect(
      (db.prepare(`SELECT merged_into FROM buffers WHERE id = ?`).get(fromId) as any).merged_into,
    ).toBe(idOf('jo'));
    // A draining row cannot be merged again.
    expect(mergeBuffers(userId, fromId, idOf('jo'))).toEqual({ refused: 'not_found' });
    // A draining row carries the name that stays: a REDACT or a reaction on one
    // of its lines is sent there.
    expect((db.prepare(`SELECT target FROM buffers WHERE id = ?`).get(fromId) as any).target).toBe(
      'jo',
    );
    drainMergesNow(2);
    expect(db.prepare(`SELECT 1 FROM buffers WHERE id = ?`).get(fromId)).toBeUndefined();
    expect(listMessages(networkId, 'jo', { limit: 50 }).map((m) => m.text)).toEqual([
      'old 0',
      'old 1',
      'old 2',
      'old 3',
      'old 4',
      'new',
    ]);
  });

  it('leaves the channel that stays its own autojoin and key', () => {
    for (const chan of ['#wasin', '#stays']) buffers.ensureOpen(userId, networkId, chan);
    buffers.setAutojoin(userId, networkId, '#wasin', true);
    buffers.setChannelKey(userId, networkId, '#wasin', 'hunter2');
    buffers.setAutojoin(userId, networkId, '#stays', false);
    mergeBuffers(userId, idOf('#wasin'), idOf('#stays'));
    const row = db
      .prepare(`SELECT autojoin, key FROM buffers WHERE id = ?`)
      .get(idOf('#stays')) as { autojoin: number; key: string | null };
    expect(row).toEqual({ autojoin: 0, key: null });
  });

  it('stores the history cap it is handed on the buffer that stays', async () => {
    const retention = await import('./bufferRetention.js');
    for (const nick of ['ret_', 'ret', 'ret2_', 'ret2'])
      buffers.ensureOpen(userId, networkId, nick);
    retention.setBufferRetention(userId, networkId, 'ret', 1000);
    mergeBuffers(userId, idOf('ret_'), idOf('ret'), undefined, 0);
    expect(retention.getBufferRetentionOverride(userId, idOf('ret'))).toBe(0);
    // Handed none, the buffer's own stands.
    retention.setBufferRetention(userId, networkId, 'ret2', 1000);
    mergeBuffers(userId, idOf('ret2_'), idOf('ret2'));
    expect(retention.getBufferRetentionOverride(userId, idOf('ret2'))).toBe(1000);
  });

  it('never hides a line that was showing: the earlier /clear marker, or none', () => {
    const pair = (n: number, clearFrom: boolean, clearInto: boolean) => {
      const a = `clr${n}_`;
      const b = `clr${n}`;
      buffers.ensureOpen(userId, networkId, a);
      buffers.ensureOpen(userId, networkId, b);
      const first = seed(b, 'into, early');
      const second = seed(a, 'from, later');
      if (clearInto)
        bufferReads.setClearedState(userId, networkId, b, first, '2026-01-01T00:00:00Z');
      if (clearFrom)
        bufferReads.setClearedState(userId, networkId, a, second, '2026-02-02T00:00:00Z');
      const result = mergeBuffers(userId, idOf(a), idOf(b));
      const stored = bufferReads.getClearedState(userId, networkId, b);
      expect('refused' in result ? null : result.cleared).toEqual(stored);
      return { stored, first };
    };
    // Only the merged-away buffer was cleared, later than everything in the
    // other: its marker would hide the survivor's whole history.
    expect(pair(1, true, false).stored).toEqual({ clearedBeforeId: 0, clearedAt: null });
    expect(pair(2, false, true).stored).toEqual({ clearedBeforeId: 0, clearedAt: null });
    expect(pair(3, false, false).stored).toEqual({ clearedBeforeId: 0, clearedAt: null });
    const both = pair(4, true, true);
    expect(both.stored).toEqual({ clearedBeforeId: both.first, clearedAt: '2026-01-01T00:00:00Z' });
  });

  it('refuses what is not two conversations of one kind on one network', () => {
    const otherNet = createNetwork(userId, {
      name: 'oftc',
      host: 'h',
      port: 6697,
      tls: true,
      nick: 'a',
    })!.id;
    const stranger = createUser('rename-mallory').id;
    const strangerNet = createNetwork(stranger, {
      name: 'libera',
      host: 'h',
      port: 6697,
      tls: true,
      nick: 'm',
    })!.id;
    buffers.ensureOpen(userId, networkId, 'kim');
    buffers.ensureOpen(userId, networkId, 'kim_');
    buffers.ensureOpen(userId, networkId, '#kim');
    buffers.ensureOpen(userId, otherNet, 'kim');
    buffers.ensureOpen(stranger, strangerNet, 'kim');
    const kim = idOf('kim');
    const theirs = buffers.getBuffer(stranger, strangerNet, 'kim')!.id;
    const server = buffers.ensureServerBuffer(networkId)!.id;

    expect(mergeBuffers(userId, kim, kim)).toEqual({ refused: 'same_buffer' });
    expect(mergeBuffers(userId, kim, 999_999)).toEqual({ refused: 'not_found' });
    // Someone else's buffer is not found, in either seat.
    expect(mergeBuffers(userId, theirs, kim)).toEqual({ refused: 'not_found' });
    expect(mergeBuffers(userId, kim, theirs)).toEqual({ refused: 'not_found' });
    expect(mergeBuffers(userId, idOf('kim', otherNet), kim)).toEqual({
      refused: 'different_network',
    });
    expect(mergeBuffers(userId, idOf('#kim'), kim)).toEqual({ refused: 'kind' });
    // The server buffer is not a conversation.
    expect(mergeBuffers(userId, server, idOf('kim_'))).toEqual({ refused: 'kind' });
    expect(mergeBuffers(userId, idOf('kim_'), server)).toEqual({ refused: 'kind' });
    // A refusal changes nothing.
    expect(idOf('kim')).toBe(kim);
    expect(buffers.getBuffer(stranger, strangerNet, 'kim')!.id).toBe(theirs);
    expect(buffers.getBuffer(userId, networkId, 'kim_')).toBeDefined();
  });
});

// #1698: the name a user gave a channel is keyed by the channel's name, so it
// moves where the buffer's name does. A person's metadata stays with the nick.
describe('a channel’s own name follows the channel', () => {
  let meta: typeof import('./nickMetadata.js');
  let merge: typeof import('./renameBuffer.js').mergeBuffers;
  const name = (nick: string) => meta.getNickMetadata({ userId, networkId, nick });
  const give = (nick: string, value: string) =>
    meta.setNickMetadata({ userId, networkId, nick, key: 'display-name', value });
  const id = (target: string) => buffers.getBuffer(userId, networkId, target)!.id;

  beforeAll(async () => {
    meta = await import('./nickMetadata.js');
    ({ mergeBuffers: merge } = await import('./renameBuffer.js'));
  });

  it('through a rename, a change of case, and a change of spelling', () => {
    buffers.ensureOpen(userId, networkId, '#named');
    give('#named', 'Side room');
    renameBuffer(userId, networkId, '#named', '#Named');
    expect(name('#named')).toEqual({ 'display-name': 'Side room' });
    renameBuffer(userId, networkId, '#Named', '&moved');
    expect(name('#named')).toEqual({});
    expect(name('&moved')).toEqual({ 'display-name': 'Side room' });
    // One channel under rfc1459, two names to SQLite's NOCASE.
    renameBuffer(userId, networkId, '&moved', '#br[a]');
    renameBuffer(userId, networkId, '#br[a]', '#br{a}');
    expect(name('#br[a]')).toEqual({});
    expect(name('#br{a}')).toEqual({ 'display-name': 'Side room' });
  });

  it('a name already held under the new name stays, and the old one goes', () => {
    buffers.ensureOpen(userId, networkId, '#from');
    buffers.ensureOpen(userId, networkId, '#onto');
    give('#from', 'From');
    give('#onto', 'Onto');
    expect(renameBuffer(userId, networkId, '#from', '#onto')).toMatchObject({ merged: true });
    expect(name('#onto')).toEqual({ 'display-name': 'Onto' });
    expect(name('#from')).toEqual({});
  });

  it('through a /merge: the surviving channel keeps its own, else takes the other’s', () => {
    for (const t of ['#m1', '#m2', '#m3', '#m4']) buffers.ensureOpen(userId, networkId, t);
    give('#m1', 'One');
    merge(userId, id('#m1'), id('#m2'));
    expect(name('#m2')).toEqual({ 'display-name': 'One' });
    expect(name('#m1')).toEqual({});
    give('#m3', 'Three');
    give('#m4', 'Four');
    merge(userId, id('#m3'), id('#m4'));
    expect(name('#m4')).toEqual({ 'display-name': 'Four' });
    expect(name('#m3')).toEqual({});
  });

  it('a person’s stays with the nick', () => {
    buffers.ensureOpen(userId, networkId, 'zoe');
    give('zoe', 'Zoë');
    renameBuffer(userId, networkId, 'zoe', 'zoe_');
    expect(name('zoe')).toEqual({ 'display-name': 'Zoë' });
    expect(name('zoe_')).toEqual({});
  });
});
