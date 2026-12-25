// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { PassThrough } from 'stream';
import Database from 'better-sqlite3';
import type { LurkerTestAgent } from '../test-utils/testApp.js';
import type { Express } from 'express';
import {
  setupTestDb,
  createTestApp,
  createAuthedAgent,
  createAnonAgent,
} from '../test-utils/testApp.js';
import type { User } from '../db/users.js';
import type { Network } from '../db/networks.js';

const ctx = setupTestDb('routes-exports');

let app: Express;
let aliceAgent: LurkerTestAgent;
let bobAgent: LurkerTestAgent;
let alice: User;
let bob: User;
let aliceNet: Network;

let buildExportZip: typeof import('../services/exports/exportService.js').buildExportZip;

// Build an export buffer to attach to the import tests. A one-shot read on a
// throwaway connection — no concurrent writers, so a readonly handle is fine.
async function exportToBuffer(userId: number, includeMessages: boolean): Promise<Buffer> {
  const reader = new Database(ctx.dbPath, { readonly: true });
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (c: Buffer) => chunks.push(c));
  try {
    await buildExportZip(reader, userId, { includeMessages }, sink);
  } finally {
    reader.close();
  }
  return Buffer.concat(chunks);
}

function waitForStatus(
  agent: LurkerTestAgent,
  want: string,
  timeoutMs = 5000,
  latest = '/api/exports/latest',
): Promise<any> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      const res = await agent.get(latest);
      const job = res.body.job;
      if (job && (job.status === want || job.status === 'error')) return resolve(job);
      if (Date.now() - started > timeoutMs) return reject(new Error(`timeout waiting for ${want}`));
      setTimeout(tick, 15);
    };
    void tick();
  });
}

beforeAll(async () => {
  const { createUser } = await import('../db/users.js');
  const { createNetwork } = await import('../db/networks.js');
  const { insertMessage } = await import('../db/messages.js');
  const { exportsRouter, importRouter } = await import('./exports.js');
  ({ buildExportZip } = await import('../services/exports/exportService.js'));

  alice = createUser('exports-alice');
  bob = createUser('exports-bob');
  aliceNet = createNetwork(alice.id, {
    name: 'libera',
    host: 'irc.libera.chat',
    port: 6697,
    tls: true,
    nick: 'alice',
  })!;
  for (let i = 0; i < 3; i += 1) {
    insertMessage({
      networkId: aliceNet.id,
      target: '#general',
      time: new Date().toISOString(),
      type: 'message',
      nick: 'alice',
      text: `msg ${i}`,
      self: i % 2 === 0,
    });
  }
  app = createTestApp({ '/api/exports': exportsRouter, '/api/imports': importRouter });
  aliceAgent = await createAuthedAgent(app, alice.id);
  bobAgent = await createAuthedAgent(app, bob.id);
});

afterAll(() => {
  ctx.cleanup();
});

describe('GET /api/exports/preview', () => {
  it('requires auth', async () => {
    const res = await createAnonAgent(app).get('/api/exports/preview');
    expect(res.status).toBe(401);
  });

  it('returns row counts for both settings-only and with-messages', async () => {
    const res = await aliceAgent.get('/api/exports/preview');
    expect(res.status).toBe(200);
    expect(res.body.username).toBe('exports-alice');
    const so = (Object.values(res.body.settingsOnly) as number[]).reduce((s, n) => s + n, 0);
    const wm = (Object.values(res.body.withMessages) as number[]).reduce((s, n) => s + n, 0);
    expect(wm).toBeGreaterThanOrEqual(so);
  });

  // #649: the pane needs this to refuse an over-limit archive at file-pick, so
  // the user isn't told minutes into an upload that could never finish.
  describe('maxImportBytes', () => {
    afterEach(() => {
      delete process.env.LURKER_MAX_UPLOAD_MB;
    });

    it('is the full 500 MB import limit when no transport ceiling is declared', async () => {
      const res = await aliceAgent.get('/api/exports/preview');
      expect(res.body.maxImportBytes).toBe(500 * 1024 * 1024);
    });

    // The regression this split exists to prevent: transportCapBytes() reports an
    // UNSET ceiling as the upload path's 200 MB hard cap, so clamping to it would
    // have quietly cut every self-hoster's import limit from 500 MB to 200 MB.
    it('is never lowered to the upload hard cap by an unset ceiling', async () => {
      const res = await aliceAgent.get('/api/exports/preview');
      expect(res.body.maxImportBytes).toBeGreaterThan(200 * 1024 * 1024);
    });

    it('drops to the declared transport ceiling when the operator sets one', async () => {
      process.env.LURKER_MAX_UPLOAD_MB = '100';
      const res = await aliceAgent.get('/api/exports/preview');
      expect(res.body.maxImportBytes).toBe(100 * 1_000_000 - 64 * 1024);
    });
  });
});

