// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Lifecycle for per-user data-export jobs.
//
// A request to export account data creates a data_exports row and kicks off a
// background build that writes a .lurk archive to data/exports/<token>.lurk;
// this module updates the row, relays progress to the user's open tabs over the
// WebSocket, and serves the lifecycle endpoints.
//
// Two kinds of job share all of it (#1335): 'account', that .lurk archive, and
// 'logs', chat logs as a zip of text files (logExport.ts). A user holds one of
// each at a time, each replaces only its own kind, and each reports on its own
// WS frame (`export` / `log-export`) so a client that knows only the first
// never takes a logs job for its archive.
//
// The build runs IN-PROCESS via buildExportZip, which streams messages in
// keyset-paginated pages and yields to the event loop between them (see
// exportService). That's what keeps it off the critical path without a worker
// thread: no long-lived cursor is held on the shared connection (so a
// concurrent IRC write can't crash the process — lurker#175) and the loop stays
// responsive on a large export. We deliberately do NOT use worker_threads. The
// original reason was that tsx's module resolution didn't propagate into worker
// threads on Node 22 (then the deployed runtime), so a worker entry couldn't
// import the app's `.js`-specified TS modules. That no longer reproduces on a
// minimal case under tsx 4.23.x on either 22 or 24 — but the shared-connection
// reason above is the load-bearing one and is unaffected, so this stays.

import fs from 'node:fs';
import path from 'node:path';
import db, { DATABASE_FILE } from '../../db/index.js';
import { fanOutToUser } from '../ws/wsHub.js';
import {
  buildExportFilename,
  buildExportZip,
  countExportMessages,
  type ExportProgressFn,
} from './exportService.js';
import {
  buildLogFilename,
  buildLogZip,
  hasLogLines,
  listLogBuffers,
  logBufferLabel,
  type LogBuffer,
  type LogScope,
} from './logExport.js';
import { effectiveSettings } from '../settingsService.js';
import ignoreRulesService from '../rules/ignoreRulesService.js';
import { listForUserGrouped, type RelayBotResult } from '../../db/relayBots.js';
import { foldTargetFor } from '../../db/buffers.js';
import * as systemLog from '../systemLog.js';
import { sqliteUtcToIso } from '../../utils/sqliteDatetime.js';
import {
  createExportJob,
  createLogExportJob,
  getExportJob,
  getActiveJobForUser,
  markRunning,
  updateProgress,
  markDone,
  markError,
  listExpiredJobs,
  listInflightJobs,
  listSupersededDoneJobs,
  deleteJob,
  type ExportJob,
} from '../../db/dataExports.js';

// Artifacts live next to the database, under data/exports/. data/ is already
// gitignored; the dir is created 0700 (owner-only) on boot.
const EXPORTS_DIR = path.join(path.dirname(DATABASE_FILE), 'exports');
// How long a finished artifact survives before the sweep deletes it. Generous
// enough to re-download from another device, short enough that a file full of
// decrypted network passwords doesn't linger.
const TTL_HOURS = 24;
// A logs export holds no credentials, only what was said, so it keeps for a
// week: long enough to come back for from another device.
const LOGS_TTL_HOURS = 7 * 24;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
// WS fan-out is throttled to this cadence (the builder reports once per page);
// status changes always emit immediately.
const PROGRESS_THROTTLE_MS = 800;

let sweepTimer: ReturnType<typeof setInterval> | null = null;
const lastEmitAt = new Map<number, number>();

function ensureExportsDir(): void {
  fs.mkdirSync(EXPORTS_DIR, { recursive: true, mode: 0o700 });
}

function artifactPath(token: string): string {
  return path.join(EXPORTS_DIR, `${token}.lurk`);
}

function safeUnlink(filePath: string | null | undefined): void {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch (_) {
    /* already gone */
  }
}

function getUsername(userId: number): string {
  const row = db.prepare('SELECT username FROM users WHERE id = ?').get(userId) as
    | { username: string }
    | undefined;
  return row?.username || 'user';
}

/** Serialize a job row into the shape the client store/WS consume. */
export function toClientJob(row: ExportJob): Record<string, unknown> {
  return {
    id: row.id,
    status: row.status,
    kind: row.kind,
    scope: row.log_scope,
    scopeLabel: row.log_label,
    includeMessages: !!row.include_messages,
    total: row.total_rows,
    processed: row.processed_rows,
    filename: row.filename,
    byteSize: row.byte_size,
    error: row.error,
    createdAt: sqliteUtcToIso(row.created_at),
    expiresAt: sqliteUtcToIso(row.expires_at),
    downloadable: row.status === 'done',
  };
}

