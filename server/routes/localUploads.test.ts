// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import cors from 'cors';
import express from 'express';
import type { Express, Router } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { bufferSource } from '../services/uploadProviders/source.js';
import { createTestApp, createAnonAgent, testRequest } from '../test-utils/testApp.js';
import type { LurkerTestAgent } from '../test-utils/testApp.js';
import * as local from '../services/uploadProviders/local.js';

let dir: string;
let app: Express;
let router: Router;
let agent: LurkerTestAgent;
const prevEnv = process.env.LOCAL_UPLOADS_DIR;

async function put(buffer: Buffer, filename: string, mime: string): Promise<string> {
  const res = await local.upload(bufferSource(buffer), { filename, mime }, {});
  return res.url; // /uploads/<key>
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-localserve-'));
  process.env.LOCAL_UPLOADS_DIR = dir;
  router = (await import('./localUploads.js')).default;
  // The /uploads/local alias keeps pre-#582 links alive.
  app = createTestApp({ '/uploads': router, '/uploads/local': router });
  agent = createAnonAgent(app);
});

afterAll(() => {
  if (prevEnv == null) delete process.env.LOCAL_UPLOADS_DIR;
  else process.env.LOCAL_UPLOADS_DIR = prevEnv;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('GET /uploads/:key', () => {
  it('serves a recognized image inline with hardened headers', async () => {
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 0, g: 128, b: 255 } },
    })
      .png()
      .toBuffer();
    const url = await put(png, 'pic.png', 'image/png');

    const res = await agent.get(url);
    expect(res.status).toBe(200);
    // Content-Type comes from the sniffed magic bytes, not a stored claim.
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-disposition']).toBe('inline');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['cache-control']).toContain('immutable');
  });

  // Chrome renders a directly opened video as a document carrying this response's
  // CSP; its `<video crossorigin="anonymous">` is a media-src check and, under
  // sandbox (opaque origin), a cross-origin fetch. Both headers are needed (#1271).
  it('serves a video with media-src self and an open CORS header so it plays top-level', async () => {
    const mp4 = Buffer.concat([
      Buffer.from([0, 0, 0, 0x18]), // ftyp box, 24 bytes
      Buffer.from('ftypisom'),
      Buffer.alloc(4), // minor version
      Buffer.from('isommp42'), // compatible brands
      Buffer.alloc(64),
    ]);
    const url = await put(mp4, 'clip.mp4', 'video/mp4');

    const res = await agent.get(url);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('video/mp4');
    expect(res.headers['content-disposition']).toBe('inline');
    expect(res.headers['content-security-policy']).toBe(
      "default-src 'none'; media-src 'self'; sandbox",
    );
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  // In app.ts the app-wide cors() runs ahead of this router with credentials on.
  // Browsers refuse `*` next to `Allow-Credentials: true`.
  it('replaces the credentialed CORS answer cors() wrote upstream, not just its origin', async () => {
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 9, g: 9, b: 9 } },
    })
      .png()
      .toBuffer();
    const url = await put(png, 'cors.png', 'image/png');

    const withCors = express();
    withCors.use(cors({ origin: ['https://app.example'], credentials: true }));
    withCors.use('/uploads', router);
    const res = await testRequest(withCors).get(url).set('Origin', 'https://app.example');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    expect(res.headers['vary']).toBeUndefined();
  });

  it('honors a Range request with 206 partial content (via res.sendFile)', async () => {
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .png()
      .toBuffer();
    const url = await put(png, 'range.png', 'image/png');

    const res = await agent.get(url).set('Range', 'bytes=0-3');
    expect(res.status).toBe(206);
    expect(res.headers['content-range']).toMatch(/^bytes 0-3\//);
    expect(res.headers['accept-ranges']).toBe('bytes');
    // The sniffed type still wins over sendFile's extension guess.
    expect(res.headers['content-type']).toBe('image/png');
  });

  it('serves plain text inline as text/plain', async () => {
    const url = await put(Buffer.from('just some notes\nsecond line'), 'note.txt', 'text/plain');
    const res = await agent.get(url);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['content-disposition']).toBe('inline');
  });

  it('forces download for a recognized non-inline type (pdf)', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(64, 0x20)]);
    const url = await put(pdf, 'doc.pdf', 'application/pdf');
    const res = await agent.get(url);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('serves a 3GPP voice memo inline rather than dropping it in Downloads', async () => {
    // A Samsung voice recording sniffs as video/3gpp: AAC in an ISO-BMFF container,
    // which browsers play.
    const bmff = Buffer.concat([
      Buffer.from([0, 0, 0, 0x18]), // ftyp box, 24 bytes
      Buffer.from('ftyp3gp4'),
      Buffer.alloc(4), // minor version
      Buffer.from('isom3gp4'), // compatible brands
      Buffer.alloc(64),
    ]);
    const url = await put(bmff, 'memo.3gp', 'video/3gpp');
    const res = await agent.get(url);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('video/3gpp');
    expect(res.headers['content-disposition']).toBe('inline');
  });

  it('serves an Opus voice memo inline, codec parameter and all', async () => {
    // file-type reports Opus as `audio/ogg; codecs=opus`, and the inline allowlist
    // matches that exact string, so the upload #553 accepted needs its own entry.
    const packet = Buffer.concat([Buffer.from('OpusHead'), Buffer.alloc(11, 1)]);
    const header = Buffer.alloc(28);
    header.write('OggS', 0, 'latin1');
    header[5] = 0x02;
    header[26] = 1;
    header[27] = packet.length;
    const url = await put(Buffer.concat([header, packet]), 'memo.opus', 'audio/ogg');
    const res = await agent.get(url);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('audio/ogg; codecs=opus');
    expect(res.headers['content-disposition']).toBe('inline');
  });

  it('serves HTML as inert text/plain source, never executable', async () => {
    // HTML is valid UTF-8, so it sniffs to text/plain; nosniff stops the browser
    // re-sniffing it into a document.
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    const url = await put(html, 'evil.html', 'text/html');
    const res = await agent.get(url);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('serves text inline even when a multibyte char straddles the sniff window', async () => {
    // The sniff cutoff (byte 4100) lands inside the 3-byte '€'. An untrimmed partial
    // sequence fails the UTF-8 check and the file downloads as octet-stream.
    const content = Buffer.concat([
      Buffer.from('a'.repeat(4099)),
      Buffer.from('€ and then some more text to run past the window'),
    ]);
    const url = await put(content, 'long.txt', 'text/plain');
    const res = await agent.get(url);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['content-disposition']).toBe('inline');
  });

  it('404s an invalid key without touching the filesystem', async () => {
    const bad = ['../../etc/passwd', 'not-a-key', 'a1b2c3d4e5f6', 'ABCDEF012345.png'];
    for (const k of bad) {
      const res = await agent.get(`/uploads/${encodeURIComponent(k)}`);
      expect(res.status).toBe(404);
    }
  });

  it('404s a well-formed key with no file on disk', async () => {
    const res = await agent.get('/uploads/0123456789ab.png');
    expect(res.status).toBe(404);
  });

  // upload_history stores absolutized URLs that nothing rewrites, and links pasted
  // into IRC before #582 shortened the path are still out there.
  it('still serves the same file through the legacy /uploads/local alias', async () => {
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 9, g: 9, b: 9 } },
    })
      .png()
      .toBuffer();
    const url = await put(png, 'legacy.png', 'image/png');
    expect(url.startsWith('/uploads/')).toBe(true);
    expect(url.startsWith('/uploads/local/')).toBe(false);

    const key = url.slice('/uploads/'.length);
    const res = await agent.get(`/uploads/local/${key}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
  });
});
