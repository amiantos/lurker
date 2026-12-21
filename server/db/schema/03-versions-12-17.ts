// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Step 3: the one-shot changes for schema versions 12 to 17, and the
// message indexes.

// The step before this one, first: this file's statements rely on its having run.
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

// Issue #359: fold the old display-only per-channel `muted` flag into the ignore
// engine (see migrateMutedFold.ts). Runs after the ignored_masks rebuild above so
// the table is in its final shape. Best-effort — a failure leaves muted=1 rows to
// retry on the next boot. Gated on the column: the v18 satellite rebuild (below)
// drops `muted` outright — any lingering muted=1 rows were folded on an earlier
// boot by this very call, which always precedes it.
try {
  if (columnExists('channel_notify_settings', 'muted')) foldMutedIntoIgnoreRules(db);
} catch (err) {
  // Log rather than swallow: the self-gating retry masks a deterministic bug as
  // a transient failure, so surface it or a broken fold vanishes silently.
  console.warn('[db] muted→ignore fold migration failed (will retry next boot):', err);
}

// Issue #355: buffer_reads.network_id must be nullable so the app-scoped system
// buffer (no network) can key on it; uniqueness moved to the coalesced index
// idx_buffer_reads_key (a composite PK treats a NULL network_id as distinct and
// wouldn't dedupe the system row). SQLite can't drop NOT NULL / a PK in place, so
// rebuild; rows copy verbatim (real rows keep their network_id and stay unique
// under the coalesced key). Gated on the live column shape — NOT a
// schema_version — so it's idempotent and self-heals a DB left half-migrated (a
// version-gated block can't fix a DB already stamped past it). Runs once, then
// the notnull check no-ops. Placed after the ensureColumn block above so the
// cleared_* columns exist to copy.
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

// Issue #490 native push: p256dh/auth must be nullable. They are Web Push ECDH
// crypto (RFC 8291) and an APNs/FCM device token has no equivalent — a native row
// has nothing truthful to put there, and '' would be a lie the type system would
// then have to believe. SQLite can't drop a NOT NULL in place, so rebuild.
// Shape-gated on p256dh's notnull flag — idempotent, self-heals a half-migrated
// DB, and won't touch a DB already on the new shape. Placed after the
// ensureColumn block above so `transport` and `fail_count` exist to copy.
//
// `endpoint` keeps its global UNIQUE rather than moving to UNIQUE(transport,
// endpoint): a device token and a push-service URL cannot collide in practice, so
// the composite would buy nothing while forcing `transport` through every
// endpoint-keyed call site (get/delete/heartbeat) and the routes above them.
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

// Issue #349 highlight overhaul: `pattern` must be nullable so a pure -mask
// rule (highlight everyone matching a nick!user@host) can carry no keyword, and
// the table gains `mask` + `channels` scope columns. SQLite can't drop a NOT
// NULL in place, so rebuild. The copy remaps the retired kind 'plain' (which
// meant whole-word) to the unified 'full'. Shape-gated on pattern's notnull flag
// — idempotent, self-heals a half-migrated DB, and won't touch a DB already on
// the new shape. FKs off during the swap so the cascade from
// highlight_rule_networks.rule_id doesn't wipe the junction; ids are preserved.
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

