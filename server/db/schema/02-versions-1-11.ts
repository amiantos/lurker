// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Step 2: the one-shot changes for schema versions 1 to 11.

// The step before this one, first: this file's statements rely on its having run.
import './01-columns.js';
import { foldBufferCase } from '../foldBufferCase.js';
import db from './connection.js';
import { type TableInfoRow, ensureColumn, columnExists, tableExists } from './helpers.js';
import { ensureMessagesFts } from './messagesFts.js';

// Schema versioning lets us retire one-shot recovery blocks once every
// production DB has run through them. Bump SCHEMA_VERSION when adding a new
// recovery block, and delete blocks for versions far enough in the past.
export const SCHEMA_VERSION = 32;
const schemaVersionRow = db
  .prepare(`SELECT value FROM app_meta WHERE key = 'schema_version'`)
  .get() as { value: string } | undefined;
export const schemaVersion = schemaVersionRow ? parseInt(schemaVersionRow.value, 10) || 0 : 0;

if (schemaVersion < 1) {
  // Migrate highlight_rules from the old (user_id, auto_managed_network_id)
  // model — which produced a duplicate rule for every network sharing a nick —
  // to a many-to-many junction. No-op on fresh installs.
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

  // Collapse duplicate auto rules: keep the lowest id per (user, pattern,
  // case_sensitive), rewire any junction entries from the duplicates to the
  // canonical row, then delete the duplicates.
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

  // The legacy column had a foreign key to networks(id), and SQLite refuses to
  // ALTER TABLE DROP COLUMN on a column that's part of an FK definition.
  // Foreign keys are disabled during the swap so the cascade from
  // highlight_rule_networks.rule_id doesn't wipe the junction when we drop the
  // old table. ids are preserved, so junction rows continue to point correctly.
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
  // Backfill messages.alt for existing rows. Walk every chat-shaped row in id
  // order, keeping a per-(network_id, target) parity that flips on each one;
  // system events keep alt=0. Fresh installs hit zero rows and finish instantly.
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
  // Rename the existing in-client toast setting key to a unified-intent name.
  // The old key gated only the in-client toast while push fired implicitly,
  // so it was misleading. The new key governs the user's intent ("notify me
  // about highlights") and the existing visibility gate picks toast vs push.
  // Migration is value-preserving: read old → write new → drop old, per user.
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
  // Drop NOT NULL on upload_history.thumbnail so text uploads (which have no
  // thumbnail) can be recorded. SQLite can't ALTER COLUMN, so rebuild the
  // table and copy rows over. Indexes are recreated below.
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
  // Seed networks.position so existing rows keep their original (id-asc) order
  // in the sidebar after the column lands. Per-user numbering: each user's
  // networks renumber 0..n-1 independently so reorders never collide across
  // accounts. Fresh installs see no rows here.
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

// tableExists gate: fresh installs never create closed_buffers (retired by
// schemaVersion 16) and have no pinned rows to repair — see the v9 gate below.
if (schemaVersion < 7 && tableExists('closed_buffers')) {
  // Issue #112 backfill: before this version, close-buffer left the
  // pinned_buffers row intact. The client filters the pinned section by open
  // buffers, so the orphan was invisible — but it made the client's pin set
  // smaller than the server's, and the next reorder failed the set-match
  // check in reorderPins and snapped back. Drop the orphans (target also in
  // closed_buffers), then renumber positions per (user, network) so they
  // stay dense (0..n-1) as the rest of the code assumes.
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

// Gated on the legacy channels table: fresh installs no longer create the
// channels/closed_buffers tables the fold repairs (retired by schemaVersion 16),
// so a fresh DB — which starts at schemaVersion 0 and runs every block — must
// skip this one. Any DB that actually needs the fold predates v16 and still has
// the tables.
if (schemaVersion < 9 && tableExists('channels')) {
  // Issue #268/#289/#327 repair: a server relaying a different case than we
  // joined/opened with (DALnet's registered #Christian vs the #christian we
  // joined; a DM peer presented as `bob` vs the `Bob` we /query'd) forked a
  // second, metadata-less buffer keyed by the stray case. The live paths now
  // fold case forward; this one-shot merges any already-forked buffers into
  // their canonical case across every target-keyed table. Canonical = the case
  // variant carrying the most messages — i.e. the buffer you actually used. Ties
  // (equal counts) break by `target ASC`, purely for determinism. A target that
  // never drifted (a single case) maps to itself and is left untouched, so
  // #idleRPG stays #idleRPG. The ':'-virtual buffers are never folded; fresh
  // installs match no rows. scope 'all' covers channels AND DMs (and &/+/!
  // channels): the DM fork was found later (#289/#327) but the affected DBs are
  // still pre-9, so folding everything here cleans them on upgrade without a
  // separate migration. The logic lives in foldBufferCase() so the operator
  // script (tools/fold-buffer-case.ts) re-runs the exact same merge on demand.
  // report:false skips the human-facing fork summary (two extra `messages`
  // scans) the migration would only discard.
  foldBufferCase(db, { scope: 'all', report: false });
}

if (schemaVersion < 10) {
  // Issue #301: overhaul the ignore system to irssi's model. The old
  // ignored_masks held a single NOT NULL `mask` under a
  // UNIQUE(user_id,network_id,mask) constraint. The new shape adds optional
  // channels/pattern/pattern_kind/levels/is_except/expires_at, makes mask
  // nullable (NULL = anyone), and drops the UNIQUE so one mask can carry
  // different levels/channels. Changing a constraint requires a table rebuild.
  // Every legacy row becomes an ALL-level, no-pattern, all-channel rule — i.e.
  // "hide everything from this mask", exactly what it meant before. FKs are
  // toggled off during the swap so the cascade doesn't fire on DROP; id and
  // created_at are preserved. Fresh installs already have the new shape (the
  // CREATE TABLE in migrate() ran first) and this copies zero rows.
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
  // Issue #350: make ignore scoping global-by-default. network_id was NOT NULL
  // (every rule tied to one network); now NULL means a global rule that applies
  // on every network. SQLite can't drop a NOT NULL via ALTER, so rebuild the
  // table — same swap shape as the #301 migration. Existing rows keep their
  // network_id verbatim (they stay network-scoped; nothing silently becomes
  // global), only the column constraint changes. Fresh installs already have the
  // nullable shape from the CREATE TABLE above, so detect the old NOT NULL via
  // table_info and skip the rebuild when it's already nullable (copies zero work).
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
