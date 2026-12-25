// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The `s3` byte cache through the route, against a stub bucket that records what
// it was sent. Only the decoder (a stub without the SSRF guard, so loopback origins
// are reachable) and the bucket are stand-ins. The signature is asserted as a scheme,
// not recomputed.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import type { LurkerTestAgent } from '../test-utils/testApp.js';
import { setupTestDb, createTestApp, createAuthedAgent } from '../test-utils/testApp.js';
import { startStubDecoder, type StubDecoder } from '../test-utils/stubDecoder.js';

const ctx = setupTestDb('routes-link-preview-s3cache');

interface Put {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

let puts: Put[] = [];
/** Keyed by request path. */
let objects = new Map<string, { body: Buffer; contentType: string; storedAt?: number }>();
/** The bucket omits Last-Modified, so a cold read cannot date the object. */
let bucketOmitsLastModified = false;
let bucketRejects = false;
/** Reads carry no Content-Length, as a proxy in front of a bucket can send them. */
let bucketOmitsLength = false;
/** Reads answer with headers promising a huge body, then send nothing. */
let bucketStallsAfterHeaders = false;

let bucket: http.Server;
let bucketBase: string;

const BUCKET_NAME = 'previews-bucket';
const PREFIX = 'previews';
const CDN = 'https://cdn.example.com';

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
  // Started before the cache config is read: the config resolves once per process
  // and has to point at a real port.
  bucket = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      puts.push({ method: req.method || '', url: req.url || '', headers: req.headers, body });
      if (req.method === 'PUT') {
        if (bucketRejects) {
          res.writeHead(403).end('denied');
          return;
        }
        objects.set(req.url || '', {
          body,
          contentType: String(req.headers['content-type'] || ''),
          storedAt: Date.now(),
        });
        res.writeHead(200).end();
        return;
      }
      if (req.method === 'GET') {
        if (bucketStallsAfterHeaders) {
          // Nothing ends this response; the client has to walk away.
          res.writeHead(200, { 'content-type': 'image/png', 'content-length': '999999999' });
          // node holds headers until the first write or `end()`. Unflushed, the client
          // blocks on the status line, a different stall from the one under test.
          res.flushHeaders();
          return;
        }
        const held = objects.get(req.url || '');
        if (!held) {
          res.writeHead(404).end('no such key');
          return;
        }
        if (bucketOmitsLength) {
          // No content-length and no explicit framing: node sends it chunked.
          res.writeHead(200, { 'content-type': held.contentType });
          res.end(held.body);
          return;
        }
        // S3 and R2 both send `Last-Modified`, and `lookup`'s cold read fails closed
        // without it.
        res.writeHead(200, {
          'content-type': held.contentType,
          'content-length': String(held.body.length),
          ...(bucketOmitsLastModified
            ? {}
            : { 'last-modified': new Date(held.storedAt ?? Date.now()).toUTCString() }),
        });
        res.end(held.body);
        return;
      }
      if (req.method === 'DELETE') {
        objects.delete(req.url || '');
        res.writeHead(204).end();
        return;
      }
      res.writeHead(405).end();
    });
  });
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve));
  bucketBase = `http://127.0.0.1:${(bucket.address() as AddressInfo).port}`;

  process.env.LURKER_PREVIEW_CACHE_MODE = 's3';
  process.env.LURKER_PREVIEW_CACHE_S3_ENDPOINT = bucketBase;
  process.env.LURKER_PREVIEW_CACHE_S3_BUCKET = BUCKET_NAME;
  process.env.LURKER_PREVIEW_CACHE_S3_ACCESS_KEY_ID = 'test-key-id';
  process.env.LURKER_PREVIEW_CACHE_S3_SECRET_ACCESS_KEY = 'test-secret';
  process.env.LURKER_PREVIEW_CACHE_S3_PUBLIC_BASE_URL = CDN;
  process.env.LURKER_PREVIEW_CACHE_S3_PREFIX = PREFIX;
  process.env.LURKER_PREVIEW_CACHE_DIR = path.join(ctx.tmpDir, 'preview-staging');

  const { createUser } = await import('../db/users.js');
  ({ mintProxyToken } = await import('../services/media/mediaProxyToken.js'));
  ({ countCached } = await import('../db/previewCache.js'));
  ({ whenStoresSettle, byteCacheKey } = await import('../services/previewCache/index.js'));
  const router = (await import('./linkPreview.js')).default;

  const alice = createUser('alice-s3cache');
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
  // `close()` alone waits on the stalled response a test left open.
  bucket.closeAllConnections();
  await new Promise<void>((resolve) => bucket.close(() => resolve()));
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('LURKER_PREVIEW_CACHE')) delete process.env[k];
  }
  ctx.cleanup();
});

