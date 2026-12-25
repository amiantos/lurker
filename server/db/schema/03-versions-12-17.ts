// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Schema versions 12 to 17 and the message indexes. Relies on the previous step having run.
import './02-versions-1-11.js';
import { foldMutedIntoIgnoreRules } from '../migrateMutedFold.js';
import { EARLY_PRUNE_TYPES } from '../../../shared/eventFilter.js';
import { foldBufferCase } from '../foldBufferCase.js';
import { normalizeMessagesBufferIds, messagesBackfillDone } from '../normalizeBuffers.js';
import db from './connection.js';
import {
  type TableInfoRow,
  ensureColumn,
  columnExists,
  tableExists,
  indexExists,
  INDEX_BUILD_WARN_ROWS,
  ensureIndexCurrent,
  MATCHED_INDEX_DDL,
  ensureHighlightIndexesCurrent,
} from './helpers.js';
import { ensureMessagesFts } from './messagesFts.js';
import { schemaVersion } from './02-versions-1-11.js';

// Fold the per-channel `muted` flag into the ignore engine (#359), after the
// ignored_masks rebuild in the previous step. Gated on the column, which the v18
// satellite rebuild drops, so this must run before it; a failure retries next boot.
try {
  if (columnExists('channel_notify_settings', 'muted')) foldMutedIntoIgnoreRules(db);
} catch (err) {
  console.warn('[db] muted→ignore fold migration failed (will retry next boot):', err);
}

