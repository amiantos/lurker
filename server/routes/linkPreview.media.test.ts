// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The cell's half of the byte relay. The stub decoder implements the decoder's
// contract and dials the loopback origins, so a misbehaving origin reaches the
// cell as the real decoder would report it. No ipGuard mock: the cell judges no addresses.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import type { LurkerTestAgent } from '../test-utils/testApp.js';
import { setupTestDb, createTestApp, createAuthedAgent } from '../test-utils/testApp.js';
import { startStubDecoder, type StubDecoder } from '../test-utils/stubDecoder.js';

const ctx = setupTestDb('routes-link-preview-media');

let app: Express;
let agent: LurkerTestAgent;
let mintProxyToken: typeof import('../services/media/mediaProxyToken.js').mintProxyToken;
let stub: StubDecoder;

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
let handler: Handler;
let origin: http.Server;
let base: string;
const tokenFor = (path: string): string => mintProxyToken(`${base}${path}`);

beforeAll(async () => {
  stub = await startStubDecoder();
  const { createUser } = await import('../db/users.js');
  ({ mintProxyToken } = await import('../services/media/mediaProxyToken.js'));
  const router = (await import('./linkPreview.js')).default;

  const alice = createUser('alice-media');
  app = createTestApp({ '/api/link-preview': router });
  agent = await createAuthedAgent(app, alice.id);

  origin = http.createServer((req, res) => {
    handler(req, res);
  });
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => origin.close(() => resolve()));
  await stub.close();
  ctx.cleanup();
});

