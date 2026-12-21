// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './connection.js';
import { INDEX_BUILD_WARN_ROWS } from './helpers.js';

// The full-text search index (messages_fts), its content view, and the three
// triggers that keep it in step with `messages`. (v3 created it here, over
// `text` alone.)
//
// External-content FTS5: it stores only the inverted index and reads rows
// back by rowid, so the text isn't duplicated.
//
// THREE columns, and the two scope columns are the point (#1302). Over `text`
// alone the index answered "which rows on this INSTANCE hold the word", and
// whose rows they were was checked afterwards, one table fetch per hit. A
// word common on the instance and rare where the user was looking — one DM,
// or everything a newcomer on a busy host owns — fetched every hit there
// was: 106 s of cold reads on a hosted cell for a one-word search inside a
// DM. With the row's buffer and network indexed as terms, searchMessagesSql
// asks for the word AND the scope in one MATCH, and FTS5 intersects the
// posting lists itself.
//
// The scope terms are `buf<id>` and `net<id>`, not the bare ids, and that is
// why the content is a VIEW over messages rather than the table. FTS5 keeps
// one posting list per term across all columns, and a column filter walks
// the whole list: as bare numbers, buffer 33, network 33 and every "33"
// typed in chat would share one, and a search inside buffer 33 would walk
// network 33's entire history (measured: 0.5 ms -> 52 ms). The view is what
// 'rebuild' and 'integrity-check' read, so both still work.
//
// Not detail=column, though it would save 10%: toFtsMatch quotes each term, a
// term with punctuation tokenizes to a PHRASE, and phrase queries need the
// full detail.
//
// Why the triggers look as they do:
// - An external-content delete must replay EXACTLY the values that were
//   indexed, all three columns. A row removed or changed any other way leaves
//   entries nothing detects or heals.
// - messages_au fires only when an indexed input changed, `id` (the rowid the
//   entry is keyed by) included. A buffer rename is `UPDATE messages SET
//   target`, which touches none of them, and unguarded it reindexed a whole
//   channel for nothing (1M rows: 3.55 s -> 1.18 s, 40 MB less growth). A
//   buffer MERGE does move buffer_id (renameBuffer.ts) and reindexes the rows
//   it moves, as it must.
// - `IS NOT`, not `<>`: text and buffer_id are nullable, and `NULL <> x` is
//   NULL, which would skip a row going to or from NULL.
//
// Editing any statement here rebuilds the index on every deployed database
// (ensureMessagesFts compares them with what sqlite_master holds).
const MESSAGES_FTS_OBJECTS: Record<string, string> = (() => {
  const scoped = (row: string) =>
    `${row}.text, 'buf' || ${row}.buffer_id, 'net' || ${row}.network_id`;
  const add = `INSERT INTO messages_fts(rowid, text, buffer, network) VALUES (new.id, ${scoped('new')});`;
  const remove = `INSERT INTO messages_fts(messages_fts, rowid, text, buffer, network) VALUES ('delete', old.id, ${scoped('old')});`;
  const changed = ['id', 'text', 'buffer_id', 'network_id'].map((c) => `old.${c} IS NOT new.${c}`);
  return {
    // Triggers first, so the drop in this order never leaves a trigger whose
    // body names a missing table (which fails any later ALTER TABLE RENAME).
    messages_ai: `CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN ${add} END`,
    messages_ad: `CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN ${remove} END`,
    messages_au: `CREATE TRIGGER messages_au AFTER UPDATE ON messages WHEN ${changed.join(' OR ')} BEGIN ${remove} ${add} END`,
    messages_fts: `CREATE VIRTUAL TABLE messages_fts USING fts5(text, buffer, network, content='messages_fts_src', content_rowid='id')`,
    messages_fts_src: `CREATE VIEW messages_fts_src AS SELECT id, text, 'buf' || buffer_id AS buffer, 'net' || network_id AS network FROM messages`,
  };
})();
const MESSAGES_FTS_TRIGGERS = ['messages_ai', 'messages_ad', 'messages_au'];
// app_meta: the highest message id the fill has indexed. Present only while a
// fill is under way, so its presence IS "the index is incomplete".
const MESSAGES_FTS_FILL_KEY = 'messages_fts_fill';

function messagesFtsFillCursor(): number | undefined {
  const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(MESSAGES_FTS_FILL_KEY) as
    | { value: string }
    | undefined;
  return row === undefined ? undefined : Number(row.value);
}

// Which of the five objects sqlite_master holds exactly as written above.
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
 * Bring the full-text index to the shape above, building it when it is
 * absent, in an older shape, or was left part-built. Returns whether it did
 * anything. Two halves, called from two places in this file:
 *
 * - `phase: 'drop'`, here, before the migrations that rewrite messages rows
 *   (the folds, the buffer_id backfill): an index in an older shape is going
 *   to be rebuilt anyway, so it and its triggers go now, and those rewrites
 *   don't each pay an FTS delete+reinsert into an index about to be dropped
 *   (a database from before the guarded update trigger would otherwise).
 * - `phase: 'build'`, after the buffer_id backfill: create, then fill.
 *
 * The fill is chunked and RESUMABLE, like that backfill and for its reason: a
 * one-shot 'rebuild' reads every message in one transaction, and on a big
 * database with cold storage that is long enough for a supervisor to kill
 * it, roll it back, and start the next boot from zero. Each chunk commits
 * its rows with its cursor, so a kill resumes where it stopped, and the WAL
 * can be checkpointed between chunks instead of growing by the whole index.
 * Chunking across transactions is safe only because this runs synchronously
 * at module load, before anything else writes messages. The triggers are
 * created last, with the cursor's removal: an index without its cursor
 * cleared is never mistaken for a whole one.
 *
 * A steady-state boot reads sqlite_master and one app_meta row and writes
 * nothing, which matters under Litestream.
 *
 * Exported so the build is testable against a deliberately old shape
 * (messagesFtsShape.test.ts); `chunkRows` is the test's to shrink.
 */
export function ensureMessagesFts(phase: 'drop' | 'build' = 'build', chunkRows = 50_000): boolean {
  const live = messagesFtsLive();
  let cursor = messagesFtsFillCursor();
  if (cursor === undefined && live.current(Object.keys(MESSAGES_FTS_OBJECTS))) return false;
  // A fill under way — table and view as written, cursor present — resumes.
  // Anything else is dropped whole: an older shape, or a trigger missing or
  // changed, after which the index can't be trusted to match the table.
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
  // The chunk's last id, found on the primary key; undefined past the end.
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
        // The last chunk: the index is whole, so the triggers go on and the
        // cursor comes off in the same commit.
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
