// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The `dropper` byte cache through the route. Only the far ends are mocked: a
// stub decoder without the address guard, so a loopback origin is reachable, a
// stub dropper server, and global fetch as the CDN in the read-back tests,
// since config validation refuses an http public base URL.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import type { LurkerTestAgent } from '../test-utils/testApp.js';
import { setupTestDb, createTestApp, createAuthedAgent } from '../test-utils/testApp.js';
import { startStubDecoder, type StubDecoder } from '../test-utils/stubDecoder.js';

const ctx = setupTestDb('routes-link-preview-droppercache');

interface Stored {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

let stores: Stored[] = [];
let dropperRejects = false;
/** Answers stores with a URL from a different layout: the KEY_PREFIX or
 *  wrong-base misconfiguration. */
let dropperWrongLayout = false;

let dropper: http.Server;
let dropperBase: string;

const API_KEY = 'test-upload-key';
const CDN = 'https://cdn.example.com/previews';

let stub: StubDecoder;
let app: Express;
let agent: LurkerTestAgent;
let mintProxyToken: typeof import('../services/media/mediaProxyToken.js').mintProxyToken;
let countCached: typeof import('../db/previewCache.js').countCached;
let whenStoresSettle: typeof import('../services/previewCache/index.js').whenStoresSettle;
let byteCacheKey: typeof import('../services/previewCache/index.js').byteCacheKey;

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
let handler: Handler;
let origin: http.Server;
let base: string;
let originHits = 0;

const tokenFor = (p: string): string => mintProxyToken(`${base}${p}`);

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function servePng(body = PNG): void {
  handler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(body.length) });
    res.end(body);
  };
}

