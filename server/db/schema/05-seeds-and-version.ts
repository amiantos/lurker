// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Step 5: the uploader seed, the write of the schema version, and the
// stored unread count's triggers.

// The step before this one, first: this file's statements rely on its having run.
import './04-versions-18-on.js';
import { migrateSmartFilterToEventMode } from '../migrateEventMode.js';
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

// Issue #510: seed the uploader data model — instance x0/catbox rows +
// per-user conversion of existing uploads.* settings (self-host), or a single
// locked hosted uploader from env + allow_user_defined=0 (hosted). Behavior is
// byte-identical post-migration. Passed `db` (not importing it) to avoid an
// import cycle, matching foldMutedIntoIgnoreRules above. See db/uploaderConfigSeed.ts.
//
// The gate is the current SCHEMA_VERSION (not a fixed 14) because the seed is
// fully idempotent: bumping the version re-runs it to introduce a newly-added
// built-in instance row on already-migrated installs without a bespoke block.
// v15 (#511) adds the self-host `local` disk uploader this way — a DB seeded at
// v14 by P0 has no `local` row, so the dropdown would resolve to nothing and
// fall back to x0 until this re-seed creates it.
let uploaderSeedOk = true;
if (schemaVersion < SCHEMA_VERSION) {
  try {
    seedUploaderConfig(db);
  } catch (err) {
    // Leave schema_version un-bumped (see the version write below) so this
    // genuinely retries next boot rather than being permanently skipped. The
    // seed is idempotent, so a retry after a partial/failed run is safe.
    uploaderSeedOk = false;
    console.warn('[db] uploader-config seed migration failed (will retry next boot):', err);
  }
}

// Ensure the self-host built-in instance uploaders exist on every boot
// (idempotent). Independent of the version-gated seed above so a newly-added
// built-in (the #511 local disk driver) reaches an already-migrated DB even
// though its schema_version won't re-trigger the one-shot seed.
try {
  reconcileBuiltInUploaders(db);
} catch (err) {
  console.warn('[db] built-in uploader reconcile failed:', err);
}

// Fold the legacy per-user `uploads.*` credential/selection keys into real
// uploader_config rows and delete them (#514). MUST run after the built-in
// reconcile above, which is what guarantees the instance rows this points users
// at actually exist. Self-terminating: once the keys are gone it's a no-op.
try {
  reconcileLegacyUploadSettings(db);
} catch (err) {
  console.warn('[db] legacy upload-settings reconcile failed:', err);
}

// Rewrite the old `hoarder` driver id to `dropper` (#537). Every boot, idempotent,
// self-terminating. MUST come after the legacy reconcile above (the last thing that
// can still mint a row from legacy keys) and BEFORE the hosted reconcile below,
// which finds its row by driver id.
try {
  renameHoarderDriver(db);
} catch (err) {
  console.warn('[db] hoarder→dropper driver rename failed:', err);
}

// Re-sync the hosted locked uploader from env on every boot — idempotent no-op on
// self-host and when the hosted upload env is unset. The config now lives in the
// DB row, so this is what lets a deploy that rotates LURKER_NODE_UPLOAD_API_KEY or
// changes the caps still take effect.
try {
  reconcileHostedUploaderFromEnv(db);
} catch (err) {
  console.warn('[db] hosted uploader env reconcile failed:', err);
}

// Carry the retired `chat.smart_filter` switch onto the `chat.events` tier
// (#666). Every boot, idempotent, self-terminating — see db/migrateEventMode.ts
// for why it writes both the desktop and the mobile key.
try {
  migrateSmartFilterToEventMode(db);
} catch (err) {
  console.warn('[db] smart-filter→event-tier migration failed (will retry next boot):', err);
}

// buffer_id-leading indexes on the two satellite tables that scale with the
// INSTANCE (not the user): a `DELETE FROM buffers` cascades into eight child
// tables, and every one of them is keyed (user_id, buffer_id) — without these
// the cascade full-scans buffer_reads and input_history per deleted buffer.
// Interactive closes paid that once; closed-buffer GC (retention plan §4.5)
// deletes buffers in bulk on the shared connection, where a per-delete scan
// that grows with the instance is the event-loop-starvation class again.
// After the v18 rebuild on purpose (those tables are recreated there).
db.exec(`CREATE INDEX IF NOT EXISTS idx_buffer_reads_buffer_id ON buffer_reads(buffer_id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_input_history_buffer_id ON input_history(buffer_id)`);

