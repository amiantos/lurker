// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Express app construction, split from server.ts so tests can build the routes
// without booting the HTTP server, WebSocket hub or IRC manager.

import express from 'express';
import type { Express, ErrorRequestHandler } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import path from 'path';

import authRouter from './routes/auth.js';
import networksRouter from './routes/networks.js';
import networkPresetsRouter from './routes/networkPresets.js';
import settingsRouter from './routes/settings.js';
import retentionRouter from './routes/retention.js';
import aliasesRouter from './routes/aliases.js';
import highlightRulesRouter from './routes/highlightRules.js';
import highlightsRouter from './routes/highlights.js';
import activityRouter from './routes/activity.js';
import bookmarksRouter from './routes/bookmarks.js';
import searchRouter from './routes/search.js';
import themesRouter from './routes/themes.js';
import avatarSetsRouter from './routes/avatarSets.js';
import pushRouter from './routes/push.js';
import adminRouter from './routes/admin.js';
import uploadsRouter from './routes/uploads.js';
import uploadSessionsRouter from './routes/uploadSessions.js';
import filehostRouter from './routes/filehost.js';
import { isBouncerEnabled } from './utils/bouncerConfig.js';
import uploadersRouter from './routes/uploaders.js';
import localUploadsRouter from './routes/localUploads.js';
import dccRouter from './routes/dcc.js';
import draftsRouter from './routes/drafts.js';
import { exportsRouter, importRouter } from './routes/exports.js';
import buffersRouter from './routes/buffers.js';
import apiTokensRouter from './routes/apiTokens.js';
import configRouter from './routes/config.js';
import aboutRouter from './routes/about.js';
import bouncerRouter from './routes/bouncer.js';
import linkPreviewRouter from './routes/linkPreview.js';
import nodeRouter from './routes/node.js';
import { oauthRouter, wellKnownRouter } from './routes/oauth.js';
import mcpRouter from './services/mcpServer.js';
import { requireApiAuth } from './middleware/apiAuth.js';
import { isNodeMode } from './utils/edition.js';
import { previewsEnabled } from './utils/previews.js';
import { allowedBrowserOrigins } from './utils/corsOrigins.js';
import { isBodyParseError, refuseCompressedBodies } from './middleware/requestBody.js';
import { timeHandlers } from './middleware/timeHandlers.js';

const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  // The JSON parser runs app-wide, ahead of every router, so its errors only
  // reach this handler. Answered with the parser's 4xx and not logged.
  if (isBodyParseError(err)) {
    if (res.headersSent) return next(err);
    res.status(err.status).json({ error: 'invalid_request' });
    return;
  }
  console.error('[lurker] error:', err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'internal error' });
};

export interface BuildAppOptions {
  /** The built web client to serve. Defaults to vue_client/dist. */
  clientDist?: string;
}

/**
 * `sessionSecret` keys the signed `lurker_session` cookie. Route gating reads the
 * cached edition, so LURKER_EDITION must be set before the first getEdition() call.
 */
