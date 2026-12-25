// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './connection.js';
import { INDEX_BUILD_WARN_ROWS } from './helpers.js';

// External-content FTS5 index over `messages`, its content view and its
// triggers.
//
// Buffer and network are indexed as terms so one MATCH intersects the word
// with the scope, instead of fetching every hit to check its owner (#1302).
// The terms are `buf<id>` and `net<id>`: FTS5 keeps one posting list per term
// across all columns, so bare ids would share a list with each other and with
// numbers typed in chat. That is why the content is a view.
//
// Not detail=column: toFtsMatch quotes each term, a term with punctuation
// tokenizes to a phrase, and phrase queries need full detail.
//
// An external-content delete must replay exactly the indexed values.
// messages_au is guarded because a buffer rename updates only `target` and
// would otherwise reindex the whole channel. `IS NOT`, not `<>`: text and
// buffer_id are nullable.
//
// Editing any statement here rebuilds the index on every deployed database.
const MESSAGES_FTS_OBJECTS: Record<string, string> = (() => {
  const scoped = (row: string) =>
    `${row}.text, 'buf' || ${row}.buffer_id, 'net' || ${row}.network_id`;
  const add = `INSERT INTO messages_fts(rowid, text, buffer, network) VALUES (new.id, ${scoped('new')});`;
  const remove = `INSERT INTO messages_fts(messages_fts, rowid, text, buffer, network) VALUES ('delete', old.id, ${scoped('old')});`;
  const changed = ['id', 'text', 'buffer_id', 'network_id'].map((c) => `old.${c} IS NOT new.${c}`);
  return {
    // Triggers first: a trigger naming a missing table fails any later
    // ALTER TABLE RENAME.
    messages_ai: `CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN ${add} END`,
    messages_ad: `CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN ${remove} END`,
    messages_au: `CREATE TRIGGER messages_au AFTER UPDATE ON messages WHEN ${changed.join(' OR ')} BEGIN ${remove} ${add} END`,
    messages_fts: `CREATE VIRTUAL TABLE messages_fts USING fts5(text, buffer, network, content='messages_fts_src', content_rowid='id')`,
    messages_fts_src: `CREATE VIEW messages_fts_src AS SELECT id, text, 'buf' || buffer_id AS buffer, 'net' || network_id AS network FROM messages`,
  };
})();
const MESSAGES_FTS_TRIGGERS = ['messages_ai', 'messages_ad', 'messages_au'];
// app_meta key: the highest message id indexed. Present only while a fill is
// under way.
const MESSAGES_FTS_FILL_KEY = 'messages_fts_fill';

function messagesFtsFillCursor(): number | undefined {
  const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(MESSAGES_FTS_FILL_KEY) as
    | { value: string }
    | undefined;
  return row === undefined ? undefined : Number(row.value);
}

// Which objects sqlite_master holds exactly as written above.
function messagesFtsLive(): { current: (names: string[]) => boolean; any: boolean } {
  const names = Object.keys(MESSAGES_FTS_OBJECTS);
  const live = new Map(
    (
      db
        .prepare(
          `SELECT name, sql FROM sqlite_master WHERE name IN (${names.map(() => '?').join(', ')})`,
        )
        .all(...names) as { name: string; sql: string }[]
    ).map((r) => [r.name, r.sql]),
  );
  return {
    current: (which) => which.every((name) => live.get(name) === MESSAGES_FTS_OBJECTS[name]),
    any: live.size > 0,
  };
}

/**
 * Builds the index when it is absent, in another shape, or part-built.
 * Returns whether it did anything.
 *
 * `drop` runs before the migrations that rewrite messages rows, so they
 * don't pay FTS writes into an index about to be dropped. `build` runs after
 * the buffer_id backfill.
 *
 * The fill is chunked, not one 'rebuild' transaction that a supervisor can
 * kill and restart from zero: each chunk commits with its cursor, so a killed
 * boot resumes. That is safe only because this runs synchronously at module
 * load, before anything else writes messages. A steady-state boot writes
 * nothing, which matters under Litestream.
 */
export function ensureMessagesFts(phase: 'drop' | 'build' = 'build', chunkRows = 50_000): boolean {
  const live = messagesFtsLive();
  let cursor = messagesFtsFillCursor();
  if (cursor === undefined && live.current(Object.keys(MESSAGES_FTS_OBJECTS))) return false;
  // Table and view as written plus a cursor is a fill to resume. Anything
  // else is dropped whole: the index can't be trusted to match the table.
  const resumable = cursor !== undefined && live.current(['messages_fts', 'messages_fts_src']);
  if (!resumable && (live.any || cursor !== undefined)) {
    db.transaction(() => {
      for (const name of MESSAGES_FTS_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
      db.exec(`DROP TABLE IF EXISTS messages_fts`);
      db.exec(`DROP VIEW IF EXISTS messages_fts_src`);
      db.prepare(`DELETE FROM app_meta WHERE key = ?`).run(MESSAGES_FTS_FILL_KEY);
    }).immediate();
    cursor = undefined;
  }
  if (phase === 'drop') return true;

  const setCursor = db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  if (cursor === undefined) {
    db.transaction(() => {
      for (const name of MESSAGES_FTS_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
      db.exec(MESSAGES_FTS_OBJECTS.messages_fts_src!);
      db.exec(MESSAGES_FTS_OBJECTS.messages_fts!);
      setCursor.run(MESSAGES_FTS_FILL_KEY, '0');
    }).immediate();
    cursor = 0;
  }
  const big = !!db.prepare(`SELECT 1 FROM messages LIMIT 1 OFFSET ?`).get(INDEX_BUILD_WARN_ROWS);
  if (big) {
    console.warn(
      `[db] building the search index (messages_fts) over ${INDEX_BUILD_WARN_ROWS.toLocaleString()}+ ` +
        `messages — blocks startup. Resumable: if the process is killed, the next boot ` +
        `continues from where it stopped.`,
    );
  }
  const started = Date.now();
  // The chunk's last id; undefined past the end.
  const chunkEnd = db.prepare(`SELECT id FROM messages WHERE id > ? ORDER BY id LIMIT 1 OFFSET ?`);
  const lastId = db.prepare(`SELECT max(id) AS id FROM messages`);
  const fill = db.prepare(
    `INSERT INTO messages_fts(rowid, text, buffer, network)
     SELECT id, text, buffer, network FROM messages_fts_src WHERE id > ? AND id <= ?`,
  );
  let chunks = 0;
  for (;;) {
    const from = cursor;
    const done = db
      .transaction(() => {
        const end = chunkEnd.get(from, chunkRows - 1) as { id: number } | undefined;
        const to = end?.id ?? (lastId.get() as { id: number | null }).id ?? from;
        if (to > from) fill.run(from, to);
        if (end) {
          setCursor.run(MESSAGES_FTS_FILL_KEY, String(to));
          cursor = to;
          return false;
        }
        // Triggers go on and the cursor comes off in the same commit, so a
        // part-built index is never taken for a whole one.
        for (const name of MESSAGES_FTS_TRIGGERS) db.exec(MESSAGES_FTS_OBJECTS[name]!);
        db.prepare(`DELETE FROM app_meta WHERE key = ?`).run(MESSAGES_FTS_FILL_KEY);
        return true;
      })
      .immediate();
    if (done) break;
    chunks += 1;
    if (big && chunks % 20 === 0) {
      console.log(`[db] search index: indexed through message id ${cursor}`);
    }
  }
  if (big) {
    console.log(`[db] search index built in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
  return true;
}
