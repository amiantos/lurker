// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Must run first: the statements below rely on it.
import './01-columns.js';
import { foldBufferCase } from '../foldBufferCase.js';
import db from './connection.js';
import { type TableInfoRow, ensureColumn, columnExists, tableExists } from './helpers.js';
import { ensureMessagesFts } from './messagesFts.js';

// Bump when adding a one-shot block.
export const SCHEMA_VERSION = 32;
const schemaVersionRow = db
  .prepare(`SELECT value FROM app_meta WHERE key = 'schema_version'`)
  .get() as { value: string } | undefined;
export const schemaVersion = schemaVersionRow ? parseInt(schemaVersionRow.value, 10) || 0 : 0;

if (schemaVersion < 1) {
  // Move auto-managed highlight rules from one row per network to a many-to-many junction.
  ensureColumn('highlight_rules', 'auto_managed', 'INTEGER NOT NULL DEFAULT 0');

  const hasLegacyAutoColumn = columnExists('highlight_rules', 'auto_managed_network_id');

  if (hasLegacyAutoColumn) {
    db.exec(`UPDATE highlight_rules
             SET auto_managed = 1
             WHERE auto_managed_network_id IS NOT NULL AND auto_managed = 0`);
    db.exec(`INSERT OR IGNORE INTO highlight_rule_networks (rule_id, network_id)
             SELECT id, auto_managed_network_id
             FROM highlight_rules
             WHERE auto_managed_network_id IS NOT NULL`);
  }

  // Among auto-managed rules, keep the lowest id per (user, pattern, case_sensitive) and repoint the junction rows to it.
  db.exec(`
    WITH canonical AS (
      SELECT MIN(id) AS keep_id, user_id, pattern, case_sensitive
      FROM highlight_rules
      WHERE auto_managed = 1
      GROUP BY user_id, pattern, case_sensitive
    )
    UPDATE highlight_rule_networks
    SET rule_id = (
      SELECT c.keep_id FROM canonical c
      JOIN highlight_rules r ON r.user_id = c.user_id
                            AND r.pattern = c.pattern
                            AND r.case_sensitive = c.case_sensitive
      WHERE r.id = highlight_rule_networks.rule_id
    )
    WHERE rule_id IN (
      SELECT r.id FROM highlight_rules r
      JOIN canonical c ON r.user_id = c.user_id
                      AND r.pattern = c.pattern
                      AND r.case_sensitive = c.case_sensitive
      WHERE r.auto_managed = 1 AND r.id <> c.keep_id
    )
  `);

  db.exec(`DELETE FROM highlight_rules
           WHERE auto_managed = 1
             AND id NOT IN (
               SELECT MIN(id) FROM highlight_rules
               WHERE auto_managed = 1
               GROUP BY user_id, pattern, case_sensitive
             )`);

  // SQLite cannot DROP COLUMN a column that is part of a foreign key, so rebuild the table.
  // Foreign keys are off during the swap so dropping the old table does not cascade into
  // highlight_rule_networks; ids are preserved.
  if (hasLegacyAutoColumn) {
    const rebuild = db.transaction(() => {
      db.exec(`DROP INDEX IF EXISTS uq_highlight_rules_auto`);
      db.exec(`
        CREATE TABLE highlight_rules_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          pattern TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'plain',
          case_sensitive INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1,
          auto_managed INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO highlight_rules_new
          (id, user_id, pattern, kind, case_sensitive, enabled, auto_managed, created_at)
        SELECT
          id, user_id, pattern, kind, case_sensitive, enabled, auto_managed, created_at
        FROM highlight_rules
      `);
      db.exec(`DROP TABLE highlight_rules`);
      db.exec(`ALTER TABLE highlight_rules_new RENAME TO highlight_rules`);
    });
    const prevFk = db.pragma('foreign_keys', { simple: true });
    db.pragma('foreign_keys = OFF');
    try {
      rebuild();
    } finally {
      db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
    }
  }
}

