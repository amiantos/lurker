// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Per-account storage stats for the admin pane. Mounted under routes/admin.ts,
// which supplies requireAuth + requireAdmin.

import fs from 'fs';
import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { DATABASE_FILE } from '../db/index.js';
import { collectStorageAttribution, reclaimableBytes } from '../db/storageStats.js';
import {
  declaredRetentionCeilingLines,
  declaredEventRetentionCeilingHours,
  declaredClosedBufferCeilingDays,
  ceilingState,
} from '../services/retentionLimits.js';

const router = Router();

const CACHE_TTL_MS = 60 * 1000;
let cached: { at: number; payload: Record<string, unknown> } | null = null;
let building: Promise<Record<string, unknown>> | null = null;

function fileBytes(path: string): number {
  try {
    return fs.statSync(path).size;
  } catch {
    return 0;
  }
}

// Below this, fixed schema overhead dominates the bytes/row ratio; it is sent
// as null and the client omits approximate sizes.
const MIN_ROWS_FOR_RATIO = 10_000;

async function buildPayload(): Promise<Record<string, unknown>> {
  const { users, totalMessageRows } = await collectStorageAttribution();
  const dbBytes = fileBytes(DATABASE_FILE);
  const maxLines = declaredRetentionCeilingLines();
  const maxEventHours = declaredEventRetentionCeilingHours();
  const maxClosedBufferDays = declaredClosedBufferCeilingDays();
  return {
    generatedAt: new Date().toISOString(),
    // Whole file over message rows: overestimates slightly, the safe direction
    // for provisioning disk.
    approxBytesPerRow:
      totalMessageRows >= MIN_ROWS_FOR_RATIO ? Math.round(dbBytes / totalMessageRows) : null,
    database: {
      fileBytes: dbBytes,
      walBytes: fileBytes(`${DATABASE_FILE}-wal`),
      reclaimableBytes: reclaimableBytes(),
    },
    // A null value cannot tell "unset" from "declared but unparseable"; the
    // state can.
    ceilings: {
      maxLines,
      maxLinesState: ceilingState('LURKER_MAX_RETENTION_LINES', maxLines),
      maxEventHours,
      maxEventHoursState: ceilingState('LURKER_MAX_EVENT_RETENTION_HOURS', maxEventHours),
      maxClosedBufferDays,
      maxClosedBufferDaysState: ceilingState('LURKER_MAX_CLOSED_BUFFER_DAYS', maxClosedBufferDays),
    },
    users,
  };
}

router.get('/', (req: Request, res: Response, next: NextFunction) => {
  void (async () => {
    try {
      const fresh = req.query.refresh === '1';
      if (!fresh && cached && Date.now() - cached.at <= CACHE_TTL_MS) {
        res.json(cached.payload);
        return;
      }
      // Concurrent requests share one walk.
      if (!building) {
        building = buildPayload().finally(() => {
          building = null;
        });
      }
      const payload = await building;
      cached = { at: Date.now(), payload };
      res.json(payload);
    } catch (err) {
      next(err);
    }
  })();
});

export default router;
