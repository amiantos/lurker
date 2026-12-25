// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// setupTestDb must run at module top level, not in beforeAll: DATABASE_PATH has to
// be set before any dynamic import touches db/index.js.

import express from 'express';
import type { Express, Router, ErrorRequestHandler } from 'express';
import cookieParser from 'cookie-parser';
import { sign as signCookie } from 'cookie-signature';
import request from 'supertest';
import { isBodyParseError, refuseCompressedBodies } from '../middleware/requestBody.js';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

export const TEST_SESSION_SECRET = 'test-session-secret';

// One listening server per app. Given a bare Express app, supertest binds a fresh
// port per request, and across a suite run a few of those connections are reset
// ("socket hang up"). Given a listening server it skips both listen and close.
const servers = new WeakMap<Express, http.Server>();
let openServers: http.Server[] = [];

function listeningServer(app: Express): http.Server {
  const existing = servers.get(app);
  if (existing) return existing;
  const server = http.createServer(app);
  // No host argument: listen(0) binds synchronously. With a host the bind is
  // deferred, address() stays null, and supertest falls back to listening per request.
  server.listen(0);
  if (!server.address()) {
    throw new Error('test server did not bind synchronously; supertest would listen per request');
  }
  // A stray listener must not hold the vitest worker open.
  server.unref();
  servers.set(app, server);
  openServers.push(server);
  return server;
}

export interface TestDbContext {
  tmpDir: string;
  dbPath: string;
  cleanup(): void;
}

export function setupTestDb(suffix = ''): TestDbContext {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `lurker-test${suffix ? '-' + suffix : ''}-`),
  );
  process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');
  // Required by middleware/auth.js getCookieOptions.
  process.env.SESSION_SECRET = TEST_SESSION_SECRET;
  return {
    tmpDir,
    dbPath: process.env.DATABASE_PATH,
    cleanup() {
      for (const server of openServers) server.close();
      openServers = [];
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

// As app.ts: a body the parser refused gets the parser's own 4xx.
const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err);
  if (isBodyParseError(err)) {
    res.status(err.status).json({ error: 'invalid_request' });
    return;
  }
  res.status(500).json({ error: (err as Error).message || 'internal error' });
};

export function createTestApp(routerMounts: Record<string, Router>): Express {
  const app = express();
  app.use(refuseCompressedBodies); // as app.ts
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser(TEST_SESSION_SECRET));
  for (const [mount, router] of Object.entries(routerMounts)) {
    app.use(mount, router);
  }
  app.use(errorHandler);
  return app;
}

// Use instead of supertest's `request(app)`: goes through the shared listener.
export function testRequest(app: Express): request.Agent {
  return request(listeningServer(app));
}

export type LurkerTestAgent = ReturnType<typeof request.agent>;

export async function createAuthedAgent(app: Express, userId: number): Promise<LurkerTestAgent> {
  const { createSession } = await import('../db/sessions.js');
  const { token } = createSession(userId);
  const signed = 's:' + signCookie(token, TEST_SESSION_SECRET);
  const agent = request.agent(listeningServer(app));
  agent.set('Cookie', `lurker_session=${encodeURIComponent(signed)}`);
  return agent;
}

export function createAnonAgent(app: Express): LurkerTestAgent {
  return request.agent(listeningServer(app));
}
