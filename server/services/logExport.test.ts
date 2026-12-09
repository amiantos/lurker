// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import yauzl from 'yauzl';
import type { User } from '../db/users.js';
import type { Network } from '../db/networks.js';
import type { LogScope } from './logExport.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

let db: typeof import('../db/index.js').default;
let messages: typeof import('../db/messages.js');
let logs: typeof import('./logExport.js');

let alice: User;
let bob: User;
let libera: Network;
let oftc: Network;
let bobNet: Network;
let lurkerId: number;
let bobBufferId: number;

// 18:04:05 in Chicago (UTC-6 in December), the next day in UTC.
const T = '2026-12-10T00:04:05.000Z';
const at = (seconds: number) => new Date(Date.parse(T) + seconds * 1000).toISOString();

beforeAll(async () => {
  db = (await import('../db/index.js')).default;
  messages = await import('../db/messages.js');
  logs = await import('./logExport.js');
  const { createUser } = await import('../db/users.js');
  const { createNetwork } = await import('../db/networks.js');

  alice = createUser('logs-alice');
  bob = createUser('logs-bob');
  const net = (userId: number, name: string) =>
    createNetwork(userId, { name, host: 'irc.example', port: 6697, tls: true, nick: 'me' })!;
  libera = net(alice.id, 'Libera');
  oftc = net(alice.id, 'OFTC');
  bobNet = net(bob.id, 'Libera');

  const say = (networkId: number, target: string, row: Record<string, unknown>, n = 0) =>
    messages.insertMessage({
      networkId,
      target,
      time: at(n),
      type: 'message',
      nick: 'carol',
      ...row,
    } as Parameters<typeof messages.insertMessage>[0]);

  lurkerId = say(libera.id, '#lurker', {
    type: 'join',
    userhost: 'carol!c@example.org',
    extra: { account: 'carol_acct' },
  }).bufferId;
  say(libera.id, '#lurker', { text: 'hello \x02there\x02', msgid: 'm1' }, 1);
  say(libera.id, '#lurker', { type: 'action', nick: 'dave', text: 'waves' }, 2);
  say(libera.id, '#lurker', { nick: 'troll', text: 'ignore me', fromIgnored: true }, 3);
  say(libera.id, '#lurker', { text: 'a secret', msgid: 'm2' }, 4);
  say(libera.id, '#lurker', { text: 'ops only', extra: { statusmsg: '@' } }, 5);
  say(libera.id, '#lurker', { type: 'nick', extra: { newNick: 'carol2' } }, 6);
  say(
    libera.id,
    '#lurker',
    { type: 'kick', nick: 'dave', text: 'bye', extra: { kicked: 'eve' } },
    7,
  );
  // A key a network could send that only the columns may say.
  say(libera.id, '#lurker', { text: 'still here', extra: { redaction: { by: 'x', time: T } } }, 8);
  messages.redactMessage({
    networkId: libera.id,
    bufferId: lurkerId,
    msgid: 'm2',
    by: 'dave',
    reason: 'oops',
    time: at(9),
  });

  say(libera.id, 'dave', { nick: 'dave', text: 'psst' });
  say(libera.id, '#a/b', { text: 'slash' });
  say(libera.id, '#CASE', { text: 'upper' });
  say(oftc.id, '#debian', { text: 'apt' });
  bobBufferId = say(bobNet.id, '#lurker', { text: 'bob only' }).bufferId;
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function readZip(buffer: Buffer): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err);
      const out = new Map<string, string>();
      zip.on('entry', (entry) => {
        zip.openReadStream(entry, (e, stream) => {
          if (e || !stream) return reject(e);
          const chunks: Buffer[] = [];
          stream.on('data', (c: Buffer) => chunks.push(c));
          stream.on('end', () => {
            out.set(entry.fileName, Buffer.concat(chunks).toString('utf8'));
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => resolve(out));
      zip.readEntry();
    });
  });
}

async function exportLogs(
  userId: number,
  scope: LogScope,
  opts: Parameters<typeof logs.buildLogZip>[2] = {},
  onProgress?: (processed: number, total: number) => void,
): Promise<Map<string, string>> {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (c: Buffer) => chunks.push(c));
  const buffers = logs.listLogBuffers(db, userId, scope);
  await logs.buildLogZip(db, buffers, { timeZone: 'America/Chicago', ...opts }, sink, onProgress);
  return readZip(Buffer.concat(chunks));
}

