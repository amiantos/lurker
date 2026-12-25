// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Its own file: the cache is configured from the environment and resolved once
// per process, so it cannot share a module registry with the uncached tests.
// The origin hit count is what tells a working cache from a working proxy.
// Only the address guard is relaxed, so a loopback origin is reachable.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import type { LurkerTestAgent } from '../test-utils/testApp.js';
import { setupTestDb, createTestApp, createAuthedAgent } from '../test-utils/testApp.js';
import { startStubDecoder, type StubDecoder } from '../test-utils/stubDecoder.js';

const ctx = setupTestDb('routes-link-preview-cache');
process.env.LURKER_PREVIEW_CACHE_MODE = 'local';
process.env.LURKER_PREVIEW_CACHE_DIR = path.join(ctx.tmpDir, 'preview-cache');

let stub: StubDecoder;
let app: Express;
let agent: LurkerTestAgent;
let mintProxyToken: typeof import('../services/media/mediaProxyToken.js').mintProxyToken;
let countCached: typeof import('../db/previewCache.js').countCached;
let whenStoresSettle: typeof import('../services/previewCache/index.js').whenStoresSettle;

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
let handler: Handler;
let origin: http.Server;
let base: string;
let originHits = 0;
/** Connections to the raw (unframed) origin, which is its own server. */
let rawHits = 0;

const tokenFor = (p: string): string => mintProxyToken(`${base}${p}`);

beforeAll(async () => {
  stub = await startStubDecoder();
  const { createUser } = await import('../db/users.js');
  ({ mintProxyToken } = await import('../services/media/mediaProxyToken.js'));
  ({ countCached } = await import('../db/previewCache.js'));
  ({ whenStoresSettle } = await import('../services/previewCache/index.js'));
  const router = (await import('./linkPreview.js')).default;

  const alice = createUser('alice-cache');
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
  delete process.env.LURKER_PREVIEW_CACHE_MODE;
  delete process.env.LURKER_PREVIEW_CACHE_DIR;
  ctx.cleanup();
});

beforeEach(async () => {
  // Drain before clearing: stores are fire-and-forget, so a write from the
  // previous test could land after the wipe and read as this test's entry.
  await whenStoresSettle();
  originHits = 0;
  rawHits = 0;
  const { default: db } = await import('../db/index.js');
  db.prepare('DELETE FROM preview_cache').run();
  fs.rmSync(process.env.LURKER_PREVIEW_CACHE_DIR!, { recursive: true, force: true });
});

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

