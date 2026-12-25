// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Router } from 'express';
import type { Express } from 'express';
import {
  setupTestDb,
  testRequest,
  createTestApp,
  TEST_SESSION_SECRET,
} from './test-utils/testApp.js';

// buildApp gates routes on the edition, cached once per module instance;
// vi.resetModules() in buildFor makes each build re-read LURKER_EDITION.
const ctx = setupTestDb('app-gating');

// CI runs the suite without building vue_client, so a one-file stand-in for
// dist/ keeps the SPA fallback tests from depending on a build.
const clientDist = mkdtempSync(path.join(os.tmpdir(), 'lurker-client-dist-'));
writeFileSync(path.join(clientDist, 'index.html'), '<!doctype html><div id="app"></div>\n');

afterAll(() => {
  ctx.cleanup();
  rmSync(clientDist, { recursive: true, force: true });
});
afterEach(() => {
  delete process.env.LURKER_EDITION;
});

async function buildFor(edition: 'standalone' | 'node'): Promise<Express> {
  vi.resetModules();
  process.env.LURKER_EDITION = edition;
  const { buildApp } = await import('./app.js');
  return buildApp(TEST_SESSION_SECRET, { clientDist });
}

describe('buildApp route gating by edition', () => {
  describe('node edition', () => {
    it('does not mount /api/api-tokens', async () => {
      const app = await buildFor('node');
      // A mounted route without auth gives 401, not 404.
      const res = await testRequest(app).get('/api/api-tokens');
      expect(res.status).toBe(404);
    });

    it('mounts the MCP server, for OAuth access tokens (requireApiAuth → 401)', async () => {
      const app = await buildFor('node');
      const res = await testRequest(app)
        .post('/mcp')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(res.status).toBe(401);
    });

    it('answers GET /mcp itself rather than handing back the SPA', async () => {
      const app = await buildFor('node');
      const res = await testRequest(app).get('/mcp');
      expect(res.status).toBe(401);
      expect(res.text ?? '').not.toContain('id="app"');
    });

    it('mounts the orchestrator control surface /api/node', async () => {
      const app = await buildFor('node');
      // requireNodeAuth answers 503 with no secret configured.
      const res = await testRequest(app).get('/api/node/status');
      expect(res.status).not.toBe(404);
    });
  });

  describe('SPA fallback', () => {
    it('404s a missing /assets file instead of serving index.html (#571)', async () => {
      const app = await buildFor('standalone');
      // A stale client asking for a removed hashed chunk: index.html in reply
      // fails the import as a module-type refusal, which is memoized forever.
      const res = await testRequest(app).get('/assets/Settings-deadbeef.js');
      expect(res.status).toBe(404);
      // Express's own 404 page is HTML, so content-type proves nothing.
      expect(res.text ?? '').not.toContain('id="app"');
    });

    it('still serves index.html for a real client route', async () => {
      const app = await buildFor('standalone');
      const res = await testRequest(app).get('/settings');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/html/);
      expect(res.text).toContain('id="app"');
    });

    it('404s a /.well-known URL nothing serves, rather than handing back the SPA', async () => {
      // An MCP client probing for OAuth protected-resource metadata (#891) reads
      // the SPA's 200 HTML as a broken discovery document.
      const app = await buildFor('standalone');
      const res = await testRequest(app).get('/.well-known/oauth-protected-resource/mcp');
      expect(res.status).toBe(404);
      expect(res.text ?? '').not.toContain('id="app"');
    });

    it('serves the OAuth approval page with headers that forbid framing it (#891)', async () => {
      const app = await buildFor('standalone');
      // Every spelling the client router renders the page for.
      for (const spelling of ['/oauth/authorize', '/oauth/authorize/', '/OAuth/Authorize']) {
        const res = await testRequest(app).get(`${spelling}?client_id=x`);
        expect(res.status).toBe(200);
        expect(res.text).toContain('id="app"');
        expect(res.headers['content-security-policy']).toBe("frame-ancestors 'none'");
        expect(res.headers['x-frame-options']).toBe('DENY');
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['referrer-policy']).toBe('no-referrer');
      }
      // The rest of the app stays embeddable.
      const settings = await testRequest(app).get('/settings');
      expect(settings.headers['x-frame-options']).toBeUndefined();
    });
  });

  describe('standalone edition', () => {
    it('mounts /api/api-tokens (requireAuth → 401, not 404)', async () => {
      const app = await buildFor('standalone');
      const res = await testRequest(app).get('/api/api-tokens');
      expect(res.status).toBe(401);
    });

    it('mounts the MCP server (requireApiAuth → 401 without a bearer token)', async () => {
      const app = await buildFor('standalone');
      const res = await testRequest(app)
        .post('/mcp')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(res.status).toBe(401);
    });

    it('does not mount the orchestrator control surface /api/node', async () => {
      const app = await buildFor('standalone');
      const res = await testRequest(app).get('/api/node/status');
      expect(res.status).toBe(404);
    });
  });
});