describe('one buffer', () => {
  it('writes every stored line as the list words it, dated in the user’s zone', async () => {
    const files = await exportLogs(alice.id, { kind: 'buffer', bufferId: lurkerId });
    expect([...files.keys()]).toEqual(['Libera/#lurker.txt']);
    expect(files.get('Libera/#lurker.txt')).toBe(
      [
        '--- #lurker on Libera, times in America/Chicago ---',
        '[2026-12-09 18:04:05] --> carol joined',
        '[2026-12-09 18:04:06] <carol> hello there',
        '[2026-12-09 18:04:07] * dave waves',
        // The ignored line is not here, and the deleted one keeps no words.
        '[2026-12-09 18:04:09] <carol> message deleted by dave: oops',
        '[2026-12-09 18:04:10] <carol:@#lurker> ops only',
        '[2026-12-09 18:04:11] -- carol is now carol2',
        '[2026-12-09 18:04:12] <-- eve kicked by dave (bye)',
        '[2026-12-09 18:04:13] <carol> still here',
        '',
      ].join('\n'),
    );
  });

  it('adds the host and account the list would, by the same settings', async () => {
    const files = await exportLogs(
      alice.id,
      { kind: 'buffer', bufferId: lurkerId },
      { showEventHost: true, showJoinAccount: true },
    );
    expect(files.get('Libera/#lurker.txt')).toContain(
      '--> carol [carol_acct] (c@example.org) joined\n',
    );
  });

  it('falls back to the server’s zone when the setting holds none', async () => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(logs.logTimeZone('')).toBe(zone);
    expect(logs.logTimeZone('Not/AZone')).toBe(zone);
    expect(logs.logTimeZone('Europe/Berlin')).toBe('Europe/Berlin');
  });

  it('reads in pages, every line once and in order, reporting as it goes', async () => {
    const whole = await exportLogs(alice.id, { kind: 'buffer', bufferId: lurkerId });
    const seen: Array<[number, number]> = [];
    const paged = await exportLogs(
      alice.id,
      { kind: 'buffer', bufferId: lurkerId },
      { pageSize: 3 },
      (processed, total) => seen.push([processed, total]),
    );
    expect(paged.get('Libera/#lurker.txt')).toBe(whole.get('Libera/#lurker.txt'));
    expect(seen.map(([p]) => p)).toEqual([3, 6, 8, 8]);
    expect(seen.every(([, total]) => total === 8)).toBe(true);
  });

  it('is nothing for a buffer that is someone else’s', () => {
    expect(logs.listLogBuffers(db, alice.id, { kind: 'buffer', bufferId: bobBufferId })).toEqual(
      [],
    );
    expect(logs.listLogBuffers(db, alice.id, { kind: 'network', networkId: bobNet.id })).toEqual(
      [],
    );
  });
});

describe('a network, and all of them', () => {
  it('writes a file per buffer of the network, with names a filesystem takes', async () => {
    const files = await exportLogs(alice.id, { kind: 'network', networkId: libera.id });
    expect([...files.keys()].sort()).toEqual([
      'Libera/#CASE.txt',
      'Libera/#a_b.txt',
      'Libera/#lurker.txt',
      'Libera/dave.txt',
    ]);
    expect(files.get('Libera/dave.txt')).toContain('<dave> psst\n');
  });

  it('writes a folder per network, and only the user’s own', async () => {
    const files = await exportLogs(alice.id, { kind: 'all' });
    expect([...files.keys()]).toContain('OFTC/#debian.txt');
    expect([...files.values()].join('')).not.toContain('bob only');
    const bobs = await exportLogs(bob.id, { kind: 'all' });
    expect([...bobs.keys()]).toEqual(['Libera/#lurker.txt']);
  });

  it('counts the lines it will write', () => {
    const buffers = logs.listLogBuffers(db, alice.id, { kind: 'network', networkId: libera.id });
    expect(logs.countLogLines(db, buffers)).toBe(11);
  });
});