beforeEach(async () => {
  // Stores are fire-and-forget: without the drain, a write from the previous test
  // lands in this one's clean state.
  await whenStoresSettle();
  originHits = 0;
  puts = [];
  objects = new Map();
  bucketRejects = false;
  bucketOmitsLength = false;
  bucketOmitsLastModified = false;
  bucketStallsAfterHeaders = false;
  const { default: db } = await import('../db/index.js');
  db.prepare('DELETE FROM preview_cache').run();
  // The absent-key memo is module state and outlives the DB wipe.
  const { resetAbsentMemoForTests } = await import('../services/previewCache/index.js');
  resetAbsentMemoForTests();
});

const keyPathFor = (originPath: string): string =>
  `/${BUCKET_NAME}/${PREFIX}/${byteCacheKey(`${base}${originPath}`)}`;

/**
 * `puts` records every method, and `lookup` probes the bucket before the origin,
 * so an uncached URL costs a GET (404) and then a PUT.
 */
const writes = (): Put[] => puts.filter((p) => p.method === 'PUT');

describe('the s3 byte cache, end to end', () => {
  it('PUTs the object to <bucket>/<prefix>/<key>, signed, and records it', async () => {
    servePng();
    const first = await agent.get(`/api/link-preview/media/${tokenFor('/stored.png')}`);
    expect(first.status).toBe(200);
    expect(Buffer.from(first.body).equals(PNG)).toBe(true);
    await whenStoresSettle();

    expect(writes()).toHaveLength(1);
    const put = writes()[0]!;
    // Catches a PUT changed to POST.
    expect(put.method).toBe('PUT');
    expect(put.url).toBe(keyPathFor('/stored.png'));
    expect(put.body.equals(PNG)).toBe(true);
    expect(String(put.headers.authorization)).toMatch(/^AWS4-HMAC-SHA256 Credential=test-key-id\//);
    expect(put.headers['content-type']).toBe('image/png');
    expect(countCached()).toBe(1);
  });

  it('stores the hardening headers object storage can actually replay', async () => {
    // The browser fetches a cached object directly, so it sees only the headers
    // signed onto the object. Object storage stores and replays just these.
    servePng();
    await agent.get(`/api/link-preview/media/${tokenFor('/headers.png')}`);
    await whenStoresSettle();

    const put = writes()[0]!;
    expect(put.headers['content-disposition']).toBe('inline');
    // Not the uploader's year-long `immutable`: a URL-keyed cache points at different
    // bytes over time, and deleting an object has to un-serve it.
    expect(put.headers['cache-control']).toBe('public, max-age=86400');
    expect(put.headers['cache-control']).not.toMatch(/immutable/);
  });

  it('mints the CDN URL in the descriptor once the object is stored', async () => {
    servePng();
    const imageUrl = `${base}/minted.png`;

    const cold = await agent.post('/api/link-preview/resolve').send({ urls: [imageUrl] });
    expect(cold.status).toBe(200);
    expect(cold.body.previews[0].src).toMatch(/^\/api\/link-preview\/media\//);

    // The cache is only ever populated by a read through the proxy.
    await agent.get(`/api/link-preview/media/${mintProxyToken(imageUrl)}`);
    await whenStoresSettle();
    expect(countCached()).toBe(1);

    const warm = await agent.post('/api/link-preview/resolve').send({ urls: [imageUrl] });
    expect(warm.status).toBe(200);
    expect(warm.body.previews[0].src).toBe(`${CDN}/${PREFIX}/${byteCacheKey(imageUrl)}`);
  });

  it('leaves NO ROW when the bucket refuses the write', async () => {
    // A row for an object that does not exist makes `publicByteUrl` mint a public
    // URL that 404s. Catches deleting the status check in openS3Write.
    bucketRejects = true;
    servePng();
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/denied.png')}`);
    // A bucket failure never reaches the reader.
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body).equals(PNG)).toBe(true);
    await whenStoresSettle();

    expect(puts.some((p) => p.method === 'PUT')).toBe(true);
    expect(countCached()).toBe(0);
  });

  it('leaves no staging file behind, whether the write lands or fails', async () => {
    // The staging file is invisible to the index and to eviction.
    const stagingDir = process.env.LURKER_PREVIEW_CACHE_DIR!;
    servePng();
    await agent.get(`/api/link-preview/media/${tokenFor('/kept.png')}`);
    await whenStoresSettle();

    bucketRejects = true;
    await agent.get(`/api/link-preview/media/${tokenFor('/dropped.png')}`);
    await whenStoresSettle();

    const stray = fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : [];
    expect(stray).toEqual([]);
  });

  it('serves a proxy request for a stored object from the BUCKET, not the origin', async () => {
    // A client holding a descriptor minted before the store landed still arrives at
    // the proxy.
    servePng();
    const token = tokenFor('/reread.png');
    await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();
    expect(originHits).toBe(1);

    const second = await agent.get(`/api/link-preview/media/${token}`);
    expect(second.status).toBe(200);
    expect(Buffer.from(second.body).equals(PNG)).toBe(true);
    // The uncached path returns the same bytes, so the origin count is the proof.
    expect(originHits).toBe(1);
    expect(puts.some((p) => p.method === 'GET')).toBe(true);
  });

  it('repairs the row and re-fetches when the object has been deleted from the bucket', async () => {
    // A bucket lifecycle rule deletes objects the cell cannot observe, so a 404 on a
    // proxy read has to forget the row.
    servePng();
    const token = tokenFor('/vanished.png');
    await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();
    expect(countCached()).toBe(1);

    objects.clear(); // the lifecycle rule, or a human with the console open

    // The origin fails too: with it healthy the re-store rewrites the row, so a
    // forgotten row and a kept one look identical.
    handler = (_req, res) => res.writeHead(404).end();

    const after = await agent.get(`/api/link-preview/media/${token}`);
    expect(after.status).toBe(404);
    expect(originHits).toBe(2);
    await whenStoresSettle();
    expect(countCached()).toBe(0);

    servePng();
    const healed = await agent.get(`/api/link-preview/media/${token}`);
    expect(healed.status).toBe(200);
    expect(Buffer.from(healed.body).equals(PNG)).toBe(true);
    await whenStoresSettle();
    expect(countCached()).toBe(1);
  });

  it('does not mint a CDN URL for a row past its age bound', async () => {
    // The bucket lifecycle rule (30 days) deletes objects unobserved; a row that
    // outlived its object would mint a public URL that 404s.
    servePng();
    const imageUrl = `${base}/ageing.png`;
    await agent.get(`/api/link-preview/media/${mintProxyToken(imageUrl)}`);
    await whenStoresSettle();

    const warm = await agent.post('/api/link-preview/resolve').send({ urls: [imageUrl] });
    expect(warm.body.previews[0].src).toBe(`${CDN}/${PREFIX}/${byteCacheKey(imageUrl)}`);

    // The bound is twenty-five days.
    const { default: db } = await import('../db/index.js');
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare('UPDATE preview_cache SET created_at = ?').run(old);

    const stale = await agent.post('/api/link-preview/resolve').send({ urls: [imageUrl] });
    // Falls back to the proxy: minting for an object that may be gone cannot self-heal.
    expect(stale.body.previews[0].src).toMatch(/^\/api\/link-preview\/media\//);
  });

  it('stays a miss, not an error, when the bucket is unreachable', async () => {
    const { resetCacheConfigForTests } = await import('../services/previewCache/index.js');
    const realEndpoint = process.env.LURKER_PREVIEW_CACHE_S3_ENDPOINT!;
    // A closed port rather than a bogus host, which would test DNS failure instead.
    const dead = http.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const deadPort = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));

    process.env.LURKER_PREVIEW_CACHE_S3_ENDPOINT = `http://127.0.0.1:${deadPort}`;
    resetCacheConfigForTests();
    try {
      servePng();
      const res = await agent.get(`/api/link-preview/media/${tokenFor('/nobucket.png')}`);
      expect(res.status).toBe(200);
      expect(Buffer.from(res.body).equals(PNG)).toBe(true);
      await whenStoresSettle();
      expect(countCached()).toBe(0);
    } finally {
      process.env.LURKER_PREVIEW_CACHE_S3_ENDPOINT = realEndpoint;
      resetCacheConfigForTests();
    }
  });

  it('does not cache a video, and mints no CDN URL for one', async () => {
    const MP4 = Buffer.alloc(2048, 7);
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(MP4.length) });
      res.end(MP4);
    };
    const token = tokenFor('/clip.mp4');
    await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();
    expect(countCached()).toBe(0);
    expect(puts.some((p) => p.method === 'PUT')).toBe(false);
  });
});