beforeEach(() => {
  stub.onFetch = null;
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('serving bytes', () => {
  it('streams an image back under our own origin, with the hardening headers', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.length) });
      res.end(PNG);
    };

    const res = await agent.get(`/api/link-preview/media/${tokenFor('/a.png')}`).expect(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(res.headers['content-disposition']).toBe('inline');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(res.headers['cache-control']).toBe('private, max-age=86400, immutable');
    expect(Buffer.from(res.body).equals(PNG)).toBe(true);
  });

  it('answers the token whatever query follows it, which the lightbox leans on', async () => {
    // The web client opens the lightbox on `src?view=full` so Safari gives it its own
    // decode (lurker#1163).
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.length) });
      res.end(PNG);
    };

    const res = await agent
      .get(`/api/link-preview/media/${tokenFor('/own-decode.png')}?view=full`)
      .expect(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(Buffer.from(res.body).equals(PNG)).toBe(true);
  });

  it('refuses SVG even though the origin calls it an image', async () => {
    // SVG executes script under the cell's origin. Here the stub decoder does the refusing.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    };
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/logo.svg')}`);
    expect(res.status).toBe(404);
  });

  it('re-checks the content type itself when a MISBEHAVING decoder relays one', async () => {
    // The decoder is untrusted: its responses are data, so the cell applies the allowlist itself.
    stub.onFetch = (_url, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<script>alert(1)</script>');
    };
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/evil.html')}`);
    expect(res.status).toBe(404);
    expect(res.text ?? '').not.toContain('alert');
  });

  it('refuses SVG whose content-type carries a charset parameter', async () => {
    // `kindForContentType` refuses SVG by exact match, so with parameters intact it would
    // fall through to `startsWith('image/')`. The route must strip them first.
    stub.onFetch = (_url, res) => {
      res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    };
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/param.svg')}`);
    expect(res.status).toBe(404);
    expect(res.text ?? '').not.toContain('alert');
  });

  it('serves an image whose content-type is uppercase or parameterised', async () => {
    stub.onFetch = (_url, res) => {
      res.writeHead(200, { 'content-type': 'IMAGE/PNG; name=shot.png' });
      res.end(PNG);
    };
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/shouty.png')}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
  });

  // No descriptor carries a `src` for these kinds, but a token is a pure HMAC of the URL
  // and anyone can replay one, so the route itself must refuse.
  for (const [kind, contentType, path] of [
    ['video', 'video/mp4', '/clip.mp4'],
    ['video', 'video/quicktime', '/phone.mov'],
    ['audio', 'audio/mpeg', '/song.mp3'],
  ] as const) {
    it(`refuses ${contentType}: ${kind} is never relayed, at any size`, async () => {
      // A tiny body, so the refusal can only be by kind and not by a size ceiling.
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': contentType, 'content-length': '5' });
        res.end('bytes');
      };
      const res = await agent.get(`/api/link-preview/media/${tokenFor(path)}`);
      // 404, not 413, which would imply a smaller clip is served.
      expect(res.status).toBe(404);
      // Status alone would pass a route that sends 404 and still pipes the body.
      expect(res.text ?? '').not.toContain('bytes');
      expect(res.headers['content-type'] ?? '').not.toContain(contentType);
    });
  }

  it('refuses text/html, which is the other way to get script into our origin', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<script>alert(1)</script>');
    };
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/page.html')}`);
    expect(res.status).toBe(404);
  });

  it('does not claim to accept ranges when the origin ignored them', async () => {
    // Advertising `Accept-Ranges: bytes` for a source that ignores Range makes a seek
    // restart from byte zero. The cell must forward the decoder's missing header as missing.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG);
    };
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/b.png')}`).expect(200);
    expect(res.headers['accept-ranges']).toBeUndefined();
  });

  it('forwards a range, and says so, when the origin honours one', async () => {
    handler = (req, res) => {
      if (!req.headers.range) {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end('whole');
        return;
      }
      res.writeHead(206, {
        'content-type': 'image/png',
        'content-range': `bytes 0-4/1000`,
        'content-length': '5',
      });
      res.end('parti');
    };

    const res = await agent
      .get(`/api/link-preview/media/${tokenFor('/clip.png')}`)
      .set('Range', 'bytes=0-4')
      .expect(206);
    expect(res.headers['content-range']).toBe('bytes 0-4/1000');
    expect(res.headers['accept-ranges']).toBe('bytes');
  });

  it('refuses a partial response whose RESOURCE is over the cap', async () => {
    // On a 206, Content-Length is the part's length; the resource size is the figure after
    // the slash in Content-Range. The decoder checks it, and its 413 must pass through untranslated.
    handler = (_req, res) => {
      res.writeHead(206, {
        'content-type': 'image/png',
        'content-range': `bytes 0-1023/${1024 * 1024 * 1024}`,
        'content-length': '1024',
      });
      res.end(Buffer.alloc(1024));
    };

    const res = await agent
      .get(`/api/link-preview/media/${tokenFor('/huge.png')}`)
      .set('Range', 'bytes=0-1023');
    expect(res.status).toBe(413);
  });

  it('refuses a whole response that declares itself over the cap', async () => {
    handler = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(64 * 1024 * 1024),
      });
      res.end(PNG);
    };
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/huge.png')}`);
    expect(res.status).toBe(413);
  });

  it('passes an unsatisfiable range through as 416 rather than 404', async () => {
    // Folding 416 into 404 would make a bad seek look like a dead link.
    handler = (_req, res) => {
      res.writeHead(416, { 'content-range': 'bytes */500' });
      res.end();
    };
    const res = await agent
      .get(`/api/link-preview/media/${tokenFor('/short.png')}`)
      .set('Range', 'bytes=9999-')
      .expect(416);
    expect(res.headers['content-range']).toBe('bytes */500');
  });

  it('answers 404, not 500, when the origin is simply not there', async () => {
    // A dead origin is the decoder's 502, a permanent verdict for an <img>, so the cell folds it to 404.
    const token = mintProxyToken('http://127.0.0.1:1/nothing.png');
    const res = await agent.get(`/api/link-preview/media/${token}`);
    expect(res.status).toBe(404);
  });

  it('answers 503 with Retry-After when the DECODER itself is unreachable', async () => {
    // A 404 here would be cached for a day by every open tab while the decoder is only mid-deploy.
    const saved = process.env.LURKER_PREVIEWS_URL;
    process.env.LURKER_PREVIEWS_URL = 'http://127.0.0.1:1';
    try {
      const res = await agent.get(`/api/link-preview/media/${tokenFor('/a.png')}`);
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBeTruthy();
    } finally {
      process.env.LURKER_PREVIEWS_URL = saved;
    }
  });

  it('survives a token whose signature is the right length in the wrong encoding', async () => {
    // A length guard that counts UTF-16 code units lets this through to timingSafeEqual,
    // which compares bytes and throws a RangeError outside the handler's try: a 500, not a 403.
    const token = tokenFor('/a.png');
    const payload = token.slice(0, token.lastIndexOf('.'));
    const sig = token.slice(token.lastIndexOf('.') + 1);
    const res = await agent.get(
      `/api/link-preview/media/${payload}.${encodeURIComponent(`é${'a'.repeat(sig.length - 1)}`)}`,
    );
    expect(res.status).toBe(403);
  });
});

