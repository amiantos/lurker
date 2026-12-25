// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What the schema steps use to inspect a database and add what is missing.

import { isNodeMode } from '../../utils/edition.js';
import db from './connection.js';

export interface TableInfoRow {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

export interface ForeignKeyListRow {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string | null;
  on_update: string;
  on_delete: string;
  match: string;
}

export function ensureColumn(table: string, column: string, def: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as TableInfoRow[];
  if (!cols.find((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  }
}

export function columnExists(table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as TableInfoRow[];
  return !!cols.find((c) => c.name === column);
}

export function tableExists(table: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
}

export function indexExists(name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?`).get(name);
}

export const INDEX_BUILD_WARN_ROWS = 250_000;

/**
 * `CREATE INDEX IF NOT EXISTS` keys on the name alone, so an index whose DDL
 * changed is rebuilt by comparing the live DDL in sqlite_master with `ddl`.
 * On a big table it warns for an absent index too: the boot after a kill mid-rebuild sees one.
 */
export function ensureIndexCurrent(name: string, ddl: string, why: string): void {
  const normalize = (sql: string) =>
    sql
      .replace(/\s+/g, ' ')
      .replace(/IF NOT EXISTS /, '')
      .trim();
  const live = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`)
    .get(name) as { sql: string } | undefined;
  const stale = live !== undefined && normalize(live.sql) !== normalize(ddl);
  if (stale) db.exec(`DROP INDEX ${name}`);
  if (
    (stale || live === undefined) &&
    db.prepare(`SELECT 1 FROM messages LIMIT 1 OFFSET ?`).get(INDEX_BUILD_WARN_ROWS)
  ) {
    console.warn(
      `[db] ${stale ? 'rebuilding' : 'building'} ${name} (${why}) — one-time, blocks startup, ` +
        `not resumable. Do not kill the process.`,
    );
  }
  db.exec(ddl);
}

// The two highlight partial indexes (#1073), keyed (buffer_id, id DESC). The
// payload columns keep highlight reads index-only: SQLite does not treat the
// partial index's predicate as implying `matched_rule_id IS NOT NULL`, and the
// unread-highlight count filters from_ignored and notable.
export const MATCHED_INDEX_DDL = `CREATE INDEX IF NOT EXISTS idx_messages_matched_buf
             ON messages(buffer_id, id DESC, matched_rule_id, from_ignored, notable)
             WHERE matched_rule_id IS NOT NULL`;
const REPLY_INDEX_DDL = `CREATE INDEX IF NOT EXISTS idx_messages_reply_self_buf
         ON messages(buffer_id, id DESC, matched_rule_id, from_ignored, notable)
         WHERE reply_to_self = 1`;
export function ensureHighlightIndexesCurrent(): void {
  ensureIndexCurrent('idx_messages_matched_buf', MATCHED_INDEX_DDL, 'highlight payload columns');
  ensureIndexCurrent('idx_messages_reply_self_buf', REPLY_INDEX_DDL, 'highlight payload columns');
}

// Pre-role self-hosted installs: with no admin, promote the earliest user.
// Skipped in node edition, where a tenant must never become admin.
export function backfillFirstAdmin(): void {
  if (isNodeMode()) return;
  const adminCount = (
    db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin'`).get() as { n: number }
  ).n;
  if (adminCount === 0) {
    db.exec(`UPDATE users SET role = 'admin'
             WHERE id = (SELECT id FROM users ORDER BY id LIMIT 1)`);
  }
}