describe('resource bounds and diagnostics', () => {
  it('declines a store rather than queueing when too many are already in flight', async () => {
    // `mediaPool` does not cover this: the route calls `commit` without awaiting and
    // frees its pool slot on the response's `close`, so the hash and the PUT run
    // outside the pool, each pinning a staged file and a socket.
    const { openS3Write, storesInFlightForTests } = await import('../services/previewCache/s3.js');
    const { cacheConfig } = await import('../services/previewCache/index.js');
    const cfg = cacheConfig();
    if (cfg.mode !== 's3') throw new Error('unreachable');

    // Released in a finally: the counter is module state with no reset seam, so a
    // skipped abort would starve every later store test in this file.
    const opened = [];
    try {
      for (let i = 0; i < 16; i++) {
        const w = await openS3Write(cfg, `bound-${i}`);
        expect(`writer ${i}: ${w ? 'open' : 'refused'}`).toBe(`writer ${i}: open`);
        if (w) opened.push(w);
      }
      expect(storesInFlightForTests()).toBe(16);
      // Refused, not queued: a queue would bound sockets and not files.
      expect(await openS3Write(cfg, 'bound-over')).toBeNull();
    } finally {
      for (const w of opened) await w.abort();
    }
    expect(storesInFlightForTests()).toBe(0);
    const after = await openS3Write(cfg, 'bound-after');
    expect(after).not.toBeNull();
    await after!.abort();
  });

  it('declines a bucket read that arrives without a Content-Length', async () => {
    // `headers.get()` returns null for an absent header and `Number(null)` is 0,
    // which passes a `Number.isFinite` check and any cap.
    servePng();
    const token = tokenFor('/unframed-read.png');
    await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();
    expect(originHits).toBe(1);

    bucketOmitsLength = true;
    const after = await agent.get(`/api/link-preview/media/${token}`);
    expect(after.status).toBe(200);
    expect(Buffer.from(after.body).equals(PNG)).toBe(true);
    // Without the guard this is 1: served from a body nothing had bounded.
    expect(originHits).toBe(2);
  });

  it('walks away from an over-cap body instead of reading it to discard it', async () => {
    // The stub promises ~1 GB and then sends nothing: cancelling the body returns at
    // once, while reading it blocks until the 30 s request timeout, past vitest's 5 s
    // default.
    servePng();
    const token = tokenFor('/stalling-bucket.png');
    await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();
    expect(originHits).toBe(1);

    bucketStallsAfterHeaders = true;
    const started = Date.now();
    const after = await agent.get(`/api/link-preview/media/${token}`);
    const elapsed = Date.now() - started;

    expect(after.status).toBe(200);
    expect(Buffer.from(after.body).equals(PNG)).toBe(true);
    expect(originHits).toBe(2);
    expect(`${elapsed < 3000 ? 'prompt' : 'blocked'}`).toBe('prompt');
  });

  it('sweeps rows left behind by a backend that is no longer configured', async () => {
    // `lookup` forgets a foreign row only when that exact key is requested, and after
    // a mode switch nothing requests it.
    const { sweepPreviewCache } = await import('../services/previewCache/index.js');
    const { recordCached, countCached } = await import('../db/previewCache.js');

    recordCached({ key: 'leftover-local', backend: 'local', contentType: 'image/png', size: 10 });
    recordCached({ key: 'current-s3', backend: 's3', contentType: 'image/png', size: 10 });
    expect(countCached()).toBe(2);

    await sweepPreviewCache();
    expect(countCached()).toBe(1);
  });

  it('says something when the bucket refuses every store, instead of failing silently', async () => {
    // Config validation only proves the env vars are present; a wrong secret or bucket
    // name still resolves to an `s3` mode where every store fails.
    const { resetWarnThrottleForTests } = await import('../services/previewCache/s3.js');
    // The warn throttle is global and a minute long, so an earlier test in this file
    // would silence this one.
    resetWarnThrottleForTests();
    const warns: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((m) => void warns.push(String(m)));
    try {
      bucketRejects = true;
      servePng();
      await agent.get(`/api/link-preview/media/${tokenFor('/loud.png')}`);
      await whenStoresSettle();
      expect(warns.some((w) => w.includes('[preview-cache]') && w.includes('403'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * An object in the bucket that the index cannot name: every object between the row's
 * age bound and the bucket's lifecycle rule, and every object another cell stored.
 * lurker#776.
 */
describe('finding cached bytes the index cannot name', () => {
  it('serves an object whose row has aged out, without going back to the origin', async () => {
    servePng();
    expect((await agent.get(`/api/link-preview/media/${tokenFor('/aged.png')}`)).status).toBe(200);
    await whenStoresSettle();
    expect(countCached()).toBe(1);
    const settled = originHits;

    // Ages the row only; the object stays in the bucket.
    const { default: db } = await import('../db/index.js');
    db.prepare(
      `UPDATE preview_cache SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')`,
    ).run();

    const again = await agent.get(`/api/link-preview/media/${tokenFor('/aged.png')}`);
    expect(again.status).toBe(200);
    expect(Buffer.from(again.body).equals(PNG)).toBe(true);
    expect(originHits).toBe(settled);
  });

  it('serves an object another cell stored, for which this cell has no row at all', async () => {
    // The fleet shares one bucket but each cell keeps its own SQLite index.
    objects.set(keyPathFor('/foreign.png'), { body: PNG, contentType: 'image/png' });
    expect(countCached()).toBe(0);
    servePng();
    const before = originHits;

    const res = await agent.get(`/api/link-preview/media/${tokenFor('/foreign.png')}`);
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body).equals(PNG)).toBe(true);
    expect(originHits).toBe(before);
  });

  it('does NOT record a row for a cold hit', async () => {
    objects.set(keyPathFor('/norow.png'), { body: PNG, contentType: 'image/png' });
    expect((await agent.get(`/api/link-preview/media/${tokenFor('/norow.png')}`)).status).toBe(200);
    await whenStoresSettle();
    // `recordCached` stamps `created_at` with now, and a cold read does not know the
    // object's age: the row could outlive the lifecycle deletion and `publicByteUrl`
    // would mint a URL that 404s.
    expect(countCached()).toBe(0);
  });

  it('falls through to the origin when the bucket really does not have it', async () => {
    servePng();
    const before = originHits;
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/absent.png')}`);
    expect(res.status).toBe(200);
    // The probe must not turn a miss into two origin fetches.
    expect(originHits).toBe(before + 1);
  });

  it('refuses a cold object past the age bound, judged on the object itself', async () => {
    // The cold path has no row, so the object's `Last-Modified` carries the age bound.
    objects.set(keyPathFor('/ancient.png'), {
      body: PNG,
      contentType: 'image/png',
      storedAt: Date.now() - 30 * 24 * 60 * 60 * 1000,
    });
    servePng();
    const before = originHits;

    const res = await agent.get(`/api/link-preview/media/${tokenFor('/ancient.png')}`);
    expect(res.status).toBe(200);
    expect(originHits).toBe(before + 1);
  });

  it('refuses a cold object the bucket will not date', async () => {
    // Fails closed: without Last-Modified the age is unknowable and must not read as
    // fresh. S3 and R2 both send it.
    bucketOmitsLastModified = true;
    objects.set(keyPathFor('/undated.png'), { body: PNG, contentType: 'image/png' });
    servePng();
    const before = originHits;

    expect((await agent.get(`/api/link-preview/media/${tokenFor('/undated.png')}`)).status).toBe(
      200,
    );
    expect(originHits).toBe(before + 1);
  });

  it('does not re-probe the bucket for a key it has already said it lacks', async () => {
    // The origin forbids storing, so no row is written and the memo alone can stop the
    // second probe. With a storable image the second bucket GET would be an ordinary
    // cache hit.
    handler = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(PNG.length),
        'cache-control': 'no-store',
      });
      res.end(PNG);
    };
    const gets = (): number =>
      puts.filter((p) => p.method === 'GET' && p.url === keyPathFor('/nostore.png')).length;

    await agent.get(`/api/link-preview/media/${tokenFor('/nostore.png')}`);
    await whenStoresSettle();
    expect(countCached()).toBe(0);
    expect(gets()).toBe(1);

    await agent.get(`/api/link-preview/media/${tokenFor('/nostore.png')}`);
    await whenStoresSettle();
    expect(gets()).toBe(1);
  });

  it('refuses cold bytes that are not an image, however the object is labelled', async () => {
    // With no row, the stored Content-Type is only a claim by whatever wrote the key;
    // the signature is the only evidence.
    objects.set(keyPathFor('/liar.png'), {
      body: Buffer.from('<!doctype html><script>alert(1)</script>'),
      contentType: 'image/png',
    });
    servePng();
    const before = originHits;

    const res = await agent.get(`/api/link-preview/media/${tokenFor('/liar.png')}`);
    // The client gets the origin's PNG, never the bucket's HTML.
    expect(originHits).toBe(before + 1);
    expect(Buffer.from(res.body).equals(PNG)).toBe(true);
  });
});

/**
 * An origin can pass every check on the bytes (signature, length, framing) while its
 * Cache-Control says not to keep them.
 */
describe('the origin’s own caching instruction', () => {
  const serveWith = (cacheControl: string, body = PNG): void => {
    handler = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(body.length),
        'cache-control': cacheControl,
      });
      res.end(body);
    };
  };

  it('serves but does not store a placeholder the origin marked max-age=0', async () => {
    serveWith('public, max-age=0');
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/placeholder.png')}`);
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body).equals(PNG)).toBe(true);

    await whenStoresSettle();
    expect(writes()).toHaveLength(0);
    expect(countCached()).toBe(0);
  });

  it.each(['no-store', 'no-cache', 'private, max-age=600'])(
    'does not store under %s',
    async (cc) => {
      serveWith(cc);
      await agent.get(`/api/link-preview/media/${tokenFor(`/${cc.replace(/\W/g, '')}.png`)}`);
      await whenStoresSettle();
      expect(countCached()).toBe(0);
    },
  );

  it('still stores what the origin says is cacheable', async () => {
    // Positive control: a guard that refuses everything passes every test above.
    serveWith('public, max-age=21600, immutable');
    expect((await agent.get(`/api/link-preview/media/${tokenFor('/real.png')}`)).status).toBe(200);
    await whenStoresSettle();
    expect(writes()).toHaveLength(1);
    expect(countCached()).toBe(1);
  });

  it('still stores when the origin says nothing at all', async () => {
    // Many image hosts send no Cache-Control.
    servePng();
    expect((await agent.get(`/api/link-preview/media/${tokenFor('/silent.png')}`)).status).toBe(
      200,
    );
    await whenStoresSettle();
    expect(countCached()).toBe(1);
  });
});