describe('logFileNames', () => {
  const buffer = (id: number, networkId: number, networkName: string, target: string) => ({
    id,
    networkId,
    networkName,
    target,
    kind: target.startsWith(':server:') ? 'server' : 'channel',
  });

  it('keeps apart names that a filesystem would fold together', () => {
    const names = logs.logFileNames([
      buffer(1, 1, 'Libera', '#Chan'),
      buffer(2, 1, 'Libera', '#chan'),
      buffer(3, 1, 'Libera', '#a/b'),
      buffer(4, 1, 'Libera', '#a:b'),
      buffer(5, 2, 'libera', '#chan'),
      buffer(6, 1, 'Libera', ':server:1'),
      buffer(7, 1, 'Libera', '..'),
    ]);
    expect([...names.values()]).toEqual([
      'Libera/#Chan.txt',
      'Libera/#chan (2).txt',
      'Libera/#a_b.txt',
      'Libera/#a_b (2).txt',
      'libera (2)/#chan.txt',
      'Libera/server.txt',
      'Libera/_.txt',
    ]);
  });
});

describe('a merge still draining (#1307)', () => {
  it('writes the absorbed row’s lines first, under the buffer they are moving to', async () => {
    const old = messages.insertMessage({
      networkId: oftc.id,
      target: 'oldnick',
      time: at(-60),
      type: 'message',
      nick: 'oldnick',
      text: 'before the rename',
    }).bufferId;
    const kept = messages.insertMessage({
      networkId: oftc.id,
      target: 'newnick',
      time: at(0),
      type: 'message',
      nick: 'newnick',
      text: 'after it',
    }).bufferId;
    db.prepare(`UPDATE buffers SET merged_into = ? WHERE id = ?`).run(kept, old);
    try {
      const files = await exportLogs(alice.id, { kind: 'network', networkId: oftc.id });
      expect([...files.keys()].sort()).toEqual(['OFTC/#debian.txt', 'OFTC/newnick.txt']);
      expect(files.get('OFTC/newnick.txt')).toBe(
        [
          '--- newnick on OFTC, times in America/Chicago ---',
          '[2026-12-09 18:03:05] <oldnick> before the rename',
          '[2026-12-09 18:04:05] <newnick> after it',
          '',
        ].join('\n'),
      );
    } finally {
      db.prepare(`UPDATE buffers SET merged_into = NULL WHERE id = ?`).run(old);
    }
  });
});

describe('the page read', () => {
  // In id order off the per-buffer index, with no sort: a sort would read the
  // whole buffer before the LIMIT could stop it.
  it('walks the per-buffer index without a sort', () => {
    const detail = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id, target, time, type, nick, text, userhost, extra,
                  redacted_at, redacted_by, redact_reason
           FROM messages
           WHERE buffer_id = ? AND id > ? AND from_ignored = 0
           ORDER BY id ASC LIMIT 2000`,
        )
        .all(1, 0) as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join(' | ');
    expect(detail).toMatch(/USING INDEX idx_messages_buf_unread/);
    expect(detail).not.toMatch(/TEMP B-TREE/);
  });
});

describe('buildLogFilename', () => {
  it('names the user, what was exported, and the day', () => {
    const name = logs.buildLogFilename('brad', '#lurker');
    expect(name).toMatch(/^lurker-logs-brad-#lurker-\d{8}\.zip$/);
    expect(logs.buildLogFilename('a b', '../x y')).toMatch(/^lurker-logs-a_b-__x_y-\d{8}\.zip$/);
  });
});
