// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Stand-in for the lurker-previews decoder, a second copy of the decoder's side of its contract
// (lurker-dev/LINK_PREVIEWS_ISOLATION.md): a contract change must land here too. It omits the
// SSRF guard, scrape and cooldown: the cell tests' loopback origins would be refused by the guard.

import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface StubResolveOk {
  status: 'ok';
  meta: Partial<{
    kind: string;
    title: string | null;
    description: string | null;
    siteName: string | null;
    author: string | null;
    imageUrl: string | null;
    imageWidth: number | null;
    imageHeight: number | null;
    embedUrl: string | null;
    mime: string | null;
  }>;
  poster?: { jpeg: Buffer; width: number | null; height: number | null };
}

export type StubResolveAnswer =
  | StubResolveOk
  | { status: 'none' }
  | { status: 'refused'; reason?: string }
  | { status: 'dead' }
  | { status: 'backoff'; retryAfterS: number }
  /** A 500 with a junk body, which the cell must read as `down`. */
  | { status: 'garbage' };

export interface StubDecoder {
  url: string;
  resolveAsks: Array<{ url: string; wantPoster: boolean }>;
  fetchAsks: Array<{ url: string; range?: string }>;
  onResolve: (url: string, wantPoster: boolean) => StubResolveAnswer;
  /** When set, /fetch answers this instead of relaying, to simulate a misbehaving decoder. */
  onFetch: ((url: string, res: import('node:http').ServerResponse) => void) | null;
  avatarAsks: string[];
  /** Null: 404, as a decoder that predates lurker#1190 answers. */
  onAvatar: ((url: string, res: import('node:http').ServerResponse) => void) | null;
  close: () => Promise<void>;
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Mirrors the decoder's `contentRangeTotal`: 'unknown' is an absent header or a legal
 *  `/*`; 'unusable' is refused with 413. */
function rangeTotal(header: string | undefined): number | 'unknown' | 'unusable' {
  if (!header) return 'unknown';
  const first = header.split(',')[0];
  const slash = first.lastIndexOf('/');
  if (slash === -1) return 'unusable';
  const after = first.slice(slash + 1).trim();
  if (after === '*') return 'unknown';
  if (!/^\d+$/.test(after)) return 'unusable';
  const n = Number(after);
  return Number.isSafeInteger(n) ? n : 'unusable';
}

function answerResolve(res: http.ServerResponse, answer: StubResolveAnswer): void {
  switch (answer.status) {
    case 'ok': {
      const meta = {
        kind: 'page',
        title: null,
        description: null,
        siteName: null,
        author: null,
        imageUrl: null,
        imageWidth: null,
        imageHeight: null,
        embedUrl: null,
        mime: null,
        ...answer.meta,
        ...(answer.poster
          ? {
              poster: {
                jpegBase64: answer.poster.jpeg.toString('base64'),
                width: answer.poster.width,
                height: answer.poster.height,
              },
            }
          : {}),
      };
      const body = JSON.stringify(meta);
      res.writeHead(200, { 'content-type': 'application/json' }).end(body);
      return;
    }
    case 'none':
      res.writeHead(204).end();
      return;
    case 'refused':
      res
        .writeHead(403, { 'content-type': 'application/json' })
        .end(JSON.stringify({ reason: answer.reason ?? 'refused by the stub' }));
      return;
    case 'dead':
      res.writeHead(502).end();
      return;
    case 'backoff':
      res.writeHead(503, { 'retry-after': String(answer.retryAfterS) }).end();
      return;
    case 'garbage':
      res.writeHead(500, { 'content-type': 'text/plain' }).end('stub exploding on request');
      return;
  }
}

function relayFetch(res: http.ServerResponse, url: string, range: string | undefined): void {
  const req = http.get(url, { headers: range ? { range } : {} }, (origin) => {
    const status = origin.statusCode || 0;
    const contentType = String(origin.headers['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase();

    if (status === 416) {
      origin.resume();
      const head: Record<string, string> = {};
      if (origin.headers['content-range']) {
        head['content-range'] = String(origin.headers['content-range']);
      }
      res.writeHead(416, head).end();
      return;
    }
    const ok = status === 200 || status === 206;
    if (!ok) {
      origin.resume();
      if (status === 429 || (status >= 500 && status <= 599)) {
        res.writeHead(503, { 'retry-after': String(origin.headers['retry-after'] ?? 60) }).end();
        return;
      }
      res.writeHead(404).end();
      return;
    }
    const isImage = contentType.startsWith('image/') && contentType !== 'image/svg+xml';
    if (!isImage) {
      origin.resume();
      res.writeHead(404).end();
      return;
    }
    const declared = Number(origin.headers['content-length']);
    const total = rangeTotal(origin.headers['content-range'] as string | undefined);
    if (
      (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) ||
      total === 'unusable' ||
      (typeof total === 'number' && total > MAX_IMAGE_BYTES)
    ) {
      origin.resume();
      res.writeHead(413).end();
      return;
    }

    const head: Record<string, string> = { 'content-type': contentType };
    if (Number.isFinite(declared) && declared <= MAX_IMAGE_BYTES) {
      head['content-length'] = String(declared);
    }
    // Set only when the origin's body framing was verifiable. Without it a relay turns
    // connection-close truncation into clean chunked.
    const chunkedOrigin = String(origin.headers['transfer-encoding'] ?? '')
      .toLowerCase()
      .includes('chunked');
    if (chunkedOrigin || Number.isFinite(declared)) {
      head['x-lurker-origin-framed'] = '1';
    }
    // Forwarded for the cell's store decision: GitHub marks its placeholder card
    // `cache-control: public, max-age=0`, and its bytes are otherwise a valid PNG.
    if (origin.headers['cache-control']) {
      head['cache-control'] = String(origin.headers['cache-control']);
    }
    // A 206, or a token match on the possibly comma-joined Accept-Ranges, as the decoder does,
    // not an echo of the raw value.
    const upstreamRanges =
      status === 206 ||
      String(origin.headers['accept-ranges'] || '')
        .toLowerCase()
        .split(',')
        .some((token) => token.trim() === 'bytes');
    if (upstreamRanges) head['accept-ranges'] = 'bytes';
    if (origin.headers['content-range']) {
      head['content-range'] = String(origin.headers['content-range']);
    }
    res.writeHead(status === 206 ? 206 : 200, head);
    origin.pipe(res);
    origin.on('error', () => res.destroy());
  });
  // The decoder destroys its origin request when its caller leaves. Without this the cell's
  // mid-fetch-abandonment test would see a socket the stub leaks.
  res.on('close', () => req.destroy());
  req.on('error', () => {
    if (!res.headersSent) res.writeHead(502).end();
    else res.destroy();
  });
}

/** Sets LURKER_PREVIEWS_URL; `close()` restores the previous value. */
export async function startStubDecoder(): Promise<StubDecoder> {
  const stub: StubDecoder = {
    url: '',
    resolveAsks: [],
    fetchAsks: [],
    onResolve: () => ({ status: 'dead' }),
    onFetch: null,
    avatarAsks: [],
    onAvatar: null,
    close: async () => {},
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const body = JSON.parse((await readBody(req)).toString('utf8')) as {
        url: string;
        range?: string;
        wantPoster?: boolean;
      };
      if (req.url === '/resolve') {
        stub.resolveAsks.push({ url: body.url, wantPoster: body.wantPoster === true });
        answerResolve(res, stub.onResolve(body.url, body.wantPoster === true));
        return;
      }
      if (req.url === '/fetch') {
        stub.fetchAsks.push({ url: body.url, ...(body.range ? { range: body.range } : {}) });
        if (stub.onFetch) {
          stub.onFetch(body.url, res);
          return;
        }
        relayFetch(res, body.url, body.range);
        return;
      }
      if (req.url === '/avatar') {
        stub.avatarAsks.push(body.url);
        if (stub.onAvatar) {
          stub.onAvatar(body.url, res);
          return;
        }
      }
      res.writeHead(404).end();
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const saved = process.env.LURKER_PREVIEWS_URL;
  process.env.LURKER_PREVIEWS_URL = stub.url;
  stub.close = async () => {
    if (saved === undefined) delete process.env.LURKER_PREVIEWS_URL;
    else process.env.LURKER_PREVIEWS_URL = saved;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return stub;
}