if (schemaVersion < 2) {
  // Backfill messages.alt: parity flips per (network_id, target) on each chat row; system events keep alt=0.
  const stripedRows = db
    .prepare(
      `SELECT id, network_id, target FROM messages
              WHERE type IN ('message', 'action', 'notice')
              ORDER BY id ASC`,
    )
    .all() as Array<{ id: number; network_id: number; target: string }>;
  const setAlt = db.prepare(`UPDATE messages SET alt = ? WHERE id = ?`);
  const backfill = db.transaction(() => {
    const parity = new Map<string, number>();
    for (const row of stripedRows) {
      const key = `${row.network_id}\0${row.target}`;
      const next = (parity.get(key) ?? 1) ^ 1;
      parity.set(key, next);
      setAlt.run(next, row.id);
    }
  });
  backfill();
}

ensureMessagesFts('drop');

if (schemaVersion < 4) {
  const oldKey = 'notifications.highlight.toast.enabled';
  const newKey = 'notifications.highlight.enabled';
  const oldRows = db
    .prepare(`SELECT user_id, value FROM user_settings WHERE key = ?`)
    .all(oldKey) as Array<{ user_id: number; value: string }>;
  const renameKey = db.transaction((rows: Array<{ user_id: number; value: string }>) => {
    const upsert = db.prepare(`
      INSERT INTO user_settings (user_id, key, value, updated_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT (user_id, key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);
    for (const row of rows) upsert.run(row.user_id, newKey, row.value);
    db.prepare(`DELETE FROM user_settings WHERE key = ?`).run(oldKey);
  });
  renameKey(oldRows);
}

if (schemaVersion < 5) {
  // Drop NOT NULL on upload_history.thumbnail (text uploads have none). SQLite cannot ALTER COLUMN, so rebuild.
  const needsRebuild = (() => {
    const cols = db.prepare(`PRAGMA table_info(upload_history)`).all() as TableInfoRow[];
    const thumb = cols.find((c) => c.name === 'thumbnail');
    return !!thumb && thumb.notnull === 1;
  })();
  if (needsRebuild) {
    const rebuild = db.transaction(() => {
      db.exec(`DROP INDEX IF EXISTS idx_upload_history_user`);
      db.exec(`
        CREATE TABLE upload_history_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          provider TEXT NOT NULL,
          url TEXT NOT NULL,
          filename TEXT,
          mime TEXT NOT NULL,
          byte_size INTEGER NOT NULL,
          width INTEGER,
          height INTEGER,
          thumbnail BLOB,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO upload_history_new
          (id, user_id, provider, url, filename, mime, byte_size, width, height, thumbnail, created_at)
        SELECT
          id, user_id, provider, url, filename, mime, byte_size, width, height, thumbnail, created_at
        FROM upload_history
      `);
      db.exec(`DROP TABLE upload_history`);
      db.exec(`ALTER TABLE upload_history_new RENAME TO upload_history`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_upload_history_user
               ON upload_history(user_id, id DESC)`);
    });
    const prevFk = db.pragma('foreign_keys', { simple: true });
    db.pragma('foreign_keys = OFF');
    try {
      rebuild();
    } finally {
      db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
    }
  }
}

if (schemaVersion < 6) {
  // Seed networks.position in id order, numbered 0..n-1 per user.
  const users = db.prepare(`SELECT DISTINCT user_id AS userId FROM networks`).all() as Array<{
    userId: number;
  }>;
  const listForUser = db.prepare(`SELECT id FROM networks WHERE user_id = ? ORDER BY id ASC`);
  const setPos = db.prepare(`UPDATE networks SET position = ? WHERE id = ?`);
  const seed = db.transaction(() => {
    for (const { userId } of users) {
      let i = 0;
      for (const row of listForUser.all(userId) as Array<{ id: number }>) {
        setPos.run(i, row.id);
        i += 1;
      }
    }
  });
  // .immediate(): reads before it writes (#603, #748).
  seed.immediate();
}

// A fresh DB runs every block but never creates closed_buffers (retired by schemaVersion 16).
if (schemaVersion < 7 && tableExists('closed_buffers')) {
  // Drop pins whose buffer was closed, then renumber positions densely (0..n-1) per (user, network) (#112).
  db.exec(`
    DELETE FROM pinned_buffers
    WHERE EXISTS (
      SELECT 1 FROM closed_buffers c
      WHERE c.user_id = pinned_buffers.user_id
        AND c.network_id = pinned_buffers.network_id
        AND c.target = pinned_buffers.target
    )
  `);
  db.exec(`
    WITH renum AS (
      SELECT user_id, network_id, target,
             ROW_NUMBER() OVER (
               PARTITION BY user_id, network_id
               ORDER BY position ASC, target ASC
             ) - 1 AS new_pos
      FROM pinned_buffers
    )
    UPDATE pinned_buffers
    SET position = (
      SELECT new_pos FROM renum
      WHERE renum.user_id = pinned_buffers.user_id
        AND renum.network_id = pinned_buffers.network_id
        AND renum.target = pinned_buffers.target
    )
  `);
}

