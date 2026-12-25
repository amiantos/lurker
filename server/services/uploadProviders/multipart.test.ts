// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Real sockets and temp files: the driver tests stub postMultipart, so only this
// file fails if the body is buffered instead of streamed (#543).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { postMultipart, putSource, isOk } from './multipart.js';
import { bufferSource, fileSource } from './source.js';

// Exposes gc without `node --expose-gc`. Uncollected, `arrayBuffers` counts dead
// chunks and a streaming upload measures the same as a buffering one.
v8.setFlagsFromString('--expose-gc');
const forceGc = vm.runInNewContext('gc') as () => void;

interface Received {
  contentLength?: string;
  transferEncoding?: string;
  contentType?: string;
  body: Buffer;
  bytes: number;
}

let server: Server;
let base: string;
let last: Received;
let throttleBytesPerTick = 0; // 0 = read as fast as possible
let keepBody = true;
let respondWith: { status: number; text: string } = { status: 200, text: 'ok' };
let tmpDir: string;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-multipart-'));
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const record = (c: Buffer) => {
      bytes += c.length;
      if (keepBody) chunks.push(c);
    };
    if (throttleBytesPerTick > 0) {
      let budget = throttleBytesPerTick;
      const grant = setInterval(() => {
        budget = throttleBytesPerTick;
        req.resume();
      }, 50);
      req.on('data', (c: Buffer) => {
        record(c);
        budget -= c.length;
        if (budget <= 0) req.pause();
      });
      req.on('end', () => clearInterval(grant));
    } else {
      req.on('data', record);
    }
    req.on('end', () => {
      last = {
        contentLength: req.headers['content-length'],
        transferEncoding: req.headers['transfer-encoding'],
        contentType: req.headers['content-type'],
        body: Buffer.concat(chunks),
        bytes,
      };
      res.writeHead(respondWith.status, { 'content-type': 'text/plain' });
      res.end(respondWith.text);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(() => {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeTemp(name: string, contents: Buffer): { path: string; size: number } {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, contents);
  return { path: p, size: contents.length };
}

describe('postMultipart', () => {
  it('streams a file source with an exact Content-Length and no chunked encoding', async () => {
    // catbox's PHP backend stalls on chunked transfer encoding, so streaming must
    // keep the Content-Length.
    const bytes = Buffer.alloc(200_000, 0xab);
    const f = writeTemp('a.bin', bytes);
    respondWith = { status: 200, text: 'https://example.test/a' };
    keepBody = true;

    const resp = await postMultipart(base, [
      { name: 'reqtype', value: 'fileupload' },
      {
        name: 'fileToUpload',
        filename: 'a.bin',
        contentType: 'image/png',
        source: fileSource(f.path, f.size),
      },
    ]);

    expect(isOk(resp)).toBe(true);
    expect(resp.text).toBe('https://example.test/a');
    expect(last.transferEncoding).toBeUndefined();
    expect(Number(last.contentLength)).toBe(last.bytes);
    expect(last.contentType).toMatch(/^multipart\/form-data; boundary=/);

    const text = last.body.toString('binary');
    expect(text).toContain('name="reqtype"');
    expect(text).toContain('fileupload');
    expect(text).toContain('name="fileToUpload"; filename="a.bin"');
    expect(text).toContain('Content-Type: image/png');
    expect(last.body.includes(bytes)).toBe(true);
  });

  it('percent-encodes a CR or LF in a filename, so it cannot end the part header', async () => {
    respondWith = { status: 200, text: 'ok' };
    keepBody = true;
    await postMultipart(base, [
      {
        name: 'file',
        filename: 'shot\r\nX-Injected: 1.png',
        contentType: 'image/png',
        source: bufferSource(Buffer.from('x')),
      },
    ]);
    const text = last.body.toString('binary');
    expect(text).toContain('filename="shot%0D%0AX-Injected: 1.png"');
    expect(text).not.toMatch(/^X-Injected/m);
  });

  // #545: needs a real socket. That a yielded-and-resumed chunk is one the socket
  // took is a property of the transport, which a fake would assume.
  it('reports send progress that ends at exactly Content-Length', async () => {
    const bytes = Buffer.alloc(300_000, 0xcd);
    const f = writeTemp('prog.bin', bytes);
    respondWith = { status: 200, text: 'ok' };

    const seen: Array<{ sent: number; total: number }> = [];
    const resp = await postMultipart(
      base,
      [
        {
          name: 'file',
          filename: 'prog.bin',
          contentType: 'image/png',
          source: fileSource(f.path, f.size),
        },
      ],
      { onProgress: (sent, total) => seen.push({ sent, total }) },
    );
    expect(isOk(resp)).toBe(true);

    // A single 0→100 report means the body was buffered whole (#543).
    expect(seen.length).toBeGreaterThan(1);
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i].sent).toBeGreaterThan(seen[i - 1].sent);
    }
    const total = seen[0].total;
    expect(seen.at(-1)!.sent).toBe(total);
    expect(total).toBe(Number(last.contentLength));
    // Content-Length covers part headers and boundaries, so a count of file bytes
    // alone never reaches 100%.
    expect(total).toBeGreaterThan(bytes.length);
  });

  it('sends a buffer source identically (the optimized-image path)', async () => {
    const bytes = Buffer.from('hello buffer source');
    respondWith = { status: 200, text: 'ok' };
    keepBody = true;

    await postMultipart(base, [
      { name: 'file', filename: 'x.txt', contentType: 'text/plain', source: bufferSource(bytes) },
    ]);

    expect(Number(last.contentLength)).toBe(last.bytes);
    expect(last.transferEncoding).toBeUndefined();
    expect(last.body.includes(bytes)).toBe(true);
  });

  it('surfaces the provider’s 413 when it rejects early but keeps draining', async () => {
    const bytes = Buffer.alloc(8 * 1024 * 1024, 0x11);
    const f = writeTemp('rejected.bin', bytes);

    // Answers at once but keeps draining, so the client's writes never fail. Flakes
    // if the client sends `Connection: close`: the server then destroys the socket
    // after answering and the 413 is lost ~30% of the time on a body this size.
    const polite = createServer((req, res) => {
      req.once('data', () => {
        res.writeHead(413, { 'content-type': 'text/plain' });
        res.end('Files larger than 200MB are not allowed.');
      });
      req.resume();
    });
    await new Promise<void>((r) => polite.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(polite.address() as AddressInfo).port}/`;

    try {
      const resp = await postMultipart(url, [
        {
          name: 'fileToUpload',
          filename: 'rejected.bin',
          contentType: 'application/octet-stream',
          source: fileSource(f.path, f.size),
        },
      ]);
      expect(resp.status).toBe(413);
      expect(resp.text).toContain('Files larger than 200MB');
    } finally {
      polite.close();
    }
  });

  // On an abrupt hangup node's socket takes the EPIPE and destroys itself,
  // discarding the response already in the receive buffer, so the 413 is
  // unrecoverable (as with an nginx client_max_body_size rejection).
  it('explains a mid-upload hangup instead of surfacing a raw socket errno', async () => {
    const bytes = Buffer.alloc(24 * 1024 * 1024, 0x11);
    const f = writeTemp('hangup.bin', bytes);

    const rude = createServer((req, res) => {
      req.once('data', () => {
        res.writeHead(413, { 'content-type': 'text/plain', connection: 'close' });
        res.end('too big');
        req.socket.destroy();
      });
    });
    await new Promise<void>((r) => rude.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(rude.address() as AddressInfo).port}/`;

    try {
      // Either outcome is legitimate: it depends on whether the parser reached the
      // response before the socket died.
      const outcome = await postMultipart(url, [
        {
          name: 'fileToUpload',
          filename: 'hangup.bin',
          contentType: 'application/octet-stream',
          source: fileSource(f.path, f.size),
        },
      ]).then(
        (r) => `status ${r.status}`,
        (e: Error) => e.message,
      );

      expect(outcome).toMatch(
        /^status 413$|closed the connection while the file was still uploading/,
      );
    } finally {
      rude.close();
    }
  });

  it('surfaces a non-2xx as a status, and a dead socket as a rejection', async () => {
    respondWith = { status: 413, text: 'too big' };
    const resp = await postMultipart(base, [{ name: 'a', value: 'b' }]);
    expect(isOk(resp)).toBe(false);
    expect(resp.status).toBe(413);
    expect(resp.text).toBe('too big');

    await expect(
      postMultipart('http://127.0.0.1:1/', [{ name: 'a', value: 'b' }]),
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  // Streaming keeps only the pipe's queue live, independent of file size; every
  // fetch/undici body shape buffers at least 1x the file (#543).
  it('holds constant memory: a large file is streamed, never buffered', async () => {
    const FILE_MB = 96;
    const chunk = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < chunk.length; i++) chunk[i] = i & 0xff;
    const p = path.join(tmpDir, 'big.bin');
    fs.writeFileSync(p, Buffer.alloc(0));
    for (let i = 0; i < FILE_MB; i++) fs.appendFileSync(p, chunk);
    const size = fs.statSync(p).size;

    // The sink is throttled and drops the body, so the measurement is the client's
    // retained memory while the upload is in flight.
    throttleBytesPerTick = 8 * 1024 * 1024;
    keepBody = false;
    respondWith = { status: 200, text: 'ok' };

    forceGc();
    const baseline = process.memoryUsage().arrayBuffers;
    let peakLive = baseline;
    const sampler = setInterval(() => {
      forceGc(); // collect before reading: live bytes, not churn
      const live = process.memoryUsage().arrayBuffers;
      if (live > peakLive) peakLive = live;
    }, 30);

    try {
      const resp = await postMultipart(base, [
        {
          name: 'file',
          filename: 'big.bin',
          contentType: 'application/octet-stream',
          source: fileSource(p, size),
        },
      ]);
      expect(isOk(resp)).toBe(true);
    } finally {
      clearInterval(sampler);
      throttleBytesPerTick = 0;
      keepBody = true;
      fs.unlinkSync(p);
    }

    expect(last.bytes).toBeGreaterThan(size); // the whole file plus part headers
    const liveMb = (peakLive - baseline) / 1024 / 1024;
    // Above the observed queue depth (~16 MB under full-suite load), far below
    // the 96 MB that buffering would hold.
    expect(liveMb).toBeLessThan(32);
  });
});

describe('putSource', () => {
  it('PUTs a file source with an exact Content-Length (the s3 object path)', async () => {
    const bytes = Buffer.alloc(64_000, 0x5a);
    const f = writeTemp('obj.bin', bytes);
    respondWith = { status: 200, text: '' };
    keepBody = true;

    const resp = await putSource(base, fileSource(f.path, f.size), {
      headers: { 'content-type': 'image/png' },
    });

    expect(isOk(resp)).toBe(true);
    expect(Number(last.contentLength)).toBe(size(bytes));
    expect(last.transferEncoding).toBeUndefined();
    expect(last.body.equals(bytes)).toBe(true);
  });
});

function size(b: Buffer): number {
  return b.length;
}
