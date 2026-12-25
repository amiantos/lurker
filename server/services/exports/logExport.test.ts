// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import yauzl from 'yauzl';
import type { User } from '../../db/users.js';
import type { Network } from '../../db/networks.js';
import type { LogScope } from './logExport.js';
import { compileIgnoreRules, type CompiledIgnoreRule } from '../../../shared/ignoreMatch.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

let db: typeof import('../../db/index.js').default;
let messages: typeof import('../../db/messages.js');
let logs: typeof import('./logExport.js');

let alice: User;
let bob: User;
let libera: Network;
let oftc: Network;
let bobNet: Network;
let lurkerId: number;
let bobBufferId: number;
let ignoreTroll: CompiledIgnoreRule[];

// 18:04:05 in Chicago (UTC-6 in December), the next day in UTC.
const T = '2026-12-10T00:04:05.000Z';
const at = (seconds: number) => new Date(Date.parse(T) + seconds * 1000).toISOString();

beforeAll(async () => {
  db = (await import('../../db/index.js')).default;
  messages = await import('../../db/messages.js');
  logs = await import('./logExport.js');
  const { createUser } = await import('../../db/users.js');
  const { createNetwork } = await import('../../db/networks.js');

  ignoreTroll = compileIgnoreRules([
    {
      mask: 'troll!*@*',
      channels: null,
      pattern: null,
      patternKind: 'substr',
      levels: ['ALL'],
      isExcept: false,
      expiresAt: null,
    },
  ] as Parameters<typeof compileIgnoreRules>[0]);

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
  // Stored before anyone ignored troll: the rules as they stand now decide.
  say(libera.id, '#lurker', { nick: 'troll', text: 'ignore me' }, 3);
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
  say(
    libera.id,
    '#lurker',
    {
      type: 'mode',
      nick: 'dave',
      text: '+v carol',
      extra: { modes: [{ mode: '+v', param: 'carol', kind: 'prefix' }] },
    },
    10,
  );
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
  await logs.buildLogZip(
    db,
    buffers,
    { timeZone: 'America/Chicago', ignoreRules: () => ignoreTroll, ...opts },
    sink,
    onProgress,
  );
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
        // troll's line is not here, and the deleted one keeps no words.
        '[2026-12-09 18:04:09] <carol> message deleted by dave: oops',
        '[2026-12-09 18:04:10] <carol:@#lurker> ops only',
        '[2026-12-09 18:04:11] -- carol is now carol2',
        '[2026-12-09 18:04:12] <-- eve kicked by dave (bye)',
        '[2026-12-09 18:04:13] <carol> still here',
        '[2026-12-09 18:04:15] -- dave gave voice to carol (+v)',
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

  it('writes a mode change as its letters when the words are turned off', async () => {
    const files = await exportLogs(
      alice.id,
      { kind: 'buffer', bufferId: lurkerId },
      { modeWords: false },
    );
    expect(files.get('Libera/#lurker.txt')).toContain('-- dave set +v carol\n');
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
    // Stored lines read: the one an ignore rule hides is read and not written.
    // First the count, before any line is read.
    expect(seen.map(([p]) => p)).toEqual([0, 3, 6, 9, 10, 10]);
    expect(seen.every(([, total]) => total === 10)).toBe(true);
  });

  it('hides by the ignore rules as they stand, and never the user’s own line', async () => {
    const scope: LogScope = { kind: 'buffer', bufferId: lurkerId };
    const none = await exportLogs(alice.id, scope, { ignoreRules: () => [] });
    expect(none.get('Libera/#lurker.txt')).toContain('<troll> ignore me\n');

    const own = messages.insertMessage({
      networkId: oftc.id,
      target: '#own',
      time: at(0),
      type: 'message',
      nick: 'troll',
      text: 'mine, under an ignored nick',
      self: true,
    }).bufferId;
    const files = await exportLogs(alice.id, { kind: 'buffer', bufferId: own });
    expect(files.get('OFTC/#own.txt')).toContain('<troll> mine, under an ignored nick\n');
  });

  it('writes lines by time, as the list shows them, not as they were stored (#1283)', async () => {
    const say = (seconds: number, text: string, type = 'message') =>
      messages.insertMessage({
        networkId: oftc.id,
        target: '#replay',
        time: at(seconds),
        type,
        nick: 'carol',
        text: type === 'join' ? null : text,
      }).bufferId;
    const bufferId = say(0, 'before the drop');
    say(600, '', 'join');
    // Fetched after the rejoin: stored last, said first.
    say(300, 'while away');
    say(301, 'still away');
    say(601, 'back');
    const files = await exportLogs(alice.id, { kind: 'buffer', bufferId }, { pageSize: 2 });
    expect(files.get('OFTC/#replay.txt')!.split('\n').slice(1, -1)).toEqual([
      '[2026-12-09 18:04:05] <carol> before the drop',
      '[2026-12-09 18:09:05] <carol> while away',
      '[2026-12-09 18:09:06] <carol> still away',
      '[2026-12-09 18:14:05] --> carol joined',
      '[2026-12-09 18:14:06] <carol> back',
    ]);
  });

  it('names who a relay bot spoke for, as the list does', async () => {
    const say = (nick: string, text: string, extra: Record<string, unknown> = {}) =>
      messages.insertMessage({
        networkId: oftc.id,
        target: '#bridged',
        time: at(0),
        type: 'message',
        nick,
        text,
        ...extra,
      });
    const bufferId = say('bridge', '[Discord] <erin> hi from afar').bufferId;
    say('bridge', 'not an envelope');
    say('bridge', '<frank> gone soon', { msgid: 'r1' });
    say('carol', '<erin> quoting, not relaying');
    // A /me, spelled out in a message and sent as a real action (#1684).
    say('bridge', '[Discord] * erin waves');
    say('bridge', '<frank> shrugs', { type: 'action' });
    say('bridge', 'reconnects', { type: 'action' });
    // IRCv3 RELAYMSG (#1700): the network named the speaker, no mark needed.
    const by = { bot: 'ergobridge', nick: 'gina', source: 'web' };
    say('gina/web', '<erin> quoted, whole', { extra: { relay: by } });
    say('gina/web', 'nods', { type: 'action', extra: { relay: by } });
    messages.redactMessage({
      networkId: oftc.id,
      bufferId,
      msgid: 'r1',
      by: 'bridge',
      time: at(1),
    });
    const files = await exportLogs(
      alice.id,
      { kind: 'buffer', bufferId },
      { relayMark: (_networkId, nick) => (nick === 'bridge' ? { pattern: '', source: '' } : null) },
    );
    expect(files.get('OFTC/#bridged.txt')!.split('\n').slice(1, -1)).toEqual([
      '[2026-12-09 18:04:05] <erin> [Discord] hi from afar',
      '[2026-12-09 18:04:05] <bridge> not an envelope',
      // The bot deleted it for frank: named by who sent it, so "by" no one.
      '[2026-12-09 18:04:05] <frank> message deleted',
      '[2026-12-09 18:04:05] <carol> <erin> quoting, not relaying',
      '[2026-12-09 18:04:05] * erin [Discord] waves',
      '[2026-12-09 18:04:05] * frank shrugs',
      '[2026-12-09 18:04:05] * bridge reconnects',
      '[2026-12-09 18:04:05] <gina> [web] <erin> quoted, whole',
      '[2026-12-09 18:04:05] * gina [web] nods',
    ]);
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

  it('counts the stored lines it will read', async () => {
    const buffers = logs.listLogBuffers(db, alice.id, { kind: 'network', networkId: libera.id });
    expect(await logs.countLogLines(db, buffers)).toBe(13);
    expect(logs.hasLogLines(db, buffers)).toBe(true);
    expect(logs.hasLogLines(db, [])).toBe(false);
  });

  // Archiver starts every stream it is handed at once, so the buffers are
  // handed over one at a time: a later buffer's rows are not read while an
  // earlier one is still being written.
  it('reads one buffer at a time', async () => {
    const starts: number[] = [];
    const seen: number[] = [];
    await exportLogs(
      alice.id,
      { kind: 'network', networkId: libera.id },
      {
        pageSize: 2,
        // Asked once per buffer, as its reader is made.
        ignoreRules: () => {
          starts.push(seen.at(-1) ?? 0);
          return [];
        },
      },
      (processed) => seen.push(processed),
    );
    // #CASE (1 line), #a/b (1), #lurker (10), dave (1): each starts where the last ended.
    expect(starts).toEqual([0, 1, 2, 12]);
  });

  it('fails, and stops reading, when the destination does', async () => {
    const { Writable } = await import('stream');
    const broken = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('disk full'));
      },
    });
    const buffers = logs.listLogBuffers(db, alice.id, { kind: 'all' });
    await expect(logs.buildLogZip(db, buffers, { pageSize: 1 }, broken)).rejects.toThrow(
      'disk full',
    );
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
      buffer(8, 1, 'Libera', 'aux'),
      buffer(9, 3, 'con', 'NUL.bak'),
      buffer(10, 1, 'Libera', 'auxiliary'),
    ]);
    expect([...names.values()]).toEqual([
      'Libera/#Chan.txt',
      'Libera/#chan (2).txt',
      'Libera/#a_b.txt',
      'Libera/#a_b (2).txt',
      'libera (2)/#chan.txt',
      'Libera/server.txt',
      'Libera/_.txt',
      // Windows keeps these names for devices, whatever the extension.
      'Libera/_aux.txt',
      '_con/_NUL.bak.txt',
      'Libera/auxiliary.txt',
    ]);
  });
});