describe('/api/bouncer mounting', () => {
  afterEach(() => {
    delete process.env.LURKER_BOUNCER_ENABLED;
  });

  it('is mounted with the bouncer on (requireAuth → 401, not 404)', async () => {
    process.env.LURKER_BOUNCER_ENABLED = 'true';
    const app = await buildFor('standalone');
    expect((await testRequest(app).get('/api/bouncer')).status).toBe(401);
  });

  it('is not mounted with the bouncer off', async () => {
    const app = await buildFor('standalone');
    expect((await testRequest(app).get('/api/bouncer')).status).toBe(404);
  });

  it('is not mounted in the hosted edition, which runs no bouncer', async () => {
    process.env.LURKER_BOUNCER_ENABLED = 'true';
    const app = await buildFor('node');
    expect((await testRequest(app).get('/api/bouncer')).status).toBe(404);
  });
});

describe('OAuth (#891) mounting', () => {
  it('is mounted in standalone: registration answers rather than 404ing', async () => {
    const app = await buildFor('standalone');
    const res = await testRequest(app).post('/api/oauth/register').send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client_metadata');
  });

  it('is mounted in node edition, apart from registration and discovery', async () => {
    const app = await buildFor('node');
    // The orchestrator in front of the cells keeps the registry and publishes discovery.
    expect((await testRequest(app).post('/api/oauth/register').send({})).status).toBe(404);
    const discovery = await testRequest(app).get('/.well-known/oauth-authorization-server');
    expect(discovery.status).toBe(404);
    expect(discovery.headers['content-type'] ?? '').not.toMatch(/json/);
    expect((await testRequest(app).get('/api/oauth/apps')).status).toBe(401);
    expect((await testRequest(app).get('/api/oauth/authorize')).status).toBe(401);
    const token = await testRequest(app).post('/api/oauth/token').type('form').send({});
    expect(token.status).toBe(400);
    expect(token.body.error).toBe('invalid_request');
  });

  it('serves the discovery document as JSON, ahead of the SPA fallback', async () => {
    const app = await buildFor('standalone');
    const saved = process.env.PUBLIC_BASE_URL;
    delete process.env.PUBLIC_BASE_URL;
    try {
      const res = await testRequest(app)
        .get('/.well-known/oauth-authorization-server')
        .set('Host', 'irc.example.com');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        issuer: 'http://irc.example.com',
        authorization_endpoint: 'http://irc.example.com/oauth/authorize',
        registration_endpoint: 'http://irc.example.com/api/oauth/register',
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
      });
    } finally {
      if (saved !== undefined) process.env.PUBLIC_BASE_URL = saved;
    }
  });
});

describe('request body errors', () => {
  it('answers a malformed body with 400 and never logs it', async () => {
    // The parser attaches the raw body to its error; it can hold a password or
    // an OAuth code verifier.
    const app = await buildFor('standalone');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await testRequest(app)
        .post('/api/oauth/token')
        .set('Content-Type', 'application/json')
        .send('{"code_verifier":"do-not-log-me"');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request' });
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
});

describe('compressed request bodies', () => {
  // body-parser inflates a `Content-Encoding` body by default, which exposed
  // Node's Brotli decoder to an anonymous POST (CVE-2026-111497). The 415 comes
  // from middleware/requestBody.ts, ahead of every route, auth check and parser.
  const json = Buffer.from('{"grant_type":"authorization_code"}');
  const form = Buffer.from('grant_type=authorization_code');

  it('refuses a Brotli JSON body with 415 (the app-wide parser)', async () => {
    const app = await buildFor('standalone');
    const res = await testRequest(app)
      .post('/api/oauth/token')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'br')
      .send(zlib.brotliCompressSync(json));
    expect(res.status).toBe(415);
  });

  it('refuses a gzip JSON body with 415', async () => {
    const app = await buildFor('standalone');
    const res = await testRequest(app)
      .post('/api/oauth/token')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .send(zlib.gzipSync(json));
    expect(res.status).toBe(415);
  });

  it('refuses a compressed form body with 415 (the OAuth token parser)', async () => {
    const app = await buildFor('standalone');
    const res = await testRequest(app)
      .post('/api/oauth/token')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .set('Content-Encoding', 'gzip')
      .send(zlib.gzipSync(form));
    expect(res.status).toBe(415);
  });

  it('refuses ahead of auth: an anonymous compressed beacon gets 415, not 401', async () => {
    // routes/drafts.ts runs requireAuth before its own parser, so this 415 can
    // only come from the edge.
    const app = await buildFor('standalone');
    const res = await testRequest(app)
      .post('/api/drafts/flush')
      .set('Content-Type', 'text/plain')
      .set('Content-Encoding', 'gzip')
      .send(zlib.gzipSync(Buffer.from('{"drafts":[]}')));
    expect(res.status).toBe(415);
  });

  it('still parses an uncompressed body', async () => {
    // With no client_id the token route answers 400 invalid_request, which
    // shows the parsed JSON reached the handler.
    const app = await buildFor('standalone');
    const res = await testRequest(app)
      .post('/api/oauth/token')
      .set('Content-Type', 'application/json')
      .send(json);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
  });

  it('the test harness mirrors the app', async () => {
    const router = Router();
    router.post('/', (_req, res) => {
      res.json({ ok: true });
    });
    const app = createTestApp({ '/api/echo': router });
    const refused = await testRequest(app)
      .post('/api/echo')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'br')
      .send(zlib.brotliCompressSync(json));
    expect(refused.status).toBe(415);
    const plain = await testRequest(app)
      .post('/api/echo')
      .set('Content-Type', 'application/json')
      .send(json);
    expect(plain.status).toBe(200);
  });
});
