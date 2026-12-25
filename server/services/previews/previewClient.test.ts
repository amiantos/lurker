// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The unreachable-decoder warning: that failure otherwise degrades silently to
// transient-unavailable.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { decoderResolve } from './previewClient.js';

let stub: http.Server;
let stubUrl: string;
let stubStatus = 200;

const SAVED = process.env.LURKER_PREVIEWS_URL;
/** Nothing listens here: connect refused, which counts as unreachable. */
const DEAD_URL = 'http://127.0.0.1:1';

beforeAll(async () => {
  stub = http.createServer((_req, res) => {
    if (stubStatus === 503) {
      res.writeHead(503, { 'retry-after': '30' }).end();
      return;
    }
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ kind: 'page', title: 'x' }));
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (SAVED === undefined) delete process.env.LURKER_PREVIEWS_URL;
  else process.env.LURKER_PREVIEWS_URL = SAVED;
  await new Promise<void>((r) => stub.close(() => r()));
});

/** One reachable success resets the warn latch, so tests do not share throttle state. */
beforeEach(async () => {
  stubStatus = 200;
  process.env.LURKER_PREVIEWS_URL = stubUrl;
  await decoderResolve('https://example.com/reset', false);
});

describe('decoderResolve — unreachable-decoder warning', () => {
  it('warns once when the decoder cannot be reached, and throttles the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      process.env.LURKER_PREVIEWS_URL = DEAD_URL;
      const a = await decoderResolve('https://example.com/1', false);
      const b = await decoderResolve('https://example.com/2', false);
      expect(a.status).toBe('down');
      expect(b.status).toBe('down');
      expect(warn).toHaveBeenCalledTimes(1);
      const msg = warn.mock.calls[0][0] as string;
      expect(msg).toContain('unreachable');
      expect(msg).toContain(DEAD_URL);
    } finally {
      warn.mockRestore();
    }
  });

  it('does NOT warn when the decoder answers, even with a 503 back-off', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      stubStatus = 503;
      const out = await decoderResolve('https://example.com/limited', false);
      expect(out.status).toBe('backoff');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('warns again after the decoder recovers and breaks a second time', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      process.env.LURKER_PREVIEWS_URL = DEAD_URL;
      await decoderResolve('https://example.com/down-1', false);
      expect(warn).toHaveBeenCalledTimes(1);

      process.env.LURKER_PREVIEWS_URL = stubUrl;
      await decoderResolve('https://example.com/up', false);

      process.env.LURKER_PREVIEWS_URL = DEAD_URL;
      await decoderResolve('https://example.com/down-2', false);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});