describe('export job flow', () => {
  it('requires auth to start', async () => {
    const res = await createAnonAgent(app).post('/api/exports').send({ include_messages: true });
    expect(res.status).toBe(401);
  });

  it('starts a build, finishes it, and serves the artifact', async () => {
    const start = await aliceAgent.post('/api/exports').send({ include_messages: true });
    expect(start.status).toBe(202);
    expect(['pending', 'running', 'done']).toContain(start.body.job.status);
    const jobId = start.body.job.id;

    const done = await waitForStatus(aliceAgent, 'done');
    expect(done.status).toBe('done');
    expect(done.id).toBe(jobId);
    expect(done.byteSize).toBeGreaterThan(0);
    expect(done.downloadable).toBe(true);

    const dl = await aliceAgent
      .get(`/api/exports/${jobId}/download`)
      .buffer(true)
      .parse((stream, cb) => {
        const chunks: Buffer[] = [];
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(dl.status).toBe(200);
    expect(dl.headers['content-disposition']).toMatch(/attachment/);
    expect((dl.body as Buffer).slice(0, 2).toString()).toBe('PK');
  });

  it("refuses to download another user's export", async () => {
    const start = await aliceAgent.post('/api/exports').send({ include_messages: false });
    const jobId = start.body.job.id;
    await waitForStatus(aliceAgent, 'done');
    const res = await bobAgent.get(`/api/exports/${jobId}/download`);
    expect(res.status).toBe(404);
  });
});

describe('chat log export (#1335)', () => {
  const waitForLogs = (agent: LurkerTestAgent) =>
    waitForStatus(agent, 'done', 5000, '/api/exports/logs/latest');

  async function generalBufferId(): Promise<number> {
    const { resolveBufferIdByNetwork } = await import('../db/bufferResolve.js');
    return resolveBufferIdByNetwork(aliceNet.id, '#general')!;
  }

  it('requires auth, and a scope it knows', async () => {
    const anon = await createAnonAgent(app).post('/api/exports/logs').send({ scope: 'all' });
    expect(anon.status).toBe(401);
    for (const body of [{}, { scope: 'everything' }, { scope: 'buffer' }, { scope: 'network' }]) {
      const res = await aliceAgent.post('/api/exports/logs').send(body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('bad_scope');
    }
  });

  it('builds one buffer’s log and serves it as a zip', async () => {
    const bufferId = await generalBufferId();
    const start = await aliceAgent.post('/api/exports/logs').send({ scope: 'buffer', bufferId });
    expect(start.status).toBe(202);
    expect(start.body.job.kind).toBe('logs');
    expect(start.body.job.scope).toBe('buffer');
    expect(start.body.job.scopeLabel).toBe('#general on libera');

    const done = await waitForLogs(aliceAgent);
    expect(done.id).toBe(start.body.job.id);
    expect(done.processed).toBe(3);
    expect(done.filename).toMatch(/^lurker-logs-exports-alice-#general-\d{8}\.zip$/);
    // A week, where the .lurk (which holds passwords) keeps a day.
    const days = (new Date(done.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);

    const dl = await aliceAgent
      .get(`/api/exports/${done.id}/download`)
      .buffer(true)
      .parse((stream, cb) => {
        const chunks: Buffer[] = [];
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(dl.status).toBe(200);
    expect(dl.headers['content-disposition']).toMatch(/attachment/);
    expect((dl.body as Buffer).slice(0, 2).toString()).toBe('PK');

    const other = await bobAgent.get(`/api/exports/${done.id}/download`);
    expect(other.status).toBe(404);
  });

  it('is a job of its own: neither kind replaces or reports as the other', async () => {
    const account = await aliceAgent.post('/api/exports').send({ include_messages: false });
    await waitForStatus(aliceAgent, 'done');
    const logs = await aliceAgent
      .post('/api/exports/logs')
      .send({ scope: 'network', networkId: aliceNet.id });
    expect(logs.body.job.scopeLabel).toBe('libera');
    await waitForLogs(aliceAgent);

    const latestAccount = (await aliceAgent.get('/api/exports/latest')).body.job;
    const latestLogs = (await aliceAgent.get('/api/exports/logs/latest')).body.job;
    expect(latestAccount.id).toBe(account.body.job.id);
    expect(latestAccount.kind).toBe('account');
    expect(latestLogs.id).toBe(logs.body.job.id);
    // The .lurk outlived the logs build that finished after it.
    const dl = await aliceAgent.get(`/api/exports/${latestAccount.id}/download`);
    expect(dl.status).toBe(200);
  });

  it('keeps only the newest logs export', async () => {
    const first = await aliceAgent.post('/api/exports/logs').send({ scope: 'all' });
    await waitForLogs(aliceAgent);
    const second = await aliceAgent.post('/api/exports/logs').send({ scope: 'all' });
    expect(second.body.job.scopeLabel).toBe('all networks');
    await waitForLogs(aliceAgent);
    expect(second.body.job.id).not.toBe(first.body.job.id);
    const gone = await aliceAgent.get(`/api/exports/${first.body.job.id}/download`);
    expect(gone.status).toBe(404);
  });

  it('says so when the scope is not the caller’s, or holds nothing', async () => {
    const bufferId = await generalBufferId();
    const notMine = await bobAgent.post('/api/exports/logs').send({ scope: 'buffer', bufferId });
    expect(notMine.status).toBe(404);
    const notMyNet = await bobAgent
      .post('/api/exports/logs')
      .send({ scope: 'network', networkId: aliceNet.id });
    expect(notMyNet.status).toBe(404);
    const nothing = await bobAgent.post('/api/exports/logs').send({ scope: 'all' });
    expect(nothing.status).toBe(409);
    expect(nothing.body.code).toBe('nothing_to_export');
    expect((await bobAgent.get('/api/exports/logs/latest')).body.job).toBeNull();
  });
});

describe('POST /api/imports', () => {
  it('requires a file', async () => {
    const res = await aliceAgent.post('/api/imports');
    expect(res.status).toBe(400);
  });

  // #649: without this the body dies at the proxy with a connection reset the
  // client can't interpret, because Express never sees the request at all.
  it('refuses an archive over the declared transport ceiling with a real 413', async () => {
    process.env.LURKER_MAX_UPLOAD_MB = '1';
    try {
      const big = Buffer.alloc(2 * 1024 * 1024, 0x7a);
      const res = await aliceAgent
        .post('/api/imports')
        .attach('archive', big, { filename: 'big.lurk' });
      expect(res.status).toBe(413);
      expect(res.body.code).toBe('archive_too_large');
      // 1 decimal MB minus the multipart envelope = 934,464 bytes = 0.891 MiB,
      // reported rounded DOWN so the number named is one the user can actually hit.
      expect(res.body.error).toBe('archive exceeds 0.8 MB');
    } finally {
      delete process.env.LURKER_MAX_UPLOAD_MB;
    }
  });

  it('rejects a non-zip body with code=not_a_zip', async () => {
    const res = await aliceAgent
      .post('/api/imports')
      .attach('archive', Buffer.from('hello not a zip'), { filename: 'fake.lurk' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('not_a_zip');
  });

  it('refuses import when the account already has data', async () => {
    const buf = await exportToBuffer(alice.id, true);
    const res = await aliceAgent
      .post('/api/imports')
      .attach('archive', buf, { filename: 'export.lurk' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('account_not_empty');
  });

  it('round-trips an export into a fresh account', async () => {
    const { createUser } = await import('../db/users.js');
    const carol = createUser('exports-carol');
    const carolAgent = await createAuthedAgent(app, carol.id);
    const buf = await exportToBuffer(alice.id, true);
    const ircManager = (await import('../services/irc/ircManager.js')).default;
    const announced: unknown[] = [];
    const onChanged = (change: unknown) => announced.push(change);
    ircManager.on('network-changed', onChanged);

    let res;
    try {
      res = await carolAgent
        .post('/api/imports')
        .attach('archive', buf, { filename: 'alice.lurk' });
    } finally {
      ircManager.off('network-changed', onChanged);
    }
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);

    const { listNetworksForUser } = await import('../db/networks.js');
    const { listMessages } = await import('../db/messages.js');
    const carolNets = listNetworksForUser(carol.id);
    expect(carolNets.length).toBe(1);
    expect(carolNets[0].name).toBe('libera');
    const carolMsgs = listMessages(carolNets[0].id, '#general', { limit: 100 });
    expect(carolMsgs.length).toBe(3);
    // A bouncer client already attached to the empty account hears of them.
    expect(announced).toEqual([{ userId: carol.id, networkId: carolNets[0].id }]);
  });
});