// Retire the channels + closed_buffers tables in favor of the first-class
// buffers registry (created in migrate() above). Gated on the legacy table:
// fresh installs never create channels/closed_buffers, so they skip this; any
// older DB still has both (they were created together since the beginning).
//
// Backfill = the union of the three places buffer state used to live, folded
// with the same canonicalization foldBufferCase uses (canonical casing = the
// message-majority variant, ties by target ASC):
//   A. every distinct messages target        → open buffer (existence-with-history)
//   B. every channels row                    → autojoin/key carrier; a row with
//      no history gets state 'closed' + NULL closed_at ("never surfaced"), so
//      the sidebar after this migration shows exactly what it showed before —
//      config-seeded channels still appear only on their join echo
//   C. every closed_buffers row              → state 'closed' (folded; a
//      history-less tombstone still becomes a row so a NOTICE from that nick
//      keeps NOT resurrecting the buffer, same as the old tombstone did)
if (schemaVersion < 16 && tableExists('channels')) {
  // Very old DBs that jump straight here may predate the channels.key column
  // (its ensureColumn used to run unconditionally; it's gone now that fresh
  // installs have no channels table).
  ensureColumn('channels', 'key', 'TEXT');
  const cutover = db.transaction(() => {
    // Capture the closed set (folded, latest closed_at per fork) BEFORE the
    // fold below runs: foldBufferCase DELETES stray-cased closed_buffers rows
    // (in its v9 context those marked a junk fork-variant), but ever since the
    // live paths went folded, a closed row whose casing merely differs from
    // the message-majority casing is genuine user intent — the folded snapshot
    // honored it — and must survive into backfill pass C.
    db.exec(`DROP TABLE IF EXISTS _bf_closed`);
    db.exec(`
      CREATE TEMP TABLE _bf_closed AS
      SELECT user_id, network_id, lower(target) AS lkey,
             MIN(target) AS any_target, MAX(closed_at) AS closed_at
      FROM closed_buffers
      GROUP BY user_id, network_id, lower(target)
    `);
    // Re-run the case-fold repair (the v9 one-shot, for forks that appeared
    // since). The backfill below picks ONE canonical casing per buffer for the
    // registry row, and every read path keys messages/buffer_reads by exact
    // target — so any satellite row still sitting on a fork's other casing
    // would detach: read pointers stop resolving (every snapshot then
    // COUNT-scans the buffer's whole history as unread) and backlog reads see
    // only the majority variant's messages. Folding here guarantees messages,
    // buffer_reads, pins, drafts, and the channels rows all agree with the
    // casing the backfill is about to canonicalize on. No-op when no forks.
    // Its internal db.transaction nests as a savepoint under this one.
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

    // A: history-derived buffers, open by default (C flips the closed ones).
    db.exec(`
      INSERT INTO buffers (user_id, network_id, target, target_folded, kind, state, autojoin)
      SELECT n.user_id, c.network_id, c.canon, c.lkey,
             CASE WHEN substr(c.lkey, 1, 1) IN ('#', '&', '+', '!')
                  THEN 'channel' ELSE 'dm' END,
             'open', 0
      FROM _bf_canon c JOIN networks n ON n.id = c.network_id
      ON CONFLICT(user_id, IFNULL(network_id, 0), target_folded) DO NOTHING
    `);

    // B: channels rows. GROUP BY folded name defends against a post-v9 case
    // fork (joined=MAX, any key wins, earliest created_at). The encrypted key
    // copies verbatim — buffers.key uses the same secretCrypto scheme.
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

    // C: closed flags win over A/B state; latest closed_at survives a case
    // fork. Reads the pre-fold _bf_closed capture, not the closed_buffers
    // table — the fold above deletes stray-cased rows from the latter.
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
  // BEGIN IMMEDIATE, not deferred: the transaction opens with a long READ
  // (the fold's and _bf_canon's full-messages scans) before its first write.
  // Under a deferred BEGIN that read establishes a snapshot, and on a hosted
  // cell Litestream's once-a-second sync writes its own bookkeeping in that
  // window — staling the snapshot so the first write dies with
  // SQLITE_BUSY_SNAPSHOT (non-retryable) and the cell crash-loops on the one
  // boot that migrates (2026-07-19 roswell incident). Taking the write lock
  // up front makes Litestream's checkpoints wait/retry (their normal, harmless
  // behavior) instead of invalidating us.
  cutover.immediate();
}

// --- v17: buffer identity normalization (#695) -------------------------------
//
// messages.buffer_id becomes the read key (see the ensureColumn above and
// server/db/messages.ts); this section establishes it for existing rows.
// Placed AFTER the v16 block on purpose: on a pre-16 database the buffers
// registry is itself derived by that block, and the backfill resolves against
// it.
//
// Flag-driven rather than version-gated: normalizeMessagesBufferIds is
// self-terminating on an app_meta done-flag, each chunk commits its own
// progress cursor, and a mid-run kill resumes on the next boot — the
// restart-loop failure mode of the one-shot idx_messages_unread build (a
// supervisor killing a long non-resumable stall, SQLite rolling it back, the
// next boot starting from zero) structurally cannot happen. Chunking across
// transactions is safe here solely because this runs synchronously at module
// load, before the server accepts work — see normalizeBuffers.ts.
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
    // Deliberately NOT gated on the done-flag: reaching this line means the
    // chunk loop ran to the end of the table (a kill never gets here), so the
    // only not-done case is the stragglers warn above — a handful of rows a
    // future boot retries. Gating would leave that server running buffer_id
    // predicates with no buffer_id index: a full-scan cliff on every read,
    // which is a far worse failure than indexing early.
    //
    // The per-buffer covering index (#469's design, one key column narrower:
    // a 4-byte int replaces int+text). (buffer_id) is the equality prefix,
    // `id DESC` matches the ORDER BY that lets unread-count LIMITs stop
    // early, and (type, from_ignored, notable) ride along purely as payload
    // so the counts are index-ONLY — they must come last or they'd break the
    // range scan. Verify with EXPLAIN QUERY PLAN: "USING COVERING INDEX
    // idx_messages_buf_unread" (messagesEqp.test.ts pins it).
    //
    // This build IS one-shot and non-resumable (an index build can't
    // checkpoint), hence the warn above covers it too; it's a sort over one
    // integer key — measured on the 2.08M-row reference account the old
    // build was ~1s on NVMe, and this one is narrower.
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
    // Only after both successors exist: retire the name-keyed generation.
    // Keeping them would be two dead b-trees maintained on every INSERT (no
    // statement issues their predicate shape anymore); ordering the drops
    // after the creates means no boot ever holds neither generation.
    db.exec(`DROP INDEX IF EXISTS idx_messages_unread`);
    db.exec(`DROP INDEX IF EXISTS idx_messages_matched`);
  }
}