beforeAll(async () => {
  stub = await startStubDecoder();
  // The real decoder answers direct media by echoing the URL back as `imageUrl`.
  stub.onResolve = (url) => ({
    status: 'ok',
    meta: { kind: 'image', imageUrl: url, mime: 'image/png' },
  });
  // Started before the cache config is read: the config is resolved once per
  // process and has to point at a real port.
  dropper = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      stores.push({ method: req.method || '', url: req.url || '', headers: req.headers, body });
      if (req.method === 'POST' && req.url === '/api/previews') {
        if (dropperRejects) {
          res
            .writeHead(500, { 'content-type': 'application/json' })
            .end('{"error":"storage error"}');
          return;
        }
        // The real dropper answers with the stored key's public URL, which the
        // cell checks against its own mint before recording.
        const match = /name="key"\r?\n\r?\n([0-9a-f]{64})/.exec(body.toString('latin1'));
        const storedKey = match ? match[1] : 'unparsed';
        const url = dropperWrongLayout
          ? `https://cdn.example.com/uploads/previews/${storedKey}`
          : `${CDN}/${storedKey}`;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => dropper.listen(0, '127.0.0.1', resolve));
  dropperBase = `http://127.0.0.1:${(dropper.address() as AddressInfo).port}`;

  process.env.LURKER_PREVIEW_CACHE_MODE = 'dropper';
  process.env.LURKER_PREVIEW_CACHE_DROPPER_URL = dropperBase;
  process.env.LURKER_PREVIEW_CACHE_DROPPER_API_KEY = API_KEY;
  process.env.LURKER_PREVIEW_CACHE_DROPPER_PUBLIC_BASE_URL = CDN;
  process.env.LURKER_PREVIEW_CACHE_DIR = path.join(ctx.tmpDir, 'preview-staging');

  const { createUser } = await import('../db/users.js');
  ({ mintProxyToken } = await import('../services/media/mediaProxyToken.js'));
  ({ countCached } = await import('../db/previewCache.js'));
  ({ whenStoresSettle, byteCacheKey } = await import('../services/previewCache/index.js'));
  const router = (await import('./linkPreview.js')).default;

  const alice = createUser('alice-droppercache');
  app = createTestApp({ '/api/link-preview': router });
  agent = await createAuthedAgent(app, alice.id);

  origin = http.createServer((req, res) => {
    originHits++;
    handler(req, res);
  });
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
  base = `http://localhost:${(origin.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await stub.close();
  await new Promise<void>((resolve) => origin.close(() => resolve()));
  dropper.closeAllConnections();
  await new Promise<void>((resolve) => dropper.close(() => resolve()));
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('LURKER_PREVIEW_CACHE')) delete process.env[k];
  }
  ctx.cleanup();
});

beforeEach(async () => {
  // Drains before clearing: stores are fire-and-forget, so a write from the
  // previous test can still be in flight and land in this one's clean state.
  await whenStoresSettle();
  originHits = 0;
  stores = [];
  dropperRejects = false;
  dropperWrongLayout = false;
  const { default: db } = await import('../db/index.js');
  db.prepare('DELETE FROM preview_cache').run();
});

describe('the dropper byte cache, end to end', () => {
  it('POSTs the bytes to /api/previews with the key part FIRST, Bearer-keyed, and records a row', async () => {
    servePng();
    const first = await agent.get(`/api/link-preview/media/${tokenFor('/stored.png')}`);
    expect(first.status).toBe(200);
    expect(Buffer.from(first.body).equals(PNG)).toBe(true);
    await whenStoresSettle();

    expect(stores).toHaveLength(1);
    const store = stores[0]!;
    expect(store.method).toBe('POST');
    expect(store.url).toBe('/api/previews');
    expect(store.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(String(store.headers['content-type'])).toMatch(/^multipart\/form-data; boundary=/);
    // Fleet logs attribute preview traffic by User-Agent, as they do uploads.
    expect(String(store.headers['user-agent'])).toContain('Lurker');

    const raw = store.body.toString('latin1');
    const key = byteCacheKey(`${base}/stored.png`);
    // The key part must arrive before the file so the dropper's parser has
    // req.body.key populated.
    const keyAt = raw.indexOf('name="key"');
    const fileAt = raw.indexOf('name="file"');
    expect(keyAt).toBeGreaterThan(-1);
    expect(fileAt).toBeGreaterThan(-1);
    expect(keyAt).toBeLessThan(fileAt);
    expect(raw).toContain(key);
    expect(raw).toContain('Content-Type: image/png');
    expect(store.body.includes(PNG)).toBe(true);

    expect(countCached()).toBe(1);
  });

  it('mints the CDN URL in the descriptor once the object is stored', async () => {
    // The URL is a pure function of config + key; the dropper's response body
    // is not consulted to mint it.
    servePng();
    const imageUrl = `${base}/minted.png`;

    const cold = await agent.post('/api/link-preview/resolve').send({ urls: [imageUrl] });
    expect(cold.status).toBe(200);
    expect(cold.body.previews[0].src).toMatch(/^\/api\/link-preview\/media\//);

    await agent.get(`/api/link-preview/media/${mintProxyToken(imageUrl)}`);
    await whenStoresSettle();
    expect(countCached()).toBe(1);

    const warm = await agent.post('/api/link-preview/resolve').send({ urls: [imageUrl] });
    expect(warm.status).toBe(200);
    expect(warm.body.previews[0].src).toBe(`${CDN}/${byteCacheKey(imageUrl)}`);
  });

  it('leaves NO ROW when the dropper refuses the store, and still serves the reader', async () => {
    // A row for an object that does not exist makes `publicByteUrl` mint a URL
    // that 404s for everyone, with no request reaching the cell to notice.
    dropperRejects = true;
    servePng();
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/denied.png')}`);
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body).equals(PNG)).toBe(true);
    await whenStoresSettle();

    expect(stores.some((s) => s.method === 'POST')).toBe(true);
    expect(countCached()).toBe(0);
  });

  it('refuses to record a store whose answered URL disagrees with the minted layout', async () => {
    // A KEY_PREFIX on the dropper, or a wrong PUBLIC_BASE_URL here, makes every
    // store succeed while every minted URL 404s.
    const { resetWarnThrottleForTests } = await import('../services/previewCache/inflight.js');
    resetWarnThrottleForTests();
    const warns: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((m) => void warns.push(String(m)));
    try {
      dropperWrongLayout = true;
      servePng();
      const res = await agent.get(`/api/link-preview/media/${tokenFor('/mislayout.png')}`);
      expect(res.status).toBe(200);
      await whenStoresSettle();
      expect(stores.some((s) => s.method === 'POST')).toBe(true);
      expect(countCached()).toBe(0);
      expect(warns.some((w) => w.includes('layout mismatch'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('leaves no staging file behind, whether the store lands or fails', async () => {
    const stagingDir = process.env.LURKER_PREVIEW_CACHE_DIR!;
    servePng();
    await agent.get(`/api/link-preview/media/${tokenFor('/kept.png')}`);
    await whenStoresSettle();

    dropperRejects = true;
    await agent.get(`/api/link-preview/media/${tokenFor('/dropped.png')}`);
    await whenStoresSettle();

    const stray = fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : [];
    expect(stray).toEqual([]);
  });

  it('serves a proxy request for a stored object from the CDN, not the origin', async () => {
    // A client holding a descriptor minted before the store landed still arrives
    // at the proxy. The origin path uses node:http, so the fetch spy sees only
    // the cache read.
    servePng();
    const token = tokenFor('/reread.png');
    await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();
    expect(originHits).toBe(1);

    const key = byteCacheKey(`${base}/reread.png`);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      expect(String(input)).toBe(`${CDN}/${key}`);
      return new Response(init?.method === 'HEAD' ? null : PNG, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(PNG.length) },
      });
    });
    try {
      const second = await agent.get(`/api/link-preview/media/${token}`);
      expect(second.status).toBe(200);
      expect(Buffer.from(second.body).equals(PNG)).toBe(true);
      expect(originHits).toBe(1);
      expect(fetchSpy.mock.calls.map(([, init]) => init?.method)).toEqual(['HEAD', 'GET']);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('repairs the row and re-fetches when the lifecycle rule has taken the object', async () => {
    // The bucket's 30-day lifecycle rule deletes objects unobserved; a proxy read
    // is the only time the cell learns one is gone. The origin 404s too, so the
    // forget is the only thing that could have emptied the table.
    servePng();
    const token = tokenFor('/vanished.png');
    await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();
    expect(countCached()).toBe(1);

    handler = (_req, res) => res.writeHead(404).end();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('gone', { status: 404 }));
    try {
      const after = await agent.get(`/api/link-preview/media/${token}`);
      expect(after.status).toBe(404);
      expect(originHits).toBe(2);
      await whenStoresSettle();
      expect(countCached()).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }

    servePng();
    const healed = await agent.get(`/api/link-preview/media/${token}`);
    expect(healed.status).toBe(200);
    await whenStoresSettle();
    expect(countCached()).toBe(1);
  });

  it('does not mint a CDN URL for a row past its age bound', async () => {
    // The row's bound is 25 days against the bucket rule's 30, so the row is
    // always the shorter-lived of the two.
    servePng();
    const imageUrl = `${base}/ageing.png`;
    await agent.get(`/api/link-preview/media/${mintProxyToken(imageUrl)}`);
    await whenStoresSettle();

    const warm = await agent.post('/api/link-preview/resolve').send({ urls: [imageUrl] });
    expect(warm.body.previews[0].src).toBe(`${CDN}/${byteCacheKey(imageUrl)}`);

    const { default: db } = await import('../db/index.js');
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare('UPDATE preview_cache SET created_at = ?').run(old);

    const stale = await agent.post('/api/link-preview/resolve').send({ urls: [imageUrl] });
    expect(stale.body.previews[0].src).toMatch(/^\/api\/link-preview\/media\//);
  });

  it('stays a miss, not an error, when the dropper is unreachable', async () => {
    const { resetCacheConfigForTests } = await import('../services/previewCache/index.js');
    const realUrl = process.env.LURKER_PREVIEW_CACHE_DROPPER_URL!;
    const dead = http.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const deadPort = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));

    process.env.LURKER_PREVIEW_CACHE_DROPPER_URL = `http://127.0.0.1:${deadPort}`;
    resetCacheConfigForTests();
    try {
      servePng();
      const res = await agent.get(`/api/link-preview/media/${tokenFor('/nodropper.png')}`);
      expect(res.status).toBe(200);
      expect(Buffer.from(res.body).equals(PNG)).toBe(true);
      await whenStoresSettle();
      expect(countCached()).toBe(0);
    } finally {
      process.env.LURKER_PREVIEW_CACHE_DROPPER_URL = realUrl;
      resetCacheConfigForTests();
    }
  });

  it('does not cache a video, and sends nothing to the dropper for one', async () => {
    const MP4 = Buffer.alloc(2048, 7);
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(MP4.length) });
      res.end(MP4);
    };
    await agent.get(`/api/link-preview/media/${tokenFor('/clip.mp4')}`);
    await whenStoresSettle();
    expect(countCached()).toBe(0);
    expect(stores).toHaveLength(0);
  });
});

