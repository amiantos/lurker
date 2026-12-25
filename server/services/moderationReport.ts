// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Node edition: reports every upload to the control plane's moderation index.
// Best-effort; a failed report never fails the upload, and a periodic flush retries it.

import { isNodeMode } from '../utils/edition.js';
import { USER_AGENT } from '../utils/userAgent.js';
import {
  getUploadForReport,
  listUnsyncedUploads,
  markUploadSynced,
  type UnsyncedUploadRow,
} from '../db/uploadHistory.js';
import * as systemLog from './systemLog.js';

interface ReporterConfig {
  url: string;
  name: string;
  secret: string;
}

// Null when not a configured node.
function readConfig(): ReporterConfig | null {
  if (!isNodeMode()) return null;
  const url = (process.env.LURKER_ORCHESTRATOR_URL || '').trim();
  const name = (process.env.LURKER_NODE_NAME || '').trim();
  const secret = (process.env.LURKER_NODE_SECRET || '').trim();
  if (!url || !name || !secret) return null;
  return { url, name, secret };
}

export function controlPlaneConfigured(): boolean {
  return readConfig() !== null;
}

export interface UploadReport {
  cell_upload_id: number;
  cell_user_id: number;
  url: string;
  thumb_url: string | null;
  mime: string;
  byte_size: number;
  width: number | null;
  height: number | null;
}

// Never throws; false on a non-2xx or a network error.
export async function reportUpload(rec: UploadReport): Promise<boolean> {
  const cfg = readConfig();
  if (!cfg) return false;
  try {
    const res = await fetch(`${cfg.url.replace(/\/+$/, '')}/_cp/moderation/uploads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.secret}`,
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({ cell: cfg.name, ...rec }),
      signal: AbortSignal.timeout(15_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// Reports for one upload are sent one at a time, in order, and mark the row
// synced only if it still holds the thumbnail reported. The control plane keeps
// the last report's thumb_url and deletes only what it has indexed, so a stale
// "no thumbnail" landing after a late poster (#778) would orphan that object.
const reporting = new Map<number, Promise<unknown>>();

function inTurn(uploadId: number, send: () => Promise<boolean>): Promise<boolean> {
  const prior = reporting.get(uploadId) ?? Promise.resolve();
  const run = prior.then(send, send).catch(() => false);
  reporting.set(uploadId, run);
  void run.then(() => {
    if (reporting.get(uploadId) === run) reporting.delete(uploadId);
  });
  return run;
}

async function sendReport(rec: UploadReport): Promise<boolean> {
  const ok = await reportUpload(rec);
  if (ok) markUploadSynced(rec.cell_upload_id, rec.thumb_url);
  return ok;
}

export function reportUploadSoon(rec: UploadReport): void {
  if (!readConfig()) return;
  void inTurn(rec.cell_upload_id, () => sendReport(rec));
}

// Sends the row as it stands when its turn comes, not as it was when asked.
export function reportRow(r: { id: number; user_id: number }): Promise<boolean> {
  return inTurn(r.id, async () => {
    const row: UnsyncedUploadRow | undefined = getUploadForReport(r.user_id, r.id);
    if (!row) return false;
    return sendReport({
      cell_upload_id: row.id,
      cell_user_id: row.user_id,
      url: row.url,
      thumb_url: row.thumbnail_url,
      mime: row.mime,
      byte_size: row.byte_size,
      width: row.width,
      height: row.height,
    });
  });
}

// One batch per call. Stops at the first failure: the control plane is likely still down.
export async function flushUnsyncedUploads(batch = 50): Promise<number> {
  if (!readConfig()) return 0;
  let synced = 0;
  for (const r of listUnsyncedUploads(batch)) {
    if (!(await reportRow(r))) break;
    synced++;
  }
  return synced;
}

/**
 * `code` is the control plane's reason on a refusal ('not_indexed',
 * 'taken_down', …); status 0 means it could not be reached.
 */
export interface OwnerDeleteAnswer {
  status: number;
  code?: string;
  error?: string;
  retryAfter?: number;
}

// Cells hold only the upload key, so the control plane does the deleting. Never throws.
export async function requestOwnerDelete(
  cellUploadId: number,
  cellUserId: number,
): Promise<OwnerDeleteAnswer> {
  const cfg = readConfig();
  if (!cfg) return { status: 0, error: 'not a configured node' };
  try {
    const res = await fetch(`${cfg.url.replace(/\/+$/, '')}/_cp/moderation/uploads/delete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.secret}`,
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({
        cell: cfg.name,
        cell_user_id: cellUserId,
        cell_upload_id: cellUploadId,
      }),
      // The control plane deletes from R2 and purges the CDN before answering, 10s limit each.
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => null)) as { code?: string; error?: string } | null;
    const retry = Number(res.headers.get('retry-after'));
    return {
      status: res.status,
      code: body?.code,
      error: body?.error,
      ...(Number.isFinite(retry) && retry > 0 ? { retryAfter: retry } : {}),
    };
  } catch (err) {
    return { status: 0, error: (err as Error).message };
  }
}

const DEFAULT_INTERVAL_MS = 60_000;
let timer: ReturnType<typeof setInterval> | null = null;

export function startModerationReporter(intervalMs = DEFAULT_INTERVAL_MS): void {
  stopModerationReporter();
  if (!readConfig()) return;
  const tick = async (): Promise<void> => {
    try {
      const n = await flushUnsyncedUploads();
      if (n > 0) {
        systemLog.log({ scope: 'node', text: `synced ${n} upload record(s) to moderation index` });
      }
    } catch {
      /* retried next tick */
    }
  };
  void tick();
  timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
}

export function stopModerationReporter(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
