// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Step 5: the uploader seed, the schema version write, and the unread-count triggers.

// The previous step must have run first.
import './04-versions-18-on.js';
import { migrateSmartFilterToEventMode } from '../migrateEventMode.js';
import { renameCtcpPrivateBuffer } from '../migrateCtcpMsgbuffer.js';
import {
  SERVER_COUNTABLE_TYPES_SQL,
  UNREAD_RULE_COLUMNS,
  countableSql,
  serverBufferSql,
} from '../unreadRule.js';
import {
  seedUploaderConfig,
  reconcileBuiltInUploaders,
  reconcileLegacyUploadSettings,
  renameHoarderDriver,
  reconcileHostedUploaderFromEnv,
} from '../uploaderConfigSeed.js';
import db from './connection.js';
import { ensureColumn } from './helpers.js';
import { SCHEMA_VERSION, schemaVersion } from './02-versions-1-11.js';

// Gated on the current SCHEMA_VERSION, not a fixed one: the seed is idempotent,
// so a version bump re-runs it to add newly built-in instance rows (#510).
let uploaderSeedOk = true;
if (schemaVersion < SCHEMA_VERSION) {
  try {
    seedUploaderConfig(db);
  } catch (err) {
    uploaderSeedOk = false;
    console.warn('[db] uploader-config seed migration failed (will retry next boot):', err);
  }
}

// Every boot, not version-gated, so a newly added built-in reaches an
// already-migrated DB (#511).
try {
  reconcileBuiltInUploaders(db);
} catch (err) {
  console.warn('[db] built-in uploader reconcile failed:', err);
}

// Must run after the built-in reconcile, which creates the instance rows this
// points users at (#514).
try {
  reconcileLegacyUploadSettings(db);
} catch (err) {
  console.warn('[db] legacy upload-settings reconcile failed:', err);
}

// Must run after the legacy reconcile, which can still mint rows, and before the
// hosted reconcile, which finds its row by driver id (#537).
try {
  renameHoarderDriver(db);
} catch (err) {
  console.warn('[db] hoarder→dropper driver rename failed:', err);
}

// Every boot, so a deploy that rotates LURKER_NODE_UPLOAD_API_KEY or changes the
// caps takes effect.
try {
  reconcileHostedUploaderFromEnv(db);
} catch (err) {
  console.warn('[db] hosted uploader env reconcile failed:', err);
}

try {
  migrateSmartFilterToEventMode(db);
} catch (err) {
  console.warn('[db] smart-filter→event-tier migration failed (will retry next boot):', err);
}

try {
  renameCtcpPrivateBuffer(db);
} catch (err) {
  console.warn('[db] ctcp.msgbuffer private→auto rename failed (will retry next boot):', err);
}

// buffer_id-leading: without these a `DELETE FROM buffers` cascade full-scans
// both tables per deleted buffer. Created after the v18 rebuild, which recreates
// the tables.
db.exec(`CREATE INDEX IF NOT EXISTS idx_buffer_reads_buffer_id ON buffer_reads(buffer_id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_input_history_buffer_id ON input_history(buffer_id)`);

// A failed uploader seed leaves schema_version un-bumped so it retries next boot.
if (schemaVersion < SCHEMA_VERSION && uploaderSeedOk) {
  db.prepare(
    `INSERT INTO app_meta (key, value) VALUES ('schema_version', ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(SCHEMA_VERSION));
}

// Created after the rebuilds, which drop a table together with its indexes.
db.exec(`CREATE INDEX IF NOT EXISTS idx_highlight_rules_user ON highlight_rules(user_id)`);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_auto_rule_unique
         ON highlight_rules(user_id, pattern, case_sensitive)
         WHERE auto_managed = 1`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_ignored_masks_user_net
         ON ignored_masks(user_id, network_id)`);

// Dropped by the push_subscriptions rebuild (#490).
db.exec(`CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id)`);

// The OAuth token that registered the subscription, so revoking the app cascades;
// NULL when registered through a session (#891). Added after the
// push_subscriptions rebuild, which copies an explicit column list and would drop it.
ensureColumn(
  'push_subscriptions',
  'oauth_token_id',
  'INTEGER REFERENCES oauth_tokens(id) ON DELETE CASCADE',
);
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_push_subs_oauth_token ON push_subscriptions(oauth_token_id)`,
);

// The stored unread count (#1436). Kept by triggers on `messages` because rows
// also arrive by import, leave by retention and move between buffers in a merge.
//   unread_after_id  the read pointer the count is relative to; a count is used
//                    only by a caller asking about this same pointer, so a
//                    pointer moved by an import, a merge or an older build
//                    reads as not counted, never as a wrong number.
//   unread_count     countable rows with id > unread_after_id. NULL: not counted.
//   unread_fill_id   set while a count is built in chunks: it covers ids up to it.
ensureColumn('buffers', 'unread_after_id', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('buffers', 'unread_count', 'INTEGER');
ensureColumn('buffers', 'unread_fill_id', 'INTEGER');

const UNREAD_TRIGGERS: Record<string, string> = (() => {
  const apply = (row: 'new' | 'old', sign: '+' | '-') => `
    UPDATE buffers
       SET unread_count = unread_count ${sign} 1
     WHERE id = ${row}.buffer_id
       AND unread_count IS NOT NULL
       AND ${row}.id > unread_after_id
       AND (unread_fill_id IS NULL OR ${row}.id <= unread_fill_id)
       AND ${countableSql(row, serverBufferSql(''))};`;
  // Cheap gate before the `buffers` seek: most rows are membership noise.
  const mayCount = (row: 'new' | 'old') =>
    `${row}.from_ignored = 0 AND ${row}.type IN ${SERVER_COUNTABLE_TYPES_SQL}`;
  const changed = UNREAD_RULE_COLUMNS.map((c) => `old.${c} IS NOT new.${c}`).join(' OR ');
  return {
    messages_unread_ai: `CREATE TRIGGER messages_unread_ai AFTER INSERT ON messages WHEN ${mayCount('new')} BEGIN ${apply('new', '+')} END`,
    messages_unread_ad: `CREATE TRIGGER messages_unread_ad AFTER DELETE ON messages WHEN ${mayCount('old')} BEGIN ${apply('old', '-')} END`,
    messages_unread_au: `CREATE TRIGGER messages_unread_au AFTER UPDATE ON messages WHEN ${changed} BEGIN ${apply('old', '-')} ${apply('new', '+')} END`,
  };
})();

export function ensureUnreadTriggersCurrent(): void {
  const names = Object.keys(UNREAD_TRIGGERS);
  const live = new Map(
    (
      db
        .prepare(
          `SELECT name, sql FROM sqlite_master
            WHERE type = 'trigger' AND name IN (${names.map(() => '?').join(', ')})`,
        )
        .all(...names) as { name: string; sql: string }[]
    ).map((r) => [r.name, r.sql]),
  );
  if (names.every((name) => live.get(name) === UNREAD_TRIGGERS[name])) return;
  db.transaction(() => {
    for (const name of names) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    // Existing counts were made without these triggers watching.
    db.exec(`UPDATE buffers SET unread_count = NULL, unread_fill_id = NULL
              WHERE unread_count IS NOT NULL OR unread_fill_id IS NOT NULL`);
    for (const name of names) db.exec(UNREAD_TRIGGERS[name]!);
  }).immediate();
}
ensureUnreadTriggersCurrent();