describe('holding and releasing the relay slot', () => {
  it('tears the whole chain down when the client goes away mid-FETCH', async () => {
    // The leak lives in the window before the upstream resolves, when there is a request
    // but no stream to destroy. A fast origin closes that window and the test passes
    // against the bug, so this origin sits on its headers. The abort must reach the origin.
    let closedEarly = false;
    const settled = new Promise<void>((resolve) => {
      handler = (req, res) => {
        res.on('error', () => {});
        req.on('close', () => {
          closedEarly = !res.headersSent;
          resolve();
        });
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { 'content-type': 'image/png' });
            res.end('too late');
          }
        }, 3_000).unref();
      };
    });

    // A superagent request is lazy: `.end()` is what sends it.
    const req = agent.get(`/api/link-preview/media/${tokenFor('/abandoned.png')}`);
    req.end(() => {});
    await new Promise((r) => setTimeout(r, 150));
    req.abort();

    const raced = await Promise.race([
      settled.then(() => 'closed' as const),
      new Promise<'leaked'>((r) => setTimeout(() => r('leaked'), 2_000)),
    ]);
    expect(raced).toBe('closed');
    expect(closedEarly).toBe(true);
  }, 20_000);

  it('gives the slot back after an ordinary response, so the pool does not leak', async () => {
    // 30 exceeds the pool size, so a slot that is never released fails a later request.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.length) });
      res.end(PNG);
    };
    for (let i = 0; i < 30; i++) {
      const res = await agent.get(`/api/link-preview/media/${tokenFor(`/seq-${i}.png`)}`);
      expect(`${i} → ${res.status}`).toBe(`${i} → 200`);
    }
  }, 30_000);

  it('gives the slot back after a refusal too', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<script>alert(1)</script>');
    };
    for (let i = 0; i < 30; i++) {
      const res = await agent.get(`/api/link-preview/media/${tokenFor(`/refused-${i}.html`)}`);
      expect(`${i} → ${res.status}`).toBe(`${i} → 404`);
    }
  }, 30_000);
});

describe('a rate-limiting origin', () => {
  // Seen live against opengraph.githubassets.com's budget of 100. The cooldown lives in the
  // decoder; the cell must keep the 503 and its Retry-After, because an <img> caches a 404
  // and never re-asks.

  it('reports a 429 as 503 with Retry-After, not as a 404', async () => {
    handler = (_req, res) => {
      res.writeHead(429, { 'retry-after': '42' });
      res.end();
    };
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/limited.png')}`);
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('42');
  });

  it('keeps reporting a 404 as a 404', async () => {
    handler = (_req, res) => {
      res.writeHead(404);
      res.end();
    };
    const res = await agent.get(`/api/link-preview/media/${tokenFor('/gone.png')}`);
    expect(res.status).toBe(404);

    // A permanent failure must not put the whole host on cooldown.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.length) });
      res.end(PNG);
    };
    const ok = await agent.get(`/api/link-preview/media/${tokenFor('/fine.png')}`);
    expect(ok.status).toBe(200);
  });
});