describe('resource bounds and diagnostics', () => {
  it('declines a store rather than queueing when too many are already in flight', async () => {
    // The ceiling is shared with the s3 backend.
    const { openDropperWrite } = await import('../services/previewCache/dropper.js');
    const { storesInFlightForTests } = await import('../services/previewCache/inflight.js');
    const { cacheConfig } = await import('../services/previewCache/index.js');
    const cfg = cacheConfig();
    if (cfg.mode !== 'dropper') throw new Error('unreachable');

    // Slots are released in a finally: the counter is module state with no reset
    // seam, so a failure that skipped the aborts would pin the ceiling at 16 and
    // fail every later store test in this file.
    const opened = [];
    try {
      for (let i = 0; i < 16; i++) {
        const w = await openDropperWrite(cfg, `bound-${i}`);
        expect(`writer ${i}: ${w ? 'open' : 'refused'}`).toBe(`writer ${i}: open`);
        if (w) opened.push(w);
      }
      expect(storesInFlightForTests()).toBe(16);
      expect(await openDropperWrite(cfg, 'bound-over')).toBeNull();
    } finally {
      for (const w of opened) await w.abort();
    }
    expect(storesInFlightForTests()).toBe(0);
    const after = await openDropperWrite(cfg, 'bound-after');
    expect(after).not.toBeNull();
    await after!.abort();
  });

  it('readDropper declines a CDN read without a Content-Length, and only a 404 is "missing"', async () => {
    // Hand-built plain-http config: the route-level config refuses an http
    // public base. A missing Content-Length must not pass the cap as
    // `Number(null)`, which is 0.
    const { readDropper } = await import('../services/previewCache/dropper.js');

    let mode: 'ok' | 'no-length' | 'missing' | 'denied' | 'oversize' = 'ok';
    const methods: string[] = [];
    const cdn = http.createServer((req, res) => {
      methods.push(req.method || '');
      if (mode === 'missing') return void res.writeHead(404).end('no such key');
      if (mode === 'denied') return void res.writeHead(403).end('denied');
      if (mode === 'no-length') {
        res.writeHead(200, { 'content-type': 'image/png' });
        return void res.end(PNG);
      }
      if (mode === 'oversize') {
        // Headers promise far more than the cap, then silence: the client has
        // to give up on the declared length.
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': '999999999' });
        return void res.flushHeaders();
      }
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.length) });
      res.end(PNG);
    });
    await new Promise<void>((r) => cdn.listen(0, '127.0.0.1', r));
    const cfg = {
      mode: 'dropper' as const,
      url: 'http://127.0.0.1:1',
      apiKey: 'k',
      publicBaseUrl: `http://127.0.0.1:${(cdn.address() as AddressInfo).port}`,
      stagingDir: path.join(ctx.tmpDir, 'unit-staging'),
    };
    try {
      const ok = await readDropper(cfg, 'somekey', 1024 * 1024);
      expect(ok.kind === 'ok' && ok.body.equals(PNG)).toBe(true);
      expect(methods).toEqual(['HEAD', 'GET']);

      mode = 'no-length';
      expect((await readDropper(cfg, 'somekey', 1024 * 1024)).kind).toBe('error');

      // Only a 404 may forget an index row. Neither a missing nor a refused
      // object is asked for with a GET: a CDN
      // caches the 404 to a GET, and this read runs just before the store that
      // makes the same URL public.
      mode = 'missing';
      methods.length = 0;
      expect((await readDropper(cfg, 'somekey', 1024 * 1024)).kind).toBe('missing');
      mode = 'denied';
      expect((await readDropper(cfg, 'somekey', 1024 * 1024)).kind).toBe('error');
      expect(methods).toEqual(['HEAD', 'HEAD']);

      mode = 'oversize';
      const started = Date.now();
      const over = await readDropper(cfg, 'somekey', 1024 * 1024);
      expect(over.kind).toBe('error');
      // Reading the promised body would block until the 30 s request timeout.
      expect(`${Date.now() - started < 3000 ? 'prompt' : 'blocked'}`).toBe('prompt');
    } finally {
      cdn.closeAllConnections();
      await new Promise<void>((r) => cdn.close(() => r()));
    }
  });

  it('sweeps rows left behind by a backend that is no longer configured', async () => {
    const { sweepPreviewCache } = await import('../services/previewCache/index.js');
    const { recordCached, countCached } = await import('../db/previewCache.js');

    recordCached({ key: 'leftover-s3', backend: 's3', contentType: 'image/png', size: 10 });
    recordCached({
      key: 'current-dropper',
      backend: 'dropper',
      contentType: 'image/png',
      size: 10,
    });
    expect(countCached()).toBe(2);

    await sweepPreviewCache();
    // No bytes are deleted: the cell holds no delete capability, and the
    // lifecycle rule owns retention.
    expect(countCached()).toBe(1);
    expect(stores).toHaveLength(0);
  });

  it('says something when the dropper refuses every store, instead of failing silently', async () => {
    const { resetWarnThrottleForTests } = await import('../services/previewCache/inflight.js');
    resetWarnThrottleForTests();
    const warns: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((m) => void warns.push(String(m)));
    try {
      dropperRejects = true;
      servePng();
      await agent.get(`/api/link-preview/media/${tokenFor('/loud.png')}`);
      await whenStoresSettle();
      expect(warns.some((w) => w.includes('[preview-cache]') && w.includes('500'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
