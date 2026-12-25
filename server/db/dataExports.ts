// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { randomBytes } from 'crypto';
import db from './index.js';
import { capText } from '../utils/capText.js';

export type ExportStatus = 'pending' | 'running' | 'done' | 'error';
// 'account' is the .lurk archive; 'logs' is chat logs as plain text (#1335).
// A user holds one job of each.
export type ExportKind = 'account' | 'logs';
export type LogExportScope = 'buffer' | 'network' | 'all';

export interface ExportJob {
  id: number;
  user_id: number;
  status: ExportStatus;
  kind: ExportKind;
  // Logs jobs only.
  log_scope: LogExportScope | null;
  log_label: string | null;
  include_messages: number;
  total_rows: number;
  processed_rows: number;
  filename: string | null;
  file_path: string | null;
  byte_size: number | null;
  token: string;
  error: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  expires_at: string | null;
  downloaded_at: string | null;
}

const insertStmt = db.prepare(`
  INSERT INTO data_exports (user_id, status, include_messages, token, kind, log_scope, log_label)
  VALUES (?, 'pending', ?, ?, ?, ?, ?)
`);

// Only keeps the on-disk path opaque; auth and ownership gate the download.
function newToken(): string {
  return randomBytes(24).toString('hex');
}

export function createExportJob(userId: number, includeMessages: boolean): ExportJob {
  const res = insertStmt.run(userId, includeMessages ? 1 : 0, newToken(), 'account', null, null);
  return getExportJob(Number(res.lastInsertRowid))!;
}

export function createLogExportJob(
  userId: number,
  scope: LogExportScope,
  scopeLabel: string,
): ExportJob {
  const res = insertStmt.run(userId, 1, newToken(), 'logs', scope, capText(scopeLabel, 200));
  return getExportJob(Number(res.lastInsertRowid))!;
}

export function getExportJob(id: number): ExportJob | undefined {
  return db.prepare('SELECT * FROM data_exports WHERE id = ?').get(id) as ExportJob | undefined;
}

export function getExportJobForUser(id: number, userId: number): ExportJob | undefined {
  return db.prepare('SELECT * FROM data_exports WHERE id = ? AND user_id = ?').get(id, userId) as
    | ExportJob
    | undefined;
}

export function getActiveJobForUser(
  userId: number,
  kind: ExportKind = 'account',
): ExportJob | undefined {
  return db
    .prepare(
      `SELECT * FROM data_exports
       WHERE user_id = ? AND kind = ? AND status IN ('pending', 'running')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(userId, kind) as ExportJob | undefined;
}

export function getLatestJobForUser(
  userId: number,
  kind: ExportKind = 'account',
): ExportJob | undefined {
  return db
    .prepare('SELECT * FROM data_exports WHERE user_id = ? AND kind = ? ORDER BY id DESC LIMIT 1')
    .get(userId, kind) as ExportJob | undefined;
}

export function markRunning(id: number, totalRows: number): void {
  db.prepare(
    `UPDATE data_exports
     SET status = 'running', total_rows = ?, started_at = datetime('now')
     WHERE id = ?`,
  ).run(totalRows, id);
}

export function updateProgress(id: number, processedRows: number, totalRows?: number): void {
  // The worker's total is authoritative; markRunning's is an estimate from a
  // different snapshot.
  if (typeof totalRows === 'number' && totalRows > 0) {
    db.prepare('UPDATE data_exports SET processed_rows = ?, total_rows = ? WHERE id = ?').run(
      processedRows,
      totalRows,
      id,
    );
  } else {
    db.prepare('UPDATE data_exports SET processed_rows = ? WHERE id = ?').run(processedRows, id);
  }
}

export function markDone(
  id: number,
  opts: { filePath: string; filename: string; byteSize: number; ttlHours: number },
): void {
  // SQLite's datetime format, so the sweep can compare against datetime('now').
  // The sign is explicit because SQLite resolves '+-N hours' to NULL.
  const sign = opts.ttlHours >= 0 ? '+' : '-';
  const modifier = `${sign}${Math.abs(opts.ttlHours)} hours`;
  db.prepare(
    `UPDATE data_exports
     SET status = 'done', file_path = ?, filename = ?, byte_size = ?,
         expires_at = datetime('now', ?), completed_at = datetime('now')
     WHERE id = ?`,
  ).run(opts.filePath, opts.filename, opts.byteSize, modifier, id);
}

export function markError(id: number, message: string): void {
  db.prepare(
    `UPDATE data_exports
     SET status = 'error', error = ?, completed_at = datetime('now')
     WHERE id = ?`,
  ).run(capText(message, 1000), id);
}

export function markDownloaded(id: number): void {
  db.prepare(`UPDATE data_exports SET downloaded_at = datetime('now') WHERE id = ?`).run(id);
}

export function deleteJob(id: number): void {
  db.prepare('DELETE FROM data_exports WHERE id = ?').run(id);
}

export function listExpiredJobs(): ExportJob[] {
  return db
    .prepare(
      `SELECT * FROM data_exports
       WHERE status = 'done' AND expires_at IS NOT NULL AND expires_at < datetime('now')`,
    )
    .all() as ExportJob[];
}

export function listInflightJobs(): ExportJob[] {
  return db
    .prepare(`SELECT * FROM data_exports WHERE status IN ('pending', 'running')`)
    .all() as ExportJob[];
}

export function listSupersededDoneJobs(
  userId: number,
  keepId: number,
  kind: ExportKind,
): ExportJob[] {
  return db
    .prepare(
      `SELECT * FROM data_exports
       WHERE user_id = ? AND kind = ? AND status = 'done' AND id <> ?`,
    )
    .all(userId, kind, keepId) as ExportJob[];
}