export function buildApp(sessionSecret: string, options: BuildAppOptions = {}): Express {
  const app = express();

  // The WS upgrade origin check reads the same allowlist.
  const corsOrigins = allowedBrowserOrigins();
  if (process.env.CORS_ORIGIN && corsOrigins.length === 0) {
    console.warn(
      `[lurker] CORS_ORIGIN is set ("${process.env.CORS_ORIGIN}") but no valid origin parsed from it — cross-origin requests will be rejected. Each entry needs a scheme, e.g. https://irc.example.com`,
    );
  }
  app.use(timeHandlers);
  // Ahead of everything that reads a body, filehost included.
  app.use(refuseCompressedBodies);
  // soju.im/FILEHOST upload URL for IRC clients. Ahead of cors(), since it answers its own
  // preflight for any origin (it takes no cookies), and ahead of express.json, which would
  // parse a .json upload. It takes the bouncer's logins, which a hosted cell does not hold.
  if (!isNodeMode() && isBouncerEnabled()) app.use('/api/filehost', filehostRouter);
  app.use(cors({ origin: corsOrigins, credentials: true }));
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser(sessionSecret));
  // Mounted twice: a request with a body reaches its handler from express.json's
  // own, later next().
  app.use(timeHandlers);

  app.use('/api/auth', authRouter);
  app.use('/api/networks', networksRouter);
  app.use('/api/network-presets', networkPresetsRouter);
  app.use('/api/settings', settingsRouter);
  app.use('/api/retention', retentionRouter);
  app.use('/api/buffers', buffersRouter);
  app.use('/api/highlight-rules', highlightRulesRouter);
  app.use('/api/aliases', aliasesRouter);
  app.use('/api/highlights', highlightsRouter);
  app.use('/api/activity', activityRouter);
  app.use('/api/bookmarks', bookmarksRouter);
  app.use('/api/search', searchRouter);
  app.use('/api/themes', themesRouter);
  app.use('/api/avatar-sets', avatarSetsRouter);
  app.use('/api/push', pushRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/uploads', uploadsRouter);
  app.use('/api/upload-sessions', uploadSessionsRouter);
  app.use('/api/uploaders', uploadersRouter);
  // Unauthenticated serving of local-driver files, protected only by the
  // non-guessable key. Mounted before the SPA fallback. The local driver is not
  // offered in node edition.
  if (!isNodeMode()) {
    // /uploads/local was the mount before #582, kept as an alias: links already
    // pasted into IRC cannot be rewritten.
    app.use('/uploads/local', localUploadsRouter);
    app.use('/uploads', localUploadsRouter);
  }
  app.use('/api/dcc', dccRouter);
  app.use('/api/drafts', draftsRouter);
  app.use('/api/exports', exportsRouter);
  app.use('/api/imports', importRouter);
  app.use('/api/config', configRouter);
  app.use('/api/about', aboutRouter);
  // The hosted edition runs no bouncer.
  if (!isNodeMode() && isBouncerEnabled()) app.use('/api/bouncer', bouncerRouter);
  // Unmounted when the feature is off, so both endpoints 404. The in-route and
  // resolver guards remain as defence in depth.
  if (previewsEnabled()) {
    app.use('/api/link-preview', linkPreviewRouter);
  }

  // The hosted proxy routes by the cp_session cookie and an API token does not
  // name its cell, so node edition does not mount the API token routes.
  if (!isNodeMode()) {
    app.use('/api/api-tokens', apiTokensRouter);
  }
  // Takes an API token or an OAuth access token. Node edition has only the
  // latter, which names its issuing cell so the hosted proxy can route it.
  app.use('/mcp', requireApiAuth, mcpRouter);

  // OAuth for third-party clients (#891). In node edition, registration and
  // discovery belong to the orchestrator in front of the cells. Discovery has to be
  // mounted before express.static, or the SPA fallback answers it with index.html.
  app.use('/api/oauth', oauthRouter);
  if (!isNodeMode()) {
    app.use('/.well-known', wellKnownRouter);
  }

  // Orchestrator-only control surface.
  if (isNodeMode()) {
    app.use('/api/node', nodeRouter);
  }

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  // `assets` is excluded so a missing chunk gets a 404, not index.html with a 200
  // (#571). `.well-known` likewise: a client probing for a document this server
  // does not publish needs a 404 it can act on (#891).
  const clientDist = options.clientDist ?? path.join(import.meta.dirname, '../vue_client/dist');
  app.use(express.static(clientDist));
  app.get(/^\/(?!api|ws|mcp|assets|[.]well-known).*/, (req, res, next) => {
    // The OAuth approval page (#891) must not render in a foreign frame, where an
    // Approve click could be steered. Only this path, so the rest stays embeddable;
    // the page's route forces a full document load, so the headers always reach it.
    // Compared as the client router matches: case-insensitive, trailing slash optional.
    if (req.path.toLowerCase().replace(/\/+$/, '') === '/oauth/authorize') {
      res.set({
        'Content-Security-Policy': "frame-ancestors 'none'",
        'X-Frame-Options': 'DENY',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
    }
    res.sendFile(path.join(clientDist, 'index.html'), (err) => {
      if (err) next();
    });
  });

  app.use(errorHandler);

  return app;
}