describe('the byte cache, end to end', () => {
  it('fetches an image once and serves the second read from the cache', async () => {
    servePng();
    const token = tokenFor('/cached.png');

    const first = await agent.get(`/api/link-preview/media/${token}`);
    expect(first.status).toBe(200);
    expect(Buffer.from(first.body).equals(PNG)).toBe(true);
    expect(originHits).toBe(1);
    await whenStoresSettle();

    const second = await agent.get(`/api/link-preview/media/${token}`);
    expect(second.status).toBe(200);
    expect(originHits).toBe(1);
    expect(Buffer.from(second.body).equals(PNG)).toBe(true);
  });

  it('serves the cached copy with the same hardening headers as a live fetch', async () => {
    servePng();
    const token = tokenFor('/headers.png');
    const live = await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();
    const cached = await agent.get(`/api/link-preview/media/${token}`);
    expect(originHits).toBe(1);

    for (const h of [
      'content-type',
      'x-content-type-options',
      'content-security-policy',
      'content-disposition',
      'cross-origin-resource-policy',
      'cache-control',
    ]) {
      expect(`${h}: ${cached.headers[h]}`).toBe(`${h}: ${live.headers[h]}`);
    }
  });

  it('does not cache a video, however many times it is asked for', async () => {
    // Video is range-read and up to 64 MB, so it is never buffered for the cache.
    const MP4 = Buffer.alloc(2048, 7);
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(MP4.length) });
      res.end(MP4);
    };
    const token = tokenFor('/clip.mp4');
    await agent.get(`/api/link-preview/media/${token}`);
    await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();
    expect(originHits).toBe(2);
    expect(countCached()).toBe(0);
  });

  it('passes a RANGE request through and stores nothing from it', async () => {
    // A ranged read is neither answered from the cache nor allowed to populate it.
    handler = (req, res) => {
      if (req.headers.range) {
        res.writeHead(206, {
          'content-type': 'image/png',
          'content-range': `bytes 0-9/${PNG.length}`,
          'accept-ranges': 'bytes',
        });
        res.end(PNG.subarray(0, 10));
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG);
    };
    const token = tokenFor('/ranged.png');
    const ranged = await agent.get(`/api/link-preview/media/${token}`).set('Range', 'bytes=0-9');
    expect(ranged.status).toBe(206);
    await whenStoresSettle();
    expect(countCached()).toBe(0);

    const full = await agent.get(`/api/link-preview/media/${token}`);
    expect(full.status).toBe(200);
    expect(Buffer.from(full.body).equals(PNG)).toBe(true);
  });

  it('stores nothing when the origin dies mid-body, and re-fetches next time', async () => {
    // The store hangs off upstream `end`, the only signal of a complete object.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.length) });
      res.write(PNG.subarray(0, 10));
      // Destroyed on a later tick: in the same tick as the headers, safeRequest
      // rejects and the route never streams, so no partial body reaches the collector.
      setTimeout(() => res.destroy(), 60);
    };
    const token = tokenFor('/truncated.png');
    await agent.get(`/api/link-preview/media/${token}`).catch(() => undefined);
    await whenStoresSettle();
    expect(countCached()).toBe(0);

    servePng();
    const retry = await agent.get(`/api/link-preview/media/${token}`);
    expect(retry.status).toBe(200);
    expect(Buffer.from(retry.body).equals(PNG)).toBe(true);
  });

  it('refuses to cache a body framed only by the connection closing', async () => {
    // With no Content-Length and no chunked encoding, connection close is the
    // terminator, so node emits `end` with `complete: true` for a cut-short body.
    // A raw socket, because http.Server always frames its responses.
    const raw = net.createServer((sock) => {
      rawHits++;
      sock.write('HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nConnection: close\r\n\r\n');
      sock.write(PNG.subarray(0, 12));
      setTimeout(() => sock.destroy(), 60);
    });
    await new Promise<void>((r) => raw.listen(0, '127.0.0.1', r));
    const rawPort = (raw.address() as AddressInfo).port;
    try {
      const token = mintProxyToken(`http://localhost:${rawPort}/unframed.png`);
      await agent.get(`/api/link-preview/media/${token}`).catch(() => undefined);
      await whenStoresSettle();
      // The origin was reached; otherwise the absence below passes vacuously.
      expect(rawHits).toBe(1);
      expect(countCached()).toBe(0);
    } finally {
      await new Promise<void>((r) => raw.close(() => r()));
    }
  });

  it('still caches a CHUNKED response, which framing does prove', async () => {
    // A chunked body cut short raises `aborted` and never emits `end`, so `end`
    // already proves completeness.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png' }); // no content-length → chunked
      res.end(PNG);
    };
    const token = tokenFor('/chunked.png');
    const first = await agent.get(`/api/link-preview/media/${token}`);
    expect(first.status).toBe(200);
    await whenStoresSettle();
    expect(countCached()).toBe(1);

    const second = await agent.get(`/api/link-preview/media/${token}`);
    expect(originHits).toBe(1);
    expect(Buffer.from(second.body).equals(PNG)).toBe(true);
  });

  it('leaves no temp file behind when the origin sends an empty body', async () => {
    // A declined empty body must still close the writer, or its fd and `.tmp` leak.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': '0' });
      res.end();
    };
    const token = tokenFor('/empty.png');
    await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();

    expect(countCached()).toBe(0);
    // countCached() is 0 either way; the leak is only visible on disk.
    const dir = process.env.LURKER_PREVIEW_CACHE_DIR!;
    const stray: string[] = [];
    if (fs.existsSync(dir)) {
      for (const shard of fs.readdirSync(dir)) {
        for (const f of fs.readdirSync(path.join(dir, shard))) stray.push(f);
      }
    }
    expect(stray).toEqual([]);
  });

  it('re-fetches, rather than failing, when the cached file is deleted underneath it', async () => {
    servePng();
    const token = tokenFor('/vanishing.png');
    await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();
    expect(countCached()).toBe(1);

    fs.rmSync(process.env.LURKER_PREVIEW_CACHE_DIR!, { recursive: true, force: true });

    const after = await agent.get(`/api/link-preview/media/${token}`);
    expect(after.status).toBe(200);
    expect(Buffer.from(after.body).equals(PNG)).toBe(true);
    expect(originHits).toBe(2);
  });

  it('refuses to cache a document served as an image, but still serves the reader', async () => {
    // The cache gate sniffs the bytes rather than trusting the origin's Content-Type.
    const HTML = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>', 'utf8');
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(HTML.length) });
      res.end(HTML);
    };
    const token = tokenFor('/not-really.png');
    const res = await agent.get(`/api/link-preview/media/${token}`);
    // A cache gate, not a content filter: the proxy still passes the bytes through.
    expect(res.status).toBe(200);
    await whenStoresSettle();
    expect(countCached()).toBe(0);

    // The writer was aborted, not merely left unrecorded.
    const dir = process.env.LURKER_PREVIEW_CACHE_DIR!;
    const stray: string[] = [];
    if (fs.existsSync(dir)) {
      for (const shard of fs.readdirSync(dir)) {
        for (const f of fs.readdirSync(path.join(dir, shard))) stray.push(f);
      }
    }
    expect(stray).toEqual([]);
  });

  it('still caches a real image whose content type the origin got wrong', async () => {
    // The gate checks that the bytes are an image at all, not that they match the
    // declared subtype.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(PNG.length) });
      res.end(PNG);
    };
    const token = tokenFor('/mislabelled.png');
    await agent.get(`/api/link-preview/media/${token}`);
    await whenStoresSettle();
    expect(countCached()).toBe(1);

    const second = await agent.get(`/api/link-preview/media/${token}`);
    expect(originHits).toBe(1);
    expect(Buffer.from(second.body).equals(PNG)).toBe(true);
    // The origin's type, not the sniffed one, so cached and live loads agree.
    expect(second.headers['content-type']).toBe('image/jpeg');
  });

  it('assembles the signature from a header that arrives one byte at a time', async () => {
    // A PNG signature is 8 bytes, so one-byte writes split it across chunks.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.length) });
      let i = 0;
      const tick = (): void => {
        if (i >= PNG.length) {
          res.end();
          return;
        }
        res.write(PNG.subarray(i, i + 1));
        i++;
        setImmediate(tick);
      };
      tick();
    };
    const token = tokenFor('/dribbled.png');
    const first = await agent.get(`/api/link-preview/media/${token}`);
    expect(first.status).toBe(200);
    expect(Buffer.from(first.body).equals(PNG)).toBe(true);
    await whenStoresSettle();
    expect(countCached()).toBe(1);
  });
});