// Fresh installs never create the channels table (retired by schemaVersion 16).
if (schemaVersion < 9 && tableExists('channels')) {
  // Merge buffers forked by a server relaying a different case than the one joined or queried
  // (#268, #289, #327). Canonical is the variant with the most messages, ties by target ASC.
  // report:false skips the fork summary and its two extra messages scans.
  foldBufferCase(db, { scope: 'all', report: false });
}

if (schemaVersion < 10) {
  // Rebuild ignored_masks into the irssi-style shape (#301): mask becomes nullable (NULL = anyone)
  // and the UNIQUE constraint goes. Legacy rows become ALL-level, all-channel rules.
  // SQLite cannot change a constraint via ALTER, so rebuild. Foreign keys are off during the swap so DROP does not cascade.
  const hasLegacyShape =
    columnExists('ignored_masks', 'mask') && !columnExists('ignored_masks', 'levels');
  if (hasLegacyShape) {
    const rebuild = db.transaction(() => {
      db.exec(`DROP INDEX IF EXISTS idx_ignored_masks_user_net`);
      db.exec(`
        CREATE TABLE ignored_masks_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          network_id INTEGER NOT NULL,
          mask TEXT COLLATE NOCASE,
          channels TEXT,
          pattern TEXT,
          pattern_kind TEXT NOT NULL DEFAULT 'substr',
          levels TEXT NOT NULL DEFAULT 'ALL',
          is_except INTEGER NOT NULL DEFAULT 0,
          expires_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO ignored_masks_new
          (id, user_id, network_id, mask, channels, pattern, pattern_kind, levels, is_except, expires_at, created_at)
        SELECT
          id, user_id, network_id, mask, NULL, NULL, 'substr', 'ALL', 0, NULL, created_at
        FROM ignored_masks
      `);
      db.exec(`DROP TABLE ignored_masks`);
      db.exec(`ALTER TABLE ignored_masks_new RENAME TO ignored_masks`);
    });
    const prevFk = db.pragma('foreign_keys', { simple: true });
    db.pragma('foreign_keys = OFF');
    try {
      rebuild();
    } finally {
      db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
    }
  }
}

if (schemaVersion < 11) {
  // Make ignored_masks.network_id nullable (#350): NULL is a global rule. SQLite cannot drop
  // NOT NULL via ALTER, so rebuild. Existing rows keep their network_id.
  const netCol = (db.prepare(`PRAGMA table_info(ignored_masks)`).all() as TableInfoRow[]).find(
    (c) => c.name === 'network_id',
  );
  if (netCol && netCol.notnull === 1) {
    const rebuild = db.transaction(() => {
      db.exec(`DROP INDEX IF EXISTS idx_ignored_masks_user_net`);
      db.exec(`
        CREATE TABLE ignored_masks_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          network_id INTEGER,
          mask TEXT COLLATE NOCASE,
          channels TEXT,
          pattern TEXT,
          pattern_kind TEXT NOT NULL DEFAULT 'substr',
          levels TEXT NOT NULL DEFAULT 'ALL',
          is_except INTEGER NOT NULL DEFAULT 0,
          expires_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO ignored_masks_new
          (id, user_id, network_id, mask, channels, pattern, pattern_kind, levels, is_except, expires_at, created_at)
        SELECT
          id, user_id, network_id, mask, channels, pattern, pattern_kind, levels, is_except, expires_at, created_at
        FROM ignored_masks
      `);
      db.exec(`DROP TABLE ignored_masks`);
      db.exec(`ALTER TABLE ignored_masks_new RENAME TO ignored_masks`);
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_ignored_masks_user_net ON ignored_masks(user_id, network_id)`,
      );
    });
    const prevFk = db.pragma('foreign_keys', { simple: true });
    db.pragma('foreign_keys = OFF');
    try {
      rebuild();
    } finally {
      db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
    }
  }
}
