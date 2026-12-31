// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Lifecycle for per-user data-export jobs: 'account' (.lurk archive) and 'logs'
// (zip of text files, #1335). One of each per user, each on its own WS frame
// (`export` / `log-export`) so a client that knows only the first ignores logs.
//
// Builds run in-process, paged with yields, not in a worker thread: no cursor
// stays open on the shared connection, so a concurrent IRC write cannot crash
// the process (lurker#175).

import fs from 'node:fs';
import path from 'node:path';
import db, { DATABASE_FILE } from '../../db/index.js';
import { timeSyncWork } from '../syncWork.js';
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

const EXPORTS_DIR = path.join(path.dirname(DATABASE_FILE), 'exports');
// Short, because the artifact holds decrypted network passwords.
const TTL_HOURS = 24;
// A logs export holds no credentials, so it keeps longer.
const LOGS_TTL_HOURS = 7 * 24;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
// Throttles progress frames only; status changes emit immediately.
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

// The artifact is 0600: it carries decrypted network passwords.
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
    // Only the newest export of each kind is kept per user.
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
    // On a mid-build failure archiver's pipe leaves the write handle open;
    // close it before unlinking the partial artifact.
    out.destroy();
    if (failed) safeUnlink(opts.outPath);
    lastEmitAt.delete(job.id);
  }
}

/** Returns the existing job if one is already pending or running. */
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

  void runBuild(
    getExportJob(job.id)!,
    { userId, outPath, filename, ttlHours: TTL_HOURS },
    (out, onProgress) => buildExportZip(db, userId, { includeMessages }, out, onProgress),
  );
  return { job: getExportJob(job.id)!, alreadyRunning: false };
}

function describeLogScope(scope: LogScope, buffers: LogBuffer[]): { label: string; file: string } {
  const first = buffers[0]!;
  if (scope.kind === 'buffer') {
    const name = logBufferLabel(first);
    return { label: `${name} on ${first.networkName}`, file: name };
  }
  if (scope.kind === 'network') return { label: first.networkName, file: first.networkName };
  return { label: 'all networks', file: 'all' };
}

// Relay-bot marks (/relay) by network and nick, folded by the network's
// casemapping as the client's relayBots store folds them.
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
 * One logs export at a time per user (#1335), independent of startExport: a
 * logs export and a .lurk can build side by side.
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
  // The line count walks the message index, so the build takes it, with yields.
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

export function sweepExpiredExports(): number {
  let removed = 0;
  for (const job of listExpiredJobs()) {
    safeUnlink(job.file_path);
    deleteJob(job.id);
    removed += 1;
  }
  return removed;
}

// Removes files no row claims: partials left by a crash, or artifacts whose
// row was already swept.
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

/** Call once at startup: a job still pending or running was orphaned by a restart. */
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
  sweepTimer = setInterval(
    () => timeSyncWork('export sweep', sweepExpiredExports),
    SWEEP_INTERVAL_MS,
  );
  sweepTimer.unref();
}

export function stopExportSweeper(): void {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

// An in-flight build is abandoned; boot recovery fails its row and removes
// the partial artifact.
export function shutdownExportJobs(): void {
  stopExportSweeper();
}

export function exportArtifactPath(token: string): string {
  return artifactPath(token);
}