// buffer_reads.network_id must be nullable for the app-scoped system buffer (#355).
// A PK treats NULL network_id as distinct, so uniqueness is idx_buffer_reads_key.
// Gated on the column shape, not schema_version, so a half-migrated DB heals.
// Must run after 01-columns.ts adds the cleared_* columns: the rebuild copies them.
{
  const nrCol = (db.prepare(`PRAGMA table_info(buffer_reads)`).all() as TableInfoRow[]).find(
    (c) => c.name === 'network_id',
  );
  if (nrCol && nrCol.notnull === 1) {
    const rebuild = db.transaction(() => {
      db.exec(`DROP INDEX IF EXISTS idx_buffer_reads_user`);
      db.exec(`
        CREATE TABLE buffer_reads_new (
          user_id INTEGER NOT NULL,
          network_id INTEGER,
          target TEXT NOT NULL,
          last_read_message_id INTEGER NOT NULL,
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          cleared_before_message_id INTEGER,
          cleared_at TEXT,
          PRIMARY KEY (user_id, network_id, target),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO buffer_reads_new
          (user_id, network_id, target, last_read_message_id, updated_at,
           cleared_before_message_id, cleared_at)
        SELECT user_id, network_id, target, last_read_message_id, updated_at,
           cleared_before_message_id, cleared_at
        FROM buffer_reads
      `);
      db.exec(`DROP TABLE buffer_reads`);
      db.exec(`ALTER TABLE buffer_reads_new RENAME TO buffer_reads`);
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

// p256dh/auth must be nullable: an APNs/FCM device token has no Web Push ECDH
// keys (#490). Shape-gated rebuild. `endpoint` stays globally UNIQUE: a device
// token and a push-service URL cannot collide.
// Must run after 01-columns.ts adds `transport` and `fail_count`: the rebuild copies them.
{
  const p256Col = (
    db.prepare(`PRAGMA table_info(push_subscriptions)`).all() as TableInfoRow[]
  ).find((c) => c.name === 'p256dh');
  if (p256Col && p256Col.notnull === 1) {
    const rebuild = db.transaction(() => {
      db.exec(`DROP INDEX IF EXISTS idx_push_subs_user`);
      db.exec(`
        CREATE TABLE push_subscriptions_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          endpoint TEXT NOT NULL UNIQUE,
          transport TEXT NOT NULL DEFAULT 'webpush',
          p256dh TEXT,
          auth TEXT,
          user_agent TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
          fail_count INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO push_subscriptions_new
          (id, user_id, endpoint, transport, p256dh, auth, user_agent, enabled,
           created_at, last_seen_at, fail_count)
        SELECT id, user_id, endpoint, transport, p256dh, auth, user_agent, enabled,
           created_at, last_seen_at, fail_count
        FROM push_subscriptions
      `);
      db.exec(`DROP TABLE push_subscriptions`);
      db.exec(`ALTER TABLE push_subscriptions_new RENAME TO push_subscriptions`);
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

// `pattern` must be nullable so a mask-only rule carries no keyword (#349); the
// copy remaps the retired kind 'plain' to 'full'. Shape-gated rebuild. FKs are
// off so dropping the table does not cascade into highlight_rule_networks.
{
  const patternCol = (
    db.prepare(`PRAGMA table_info(highlight_rules)`).all() as TableInfoRow[]
  ).find((c) => c.name === 'pattern');
  if (patternCol && patternCol.notnull === 1) {
    const rebuild = db.transaction(() => {
      db.exec(`DROP INDEX IF EXISTS idx_highlight_rules_user`);
      db.exec(`DROP INDEX IF EXISTS idx_auto_rule_unique`);
      db.exec(`
        CREATE TABLE highlight_rules_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          pattern TEXT,
          mask TEXT COLLATE NOCASE,
          channels TEXT,
          kind TEXT NOT NULL DEFAULT 'full',
          case_sensitive INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1,
          auto_managed INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO highlight_rules_new
          (id, user_id, pattern, mask, channels, kind, case_sensitive, enabled, auto_managed, created_at)
        SELECT
          id, user_id, pattern, NULL, NULL,
          CASE WHEN kind = 'plain' THEN 'full' ELSE kind END,
          case_sensitive, enabled, auto_managed, created_at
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

// Replace channels + closed_buffers with the buffers registry. Backfill is the
// union of messages targets (A), channels rows (B) and closed_buffers rows (C),
// with canonical casing = the message-majority variant, ties by target ASC.
if (schemaVersion < 16 && tableExists('channels')) {
  // A very old DB may predate channels.key.
  ensureColumn('channels', 'key', 'TEXT');
  const cutover = db.transaction(() => {
    // Capture the closed set before foldBufferCase, which deletes closed_buffers
    // rows whose casing differs from the message-majority one; pass C needs them.
    db.exec(`DROP TABLE IF EXISTS _bf_closed`);
    db.exec(`
      CREATE TEMP TABLE _bf_closed AS
      SELECT user_id, network_id, lower(target) AS lkey,
             MIN(target) AS any_target, MAX(closed_at) AS closed_at
      FROM closed_buffers
      GROUP BY user_id, network_id, lower(target)
    `);
    // Fold case forks first: every read path keys messages/buffer_reads by exact
    // target, so a satellite row on another casing would detach from the
    // registry row. Its transaction nests as a savepoint under this one.
    foldBufferCase(db, { scope: 'all', report: false });
    db.exec(`DROP TABLE IF EXISTS _bf_canon`);
    db.exec(`
      CREATE TEMP TABLE _bf_canon AS
      SELECT network_id, lower(target) AS lkey, target AS canon FROM (
        SELECT network_id, target,
               ROW_NUMBER() OVER (
                 PARTITION BY network_id, lower(target)
                 ORDER BY COUNT(*) DESC, target ASC
               ) AS rn
        FROM messages WHERE target NOT LIKE ':%'
        GROUP BY network_id, target
      ) WHERE rn = 1
    `);

    // A: history-derived buffers, open by default.
    db.exec(`
      INSERT INTO buffers (user_id, network_id, target, target_folded, kind, state, autojoin)
      SELECT n.user_id, c.network_id, c.canon, c.lkey,
             CASE WHEN substr(c.lkey, 1, 1) IN ('#', '&', '+', '!')
                  THEN 'channel' ELSE 'dm' END,
             'open', 0
      FROM _bf_canon c JOIN networks n ON n.id = c.network_id
      ON CONFLICT(user_id, IFNULL(network_id, 0), target_folded) DO NOTHING
    `);

    // B: a channels row with no history becomes 'closed' with NULL closed_at
    // (never surfaced). The encrypted key copies verbatim: buffers.key uses the
    // same secretCrypto scheme.
    db.exec(`
      INSERT INTO buffers
        (user_id, network_id, target, target_folded, kind, state, autojoin, key, created_at)
      SELECT n.user_id, ch.network_id,
             COALESCE(c.canon, ch.name),
             lower(ch.name),
             'channel',
             CASE WHEN c.lkey IS NOT NULL THEN 'open' ELSE 'closed' END,
             MAX(ch.joined),
             MAX(ch.key),
             MIN(ch.created_at)
      FROM channels ch
      JOIN networks n ON n.id = ch.network_id
      LEFT JOIN _bf_canon c ON c.network_id = ch.network_id AND c.lkey = lower(ch.name)
      GROUP BY ch.network_id, lower(ch.name)
      ON CONFLICT(user_id, IFNULL(network_id, 0), target_folded) DO UPDATE SET
        autojoin = MAX(buffers.autojoin, excluded.autojoin),
        key = COALESCE(buffers.key, excluded.key),
        created_at = MIN(buffers.created_at, excluded.created_at)
    `);

    // C: closed wins over A/B state. A history-less tombstone still gets a row,
    // so a NOTICE from that nick does not resurrect the buffer.
    db.exec(`
      INSERT INTO buffers
        (user_id, network_id, target, target_folded, kind, state, autojoin, closed_at)
      SELECT cb.user_id, cb.network_id,
             COALESCE(c.canon, cb.any_target),
             cb.lkey,
             CASE WHEN substr(cb.lkey, 1, 1) IN ('#', '&', '+', '!')
                  THEN 'channel' ELSE 'dm' END,
             'closed', 0, cb.closed_at
      FROM _bf_closed cb
      LEFT JOIN _bf_canon c ON c.network_id = cb.network_id AND c.lkey = cb.lkey
      ON CONFLICT(user_id, IFNULL(network_id, 0), target_folded) DO UPDATE SET
        state = 'closed',
        closed_at = excluded.closed_at
    `);

    db.exec(`DROP TABLE _bf_canon`);
    db.exec(`DROP TABLE _bf_closed`);
    db.exec(`DROP TABLE IF EXISTS closed_buffers`);
    db.exec(`DROP TABLE channels`);
  });
  // BEGIN IMMEDIATE: the transaction opens with a long read, and under a deferred
  // BEGIN a Litestream sync write in that window stales the snapshot, so the
  // first write fails with SQLITE_BUSY_SNAPSHOT (non-retryable).
  cutover.immediate();
}

// v17: backfill messages.buffer_id (#695). Runs after the v16 block, which derives
// the buffers registry it resolves against. Flag-driven and chunked, so a killed
// run resumes on the next boot; chunking across transactions is safe only because
// this runs synchronously at module load.
{
  if (
    !messagesBackfillDone(db) &&
    db.prepare(`SELECT 1 FROM messages LIMIT 1 OFFSET ?`).get(INDEX_BUILD_WARN_ROWS)
  ) {
    console.warn(
      `[db] backfilling messages.buffer_id over ${INDEX_BUILD_WARN_ROWS.toLocaleString()}+ ` +
        `messages — one-time, blocks startup. Resumable: if the process is killed, the next ` +
        `boot continues from where it stopped.`,
    );
  }
  normalizeMessagesBufferIds(db);

  {
    // Not gated on the done-flag: with stragglers left, buffer_id predicates would
    // run with no index. (type, from_ignored, notable) are payload so the unread
    // counts are index-only; they must come last or they break the range scan.
    if (
      !indexExists('idx_messages_buf_unread') &&
      db.prepare(`SELECT 1 FROM messages LIMIT 1 OFFSET ?`).get(INDEX_BUILD_WARN_ROWS)
    ) {
      console.warn(
        `[db] building idx_messages_buf_unread — one-time, blocks startup, not resumable. ` +
          `Do not kill the process.`,
      );
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_buf_unread
             ON messages(buffer_id, id DESC, type, from_ignored, notable)`);
    db.exec(MATCHED_INDEX_DDL);
    // Dropped after the creates so no boot holds neither generation.
    db.exec(`DROP INDEX IF EXISTS idx_messages_unread`);
    db.exec(`DROP INDEX IF EXISTS idx_messages_matched`);
  }
}

ensureHighlightIndexesCurrent();

// Runs after the buffer_id backfill: the FTS index keys each row by its buffer.
ensureMessagesFts();

// Indexes for filter-only searches (from:/in:/on: with no free text).
// COLLATE NOCASE must match searchMessages' `nick COLLATE NOCASE` or the planner
// ignores the index. idx_messages_net must exist first: with only the nick index,
// on:-only queries use its network_id prefix and sort the network's whole history.
if (
  (!indexExists('idx_messages_net') || !indexExists('idx_messages_net_nick')) &&
  db.prepare(`SELECT 1 FROM messages LIMIT 1 OFFSET ?`).get(INDEX_BUILD_WARN_ROWS)
) {
  console.warn(
    `[db] building the search-filter indexes — one-time, blocks startup, not resumable. ` +
      `Do not kill the process.`,
  );
}
db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_net
         ON messages(network_id, id DESC, type, from_ignored, mirrored)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_net_nick
         ON messages(network_id, nick COLLATE NOCASE, id DESC,
                     buffer_id, type, from_ignored, mirrored)`);

// A buffer's rows in time order for the bouncer's CHATHISTORY windows (#1075): a
// chained/ZNC upstream can deliver old-time rows with new ids. Not partial over
// chat types: the draft/event-playback form ORs event rows in.
if (
  !indexExists('idx_messages_buf_time') &&
  db.prepare(`SELECT 1 FROM messages LIMIT 1 OFFSET ?`).get(INDEX_BUILD_WARN_ROWS)
) {
  console.warn(
    `[db] building idx_messages_buf_time — one-time, blocks startup, not resumable. ` +
      `Do not kill the process.`,
  );
}
db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_buf_time ON messages(buffer_id, time)`);

// Time-led index for retention's age sweep across every buffer. Partial over the
// early-prune types; buffer_id makes the ownership join index-only. The predicate
// is generated from EARLY_PRUNE_TYPES, as are the INDEXED BY statements in
// db/retention.ts, and sorted so the DDL is deterministic.
export const EARLY_PRUNE_TYPES_SQL = [...EARLY_PRUNE_TYPES]
  .sort()
  // Quote-escaped because this string becomes DDL verbatim.
  .map((t) => `'${t.replace(/'/g, "''")}'`)
  .join(', ');

/**
 * Builds the index, and rebuilds it when EARLY_PRUNE_TYPES changes: against a stale predicate
 * the INDEXED BY statements in db/retention.ts fail to prepare at module load.
 */
export function ensureNoiseIndexCurrent(): void {
  ensureIndexCurrent(
    'idx_messages_noise_time',
    `CREATE INDEX IF NOT EXISTS idx_messages_noise_time
         ON messages(time, buffer_id)
         WHERE type IN (${EARLY_PRUNE_TYPES_SQL})`,
    'the early-prune type set',
  );
}
ensureNoiseIndexCurrent();