function emit(userId: number, jobId: number): void {
  const row = getExportJob(jobId);
  if (!row) return;
  fanOutToUser(userId, {
    kind: row.kind === 'logs' ? 'log-export' : 'export',
    job: toClientJob(row),
  });
}

function relayProgress(jobId: number, userId: number, processed: number, total: number): void {
  updateProgress(jobId, processed, total);
  const now = Date.now();
  if (now - (lastEmitAt.get(jobId) ?? 0) < PROGRESS_THROTTLE_MS) return;
  lastEmitAt.set(jobId, now);
  emit(userId, jobId);
}

// Build the archive in-process. buildExportZip streams messages in paged
// chunks and yields to the loop between them, so this coexists with live IRC
// traffic on the shared connection without holding a cursor open or starving
// the loop. The artifact is 0600 — it carries decrypted network passwords and
// is only handed back over the authenticated download endpoint.
//
// `write` is the kind's own builder: the .lurk archive, or the logs zip.
async function runBuild(
  job: ExportJob,
  opts: { userId: number; outPath: string; filename: string; ttlHours: number },
  write: (out: fs.WriteStream, onProgress: ExportProgressFn) => Promise<unknown>,
): Promise<void> {
  const out = fs.createWriteStream(opts.outPath, { mode: 0o600 });
  let failed = false;
  try {
    await write(out, (processed, total) => relayProgress(job.id, opts.userId, processed, total));
    const byteSize = fs.statSync(opts.outPath).size;
    markDone(job.id, {
      filePath: opts.outPath,
      filename: opts.filename,
      byteSize,
      ttlHours: opts.ttlHours,
    });
    // Keep only the freshest export of this kind per user — delete the
    // artifacts (and rows) of any earlier completed job.
    for (const old of listSupersededDoneJobs(opts.userId, job.id, job.kind)) {
      safeUnlink(old.file_path);
      deleteJob(old.id);
    }
    emit(opts.userId, job.id);
  } catch (err) {
    failed = true;
    markError(job.id, err instanceof Error ? err.message : String(err));
    emit(opts.userId, job.id);
    systemLog.log({
      scope: 'export',
      level: 'warn',
      text: `Export job ${job.id} failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  } finally {
    // Always release the write handle. On success archiver's pipe has already
    // ended it (destroy is then a harmless no-op); on a mid-build failure the
    // pipe leaves it open, so close it here rather than leak the fd. Drop the
    // partial artifact only after the handle is closed.
    out.destroy();
    if (failed) safeUnlink(opts.outPath);
    lastEmitAt.delete(job.id);
  }
}

/**
 * Start an export for `userId`. Refuses (returns the existing job) if one is
 * already pending/running — one export at a time per user. The heavy build
 * runs in the background; this returns as soon as the job row exists.
 */
export function startExport(
  userId: number,
  includeMessages: boolean,
): { job: ExportJob; alreadyRunning: boolean } {
  const active = getActiveJobForUser(userId);
  if (active) return { job: active, alreadyRunning: true };

  ensureExportsDir();
  const job = createExportJob(userId, includeMessages);
  const total = includeMessages ? countExportMessages(db, userId) : 0;
  markRunning(job.id, total);
  const outPath = artifactPath(job.token);
  const filename = buildExportFilename(getUsername(userId), { includeMessages });
  emit(userId, job.id);

  // Fire-and-forget; runBuild owns all terminal state transitions + WS events.
  void runBuild(
    getExportJob(job.id)!,
    { userId, outPath, filename, ttlHours: TTL_HOURS },
    (out, onProgress) => buildExportZip(db, userId, { includeMessages }, out, onProgress),
  );
  return { job: getExportJob(job.id)!, alreadyRunning: false };
}

// What a logs job covers, named for its reader and for the file.
function describeLogScope(scope: LogScope, buffers: LogBuffer[]): { label: string; file: string } {
  const first = buffers[0]!;
  if (scope.kind === 'buffer') {
    const name = logBufferLabel(first);
    return { label: `${name} on ${first.networkName}`, file: name };
  }
  if (scope.kind === 'network') return { label: first.networkName, file: first.networkName };
  return { label: 'all networks', file: 'all' };
}

// The user's relay-bot marks (/relay) as a lookup by network and nick, folded
// by the network's casemapping as the client's relayBots store folds them.
function relayMarksFor(
  userId: number,
): (networkId: number, nick: string) => RelayBotResult | undefined {
  const byNetwork = new Map<number, Map<string, RelayBotResult>>();
  for (const [networkId, marks] of listForUserGrouped(userId)) {
    const folded = new Map<string, RelayBotResult>();
    for (const mark of marks) folded.set(foldTargetFor(networkId, mark.nick), mark);
    byNetwork.set(networkId, folded);
  }
  return (networkId, nick) => {
    const marks = byNetwork.get(networkId);
    return marks?.size ? marks.get(foldTargetFor(networkId, nick)) : undefined;
  };
}

export type StartLogExport =
  | { job: ExportJob; alreadyRunning: boolean }
  // The scope names nothing of the user's, or nothing in it has a line to write.
  | { error: 'not_found' | 'empty' };

/**
 * Start a logs export (#1335) of one buffer, one network, or everything. One
 * at a time per user, like startExport, and separate from it: a logs export
 * and a .lurk can build side by side.
 */
export function startLogExport(
  userId: number,
  scope: LogScope,
  opts: { pageSize?: number } = {},
): StartLogExport {
  const active = getActiveJobForUser(userId, 'logs');
  if (active) return { job: active, alreadyRunning: true };

  const buffers = listLogBuffers(db, userId, scope);
  if (buffers.length === 0) return { error: scope.kind === 'all' ? 'empty' : 'not_found' };
  if (!hasLogLines(db, buffers)) return { error: 'empty' };

  ensureExportsDir();
  const { label, file } = describeLogScope(scope, buffers);
  const job = createLogExportJob(userId, scope.kind, label);
  // The line count is the build's first step, not the request's: over a whole
  // account it walks the message index, and is taken with yields (logExport).
  markRunning(job.id, 0);
  const outPath = artifactPath(job.token);
  const filename = buildLogFilename(getUsername(userId), file);
  emit(userId, job.id);

  const settings = effectiveSettings(userId, [
    'system.timezone',
    'chat.show_event_host',
    'chat.show_join_account',
    'chat.mode_words',
  ]);
  void runBuild(
    getExportJob(job.id)!,
    { userId, outPath, filename, ttlHours: LOGS_TTL_HOURS },
    (out, onProgress) =>
      buildLogZip(
        db,
        buffers,
        {
          timeZone: settings['system.timezone'],
          showEventHost: !!settings['chat.show_event_host'],
          showJoinAccount: !!settings['chat.show_join_account'],
          modeWords: settings['chat.mode_words'] !== false,
          ignoreRules: (networkId) => ignoreRulesService.getCompiled(userId, networkId),
          relayMark: relayMarksFor(userId),
          pageSize: opts.pageSize,
        },
        out,
        onProgress,
      ),
  );
  return { job: getExportJob(job.id)!, alreadyRunning: false };
}

/** Delete expired artifacts + their rows. Called on an interval and on boot. */
export function sweepExpiredExports(): number {
  let removed = 0;
  for (const job of listExpiredJobs()) {
    safeUnlink(job.file_path);
    deleteJob(job.id);
    removed += 1;
  }
  return removed;
}

// Delete any file in the exports dir that no live row claims — partials left by
// a crash, or artifacts whose row was already swept.
function sweepOrphanFiles(): void {
  let names: string[];
  try {
    names = fs.readdirSync(EXPORTS_DIR);
  } catch (_) {
    return; // dir doesn't exist yet
  }
  const claimed = new Set(
    (db.prepare(`SELECT token FROM data_exports`).all() as { token: string }[]).map(
      (r) => `${r.token}.lurk`,
    ),
  );
  for (const name of names) {
    if (!claimed.has(name)) safeUnlink(path.join(EXPORTS_DIR, name));
  }
}

/**
 * Boot recovery: any job still marked pending/running was orphaned by a
 * restart (its in-process build was abandoned when the process exited). Fail
 * it, drop its partial file, then sweep expired artifacts and orphan files.
 * Call once at startup.
 */
export function recoverInterruptedExports(): void {
  ensureExportsDir();
  for (const job of listInflightJobs()) {
    safeUnlink(artifactPath(job.token));
    markError(job.id, 'interrupted by a server restart');
  }
  sweepExpiredExports();
  sweepOrphanFiles();
}

export function startExportSweeper(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(sweepExpiredExports, SWEEP_INTERVAL_MS);
  sweepTimer.unref();
}

export function stopExportSweeper(): void {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

// Stop the sweeper on graceful shutdown. An in-flight in-process build is
// simply abandoned when the process exits; boot recovery fails its orphaned
// row and removes the partial artifact on next start.
export function shutdownExportJobs(): void {
  stopExportSweeper();
}

/** The absolute path an artifact would live at — used by the download route. */
export function exportArtifactPath(token: string): string {
  return artifactPath(token);
}