describe('a merge still draining (#1307)', () => {
  it('reads the absorbed row alongside the buffer it is moving to, each line once', async () => {
    const say = (target: string, seconds: number, text: string) =>
      messages.insertMessage({
        networkId: oftc.id,
        target,
        time: at(seconds),
        type: 'message',
        nick: target,
        text,
      }).bufferId;
    // Two rows for one person, each with lines from the same stretch of time.
    const old = say('oldnick', 0, 'old 0');
    const kept = say('newnick', 1, 'new 1');
    for (const n of [2, 4, 6, 8]) say('oldnick', n, `old ${n}`);
    for (const n of [3, 5, 7, 9]) say('newnick', n, `new ${n}`);
    db.prepare(`UPDATE buffers SET merged_into = ? WHERE id = ?`).run(kept, old);
    try {
      const expected = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${n % 2 ? 'new' : 'old'} ${n}`);
      for (const pageSize of [2, 3, 100]) {
        const files = await exportLogs(alice.id, { kind: 'buffer', bufferId: kept }, { pageSize });
        expect([...files.keys()]).toEqual(['OFTC/newnick.txt']);
        const said = files
          .get('OFTC/newnick.txt')!
          .split('\n')
          .slice(1, -1)
          .map((line) => line.replace(/^.*> /, ''));
        expect(said, `page size ${pageSize}`).toEqual(expected);
      }
      // The absorbed row is not a buffer of its own.
      const all = await exportLogs(alice.id, { kind: 'network', networkId: oftc.id });
      expect([...all.keys()]).not.toContain('OFTC/oldnick.txt');
    } finally {
      db.prepare(`UPDATE buffers SET merged_into = NULL WHERE id = ?`).run(old);
    }
  });
});

describe('the page read', () => {
  // In (time, id) order off the per-buffer time index, with no sort: a sort
  // would read the whole buffer before the LIMIT could stop it.
  it('walks the per-buffer time index without a sort', () => {
    const detail = (
      db.prepare(`EXPLAIN QUERY PLAN ${logs.logPageSql(2000)}`).all(1, '', 0) as Array<{
        detail: string;
      }>
    )
      .map((r) => r.detail)
      .join(' | ');
    expect(detail).toMatch(/USING INDEX idx_messages_buf_time \(buffer_id=\? AND time>\?\)/);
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
