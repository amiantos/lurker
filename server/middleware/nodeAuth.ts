// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { timingSafeEqual } from 'crypto';
import type { NextFunction, Request, Response } from 'express';

// Authenticates the control plane to a cell's node-control API with the
// pre-shared LURKER_NODE_SECRET. Separate from user sessions and API tokens.

export function getNodeSecret(): string | null {
  const raw = (process.env.LURKER_NODE_SECRET || '').trim();
  return raw || null;
}

function secretsMatch(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  // timingSafeEqual throws on a length mismatch.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function requireNodeAuth(req: Request, res: Response, next: NextFunction): void {
  const expected = getNodeSecret();
  if (!expected) {
    // Fail closed: without a secret the API is unconfigured, not open.
    res.status(503).json({ error: 'node control API not configured' });
    return;
  }
  const match = /^Bearer\s+(\S+)$/.exec(req.headers.authorization || '');
  const presented = match ? match[1] : '';
  if (!presented || !secretsMatch(presented, expected)) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
}
