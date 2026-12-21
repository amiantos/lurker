// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What the schema steps use to ask what a database already has, and to add
// what it doesn't.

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

// PRAGMA foreign_key_list(<table>) — one row per foreign key. Used to detect a
// constraint that a migration needs to rewrite, since SQLite can only change a
// foreign key by rebuilding the table.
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

// Above this many rows, a one-shot index build or rebuild gets the "blocks
// startup, do not kill" warning (the builds below and the heals here).
export const INDEX_BUILD_WARN_ROWS = 250_000;

/**
 * Build — or REBUILD — an index whose DDL may have changed under the same
 * name. `CREATE INDEX IF NOT EXISTS` keys on the name alone, so after an edit
 * to an index's columns or predicate a deployed database keeps its stale
 * b-tree forever: INDEXED BY statements fail to prepare (a boot crash-loop a
 * fresh-DB CI run can never see), or reads quietly lose the covering walk
 * they were built for. Comparing the live DDL in sqlite_master with the
 * constant turns "the shape changed" into one ordinary rebuild. Warns on BOTH
 * paths that build on a big table — a stale shape, and an absent index, which
 * is what the next boot sees after a kill mid-rebuild — so the operator is
 * always told not to kill it. Exported so a heal is testable against a
 * deliberately stale index (messagesEqp.test.ts).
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

// The two highlight partial indexes (#1073). Each holds only its stamp's rows
// — rule-matched, or a reply to the user — keyed (buffer_id, id DESC), which
// is what every highlight read seeks. The three payload columns make those
// reads index-ONLY: SQLite never drops `matched_rule_id IS NOT NULL` as
// implied by the partial index's own predicate, so without the stamp in the
// index the feed fetched the table row of every rule highlight just to
// re-check it (one scattered read per highlight per page, 1.2 s cold on the
// #1070 reporter's cell); and countHighlightsNewer filters from_ignored and
// notable, so without those the unread-highlight count fetched a row per
// highlight too. Both columns in both indexes, so the count's reply probe
// (reply_to_self = 1 AND matched_rule_id IS NULL …) is covered as well.
// Partial, so each is small; a rebuild is one pass over the table.
// messagesEqp.test.ts pins COVERING INDEX for the feed and the count.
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

// Recovery for pre-role SELF-HOSTED installs: if no admin exists, promote the
// earliest user so a single-user install that pre-dates the role column keeps
// control. Deliberately SKIPPED in node edition — a cell is managed by the
// orchestrator and has no operator-admin, so auto-promoting a tenant would
// breach the hosted tenant/admin boundary (a tenant must never become admin).
export function backfillFirstAdmin(): void {
  if (isNodeMode()) return;
  const adminCount = (
    db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin'`).get() as { n: number }
  ).n;
  if (adminCount === 0) {
    // Promote the earliest-created user (id ASC) if any exist.
    db.exec(`UPDATE users SET role = 'admin'
             WHERE id = (SELECT id FROM users ORDER BY id LIMIT 1)`);
  }
}