// The highlight partial indexes are healed to their current shape here — see
// ensureHighlightIndexesCurrent beside indexExists.
ensureHighlightIndexesCurrent();

// The full-text index is built here, after the buffer_id backfill above has
// given every row the buffer it is indexed under — see MESSAGES_FTS_OBJECTS.
ensureMessagesFts();

// The search-filter indexes: filter-only searches (from:/in:/on: with no free
// text — searchMessages in db/messages.ts) must satisfy `ORDER BY id DESC
// LIMIT n` from the messages table, and before these existed a from: search
// was a full rowid-desc scan whose stopping point depended on how recently the
// nick spoke (a typo'd nick scanned the whole table, every time).
//
// idx_messages_net serves on:-only; idx_messages_net_nick serves every
// nick-filtered shape ((network_id, nick) equality prefix, `id DESC` for the
// ORDER BY and the `before` cursor, the rest payload-only so wrong-buffer /
// non-chat / ignored / mirrored rows are rejected in-index — same recipe as
// idx_messages_buf_unread above). COLLATE NOCASE on the indexed column is
// load-bearing: searchMessages compares `nick COLLATE NOCASE`, and an index
// without the matching collation is invisible to that predicate.
//
// These two are a PAIR and idx_messages_net must be created first: with only
// the nick index present the planner uses its bare network_id prefix for
// on:-only queries, which has no id-ordering (nick sits between network_id and
// id), so it gathers and sorts the network's entire history — measurably worse
// than the full scan it replaced. messagesEqp.test.ts pins both plans.
//
// One-shot and non-resumable like the buf_unread build; a sort per index
// (~2.5s + ~14s measured on a 2M-row database on NVMe), run once.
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

// A buffer's rows in TIME order, for the bouncer's CHATHISTORY windows (#1075).
// loadHistoryWindow (db/messages.ts) orders by time, not id — chathistory is a
// timestamp API, and a chained/ZNC upstream can hand us old-time rows with new
// ids — and without this index every window walked the buffer's whole history
// through the id index and sorted it: 97 ms warm and 1.5 s cold on a 300k-row
// buffer, per buffer on every bouncer attach and per page a client scrolls.
// (buffer_id, time) makes LATEST / BEFORE / AFTER / BETWEEN one range seek
// that stops at the LIMIT; the rowid SQLite appends gives the id tie-break
// order for free. Not partial over chat types: the draft/event-playback form
// ORs event rows in, which a chat-types predicate would not imply. ~14% of
// the file (103 MB on a 2.9M-row, 760 MB database; 1.4 s to build on NVMe).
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

// Retention's noise clock (lurker-dev/RETENTION_PLAN.md §3.3): age-based
// pruning needs a time-led access path across EVERY buffer, and the only
// other time index, idx_messages_buf_time, leads with buffer_id — one
// buffer's rows in time order, useless to an age sweep of the whole table.
// Count-based retention deliberately never needed one of these. Partial
// over exactly the early-prune types (roughly a third of rows), so the b-tree
// stays small and every entry the sweep walks is a deletion candidate;
// buffer_id rides along so the per-user ownership join reads index-only.
// The predicate list is GENERATED from shared EARLY_PRUNE_TYPES — the sweep
// statements in db/retention.ts generate theirs the same way (and pin the
// index with INDEXED BY, which refuses to prepare against a predicate the
// query no longer implies). Sorted so the rendering is deterministic.
export const EARLY_PRUNE_TYPES_SQL = [...EARLY_PRUNE_TYPES]
  .sort()
  // '' → '''' escaping: today's members are internal constants, but this
  // string becomes DDL and statement text verbatim — cheap to make that safe
  // against a future type name containing a quote.
  .map((t) => `'${t.replace(/'/g, "''")}'`)
  .join(', ');

/**
 * Build — or REBUILD — the noise-clock index so its predicate always matches
 * the current EARLY_PRUNE_TYPES: after an edit to the shared set a deployed
 * database would otherwise keep its stale index and the INDEXED BY
 * statements in db/retention.ts would fail to prepare AT MODULE LOAD — a boot
 * crash-loop, on every instance, that a fresh-DB CI run can never see. The
 * live-DDL compare is ensureIndexCurrent's; exported so the rebuild path is
 * testable against a deliberately-stale index (messagesEqp.test.ts).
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
