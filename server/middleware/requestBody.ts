// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { RequestHandler } from 'express';

// body-parser would pipe a compressed body through zlib before any route or auth
// runs, handing an anonymous caller a decompressor. No Lurker client compresses
// what it sends. Mounted ahead of every body reader.
export const refuseCompressedBodies: RequestHandler = (req, res, next) => {
  const encoding = req.headers['content-encoding'];
  if (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity') {
    res.status(415).json({ error: 'invalid_request' });
    return;
  }
  next();
};

// body-parser failures carry a `type` and a 4xx `status`. The error also holds the
// raw body, which can be a password or an OAuth code, so it is never logged.
export function isBodyParseError(err: unknown): err is { status: number } {
  if (!err || typeof err !== 'object') return false;
  const { type, status } = err as { type?: unknown; status?: unknown };
  return typeof type === 'string' && typeof status === 'number' && status >= 400 && status < 500;
}