// Gate on uploaderSeedOk: if the uploader seed threw, leave schema_version
// un-bumped so the seed retries on the next boot instead of being silently
// skipped forever (the other version blocks are shape/data-gated, so re-running
// them is a no-op).
if (schemaVersion < SCHEMA_VERSION && uploaderSeedOk) {
  db.prepare(
    `INSERT INTO app_meta (key, value) VALUES ('schema_version', ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(SCHEMA_VERSION));
}

// Indexes after any potential rebuild (rebuild drops the table and all its
// indexes; CREATE IF NOT EXISTS handles both fresh and rebuilt paths).
db.exec(`CREATE INDEX IF NOT EXISTS idx_highlight_rules_user ON highlight_rules(user_id)`);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_auto_rule_unique
         ON highlight_rules(user_id, pattern, case_sensitive)
         WHERE auto_managed = 1`);
// The schemaVersion < 10 rebuild drops this; recreate for both fresh and
// rebuilt paths (migrate() ran before the rebuild, so its CREATE is stale here).
db.exec(`CREATE INDEX IF NOT EXISTS idx_ignored_masks_user_net
         ON ignored_masks(user_id, network_id)`);

// (buffer_reads carries no extra indexes since the v18 rebuild: its
// (user_id, buffer_id) PRIMARY KEY serves both the point lookups and the
// per-user scans that idx_buffer_reads_key / idx_buffer_reads_user used to —
// the coalesced-IFNULL uniqueness dance existed only because the name-keyed
// composite treated a NULL network_id as distinct.)

// #490: the push_subscriptions rebuild drops this with the table, and migrate()'s
// CREATE already ran before it — so recreate here for both fresh and rebuilt
// paths. hasEnabledForUser hits it on the push hot path.
db.exec(`CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id)`);

// #891: which OAuth token registered a push subscription, so revoking the app
// deletes its registrations through the cascade. NULL for anything registered
// through a session. Added HERE, after the unversioned push_subscriptions rebuild
// above, and not in the ensureColumn block near the top: that rebuild copies an
// explicit column list into a new table, so on a database still in the pre-#490
// shape a column added earlier would be silently dropped.
ensureColumn(
  'push_subscriptions',
  'oauth_token_id',
  'INTEGER REFERENCES oauth_tokens(id) ON DELETE CASCADE',
);
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_push_subs_oauth_token ON push_subscriptions(oauth_token_id)`,
);

// --- The stored unread count (#1436) ------------------------------------------
//
// Each buffer row carries its own unread count, kept by triggers on `messages`,
// so a badge is a row read instead of a walk of the buffer's unread range. That
// walk ran for every countable line and once per buffer on connect, and was
// capped at 1000 rows to bound it, which is why a badge could only say ">999".
//
//   unread_after_id  the read pointer the count is relative to. A count is
//                    only used for a caller asking about this same pointer, so
//                    a pointer moved by anything that doesn't know about the
//                    count (an import, a merge, an older build after a
//                    rollback) reads as "not counted", never as a wrong number.
//   unread_count     countable rows with id > unread_after_id. NULL: not counted.
//   unread_fill_id   set while a count is being built in chunks (see
//                    unreadCounts.ts): the count then covers only ids up to it.
//
// Triggers and not a bump beside insertMessage because rows also arrive by
// import, leave by retention and move between buffers in a merge; a trigger
// sees all of them. They are rebuilt when the rule's SQL changes, and every
// count is dropped with them: a count kept under another rule is not this one.
ensureColumn('buffers', 'unread_after_id', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('buffers', 'unread_count', 'INTEGER');
ensureColumn('buffers', 'unread_fill_id', 'INTEGER');

const UNREAD_TRIGGERS: Record<string, string> = (() => {
  // One row's worth, added to or taken from the buffer it sits in. The WHERE is
  // on the `buffers` row: counted at all, the row is past the pointer, and (in a
  // fill) inside the part already walked.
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
    // Whatever was counted, it was counted without these triggers watching.
    db.exec(`UPDATE buffers SET unread_count = NULL, unread_fill_id = NULL
              WHERE unread_count IS NOT NULL OR unread_fill_id IS NOT NULL`);
    for (const name of names) db.exec(UNREAD_TRIGGERS[name]!);
  }).immediate();
}
ensureUnreadTriggersCurrent();
