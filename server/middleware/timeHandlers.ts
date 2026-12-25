// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Request, Response, NextFunction } from 'express';
import { timeSyncWork } from '../services/syncWork.js';

// Times the synchronous part of the chain below, so a request that holds the event
// loop is named on the stall line (services/syncWork.ts).
// Mounted twice (app.ts), first and again after the body parsers: a parser calls
// `next()` asynchronously, after the first mount's `next()` has returned. A request
// without a body is timed by both mounts; the longest is kept.
// Labelled by route pattern, never the URL: a path can carry a token.
export function timeHandlers(req: Request, _res: Response, next: NextFunction): void {
  timeSyncWork(
    () =>
      `${req.method} ${req.route ? `${req.baseUrl}${req.route.path}` : req.baseUrl || 'unrouted'}`,
    next,
  );
}
