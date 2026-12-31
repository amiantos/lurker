// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type Database from 'better-sqlite3';

// Merges buffers forked by target case (#268, #289, #327): some servers relay a
// different case than the one joined or opened. Canonical case is the variant
// with the most messages, ties by target ASC; ':'-virtual buffers never fold.

// Schema version this fold was last audited against; tools/fold-buffer-case.ts
// refuses any other. The migrations call the fold mid-upgrade, before the
// version row is written, so the fold itself cannot be gated. A migration that adds or reshapes a buffer-keyed table
// must re-check TARGET_TABLES and bump this with SCHEMA_VERSION.
export const FOLD_VALIDATED_SCHEMA_VERSION = 9;

export type FoldScope = 'channels' | 'all';

export interface FoldVariant {
  target: string;
  messages: number;
}

export interface FoldGroup {
  networkId: number;
  // lower(target), shared by the variants.
  lkey: string;
  canonical: string;
  variants: FoldVariant[];
}

export interface FoldReport {
  scope: FoldScope;
  applied: boolean;
  // Rows rewritten or dropped (in dryRun, that would be), by table. Empty when
  // report is false.
  rowsAffected: Record<string, number>;
  // Only forks with messages in more than one case; a stray case holding just
  // a draft is still folded and shows in rowsAffected alone.
  forks: FoldGroup[];
}

// Tables keyed by a `target` column; channels.name is handled separately.
// After the v18 rebuild the view-state tables key by buffer_id, so on a
// migrated database only messages.target and any lingering legacy tables are
// still foldable.
const TARGET_TABLES = [
  'messages',
  'input_history',
  'buffer_reads',
  'closed_buffers',
  'pinned_buffers',
  'nicklist_collapsed',
  'channel_notify_settings',
  'user_drafts',
] as const;

export function foldBufferCase(
  db: Database.Database,
  opts: { scope?: FoldScope; dryRun?: boolean; report?: boolean } = {},
): FoldReport {
  const scope: FoldScope = opts.scope ?? 'channels';
  const dryRun = opts.dryRun ?? false;
  // The report costs two more full scans of messages; the migration skips it.
  const wantReport = opts.report ?? true;

  // 'all' covers every channel prefix (#, &, +, !) and DM nicks.
  const pred = (col: string) => (scope === 'all' ? `${col} NOT LIKE ':%'` : `${col} LIKE '#%'`);

  // Table names are literals from TARGET_TABLES, never user input.
  const canonExpr = (t: string) =>
    `(SELECT c.canon FROM _buf_canon c
        WHERE c.network_id = ${t}.network_id AND c.lkey = lower(${t}.target))`;
  const needsFold = (t: string) =>
    `${pred(`${t}.target`)} AND EXISTS (SELECT 1 FROM _buf_canon c
        WHERE c.network_id = ${t}.network_id AND c.lkey = lower(${t}.target)
          AND c.canon <> ${t}.target)`;

  // PRAGMA table_info returns no rows for a missing table.
  const hasTargetColumn = (t: string): boolean =>
    (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).some(
      (c) => c.name === 'target',
    );
  const foldable = TARGET_TABLES.filter(hasTargetColumn);
  const hasChannelsTable = !!db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channels'`)
    .get();

  const work = (): FoldReport => {
    // A prior run on this connection may have left the temp table behind.
    db.exec(`DROP TABLE IF EXISTS _buf_canon`);
    db.exec(`
      CREATE TEMP TABLE _buf_canon AS
      SELECT network_id, lower(target) AS lkey, target AS canon FROM (
        SELECT network_id, target,
               ROW_NUMBER() OVER (
                 PARTITION BY network_id, lower(target)
                 ORDER BY COUNT(*) DESC, target ASC
               ) AS rn
        FROM messages WHERE ${pred('target')}
        GROUP BY network_id, target
      ) WHERE rn = 1
    `);

    // Computed before the apply so counts reflect what will change.
    const rowsAffected: Record<string, number> = {};
    let forks: FoldGroup[] = [];
    if (wantReport) {
      for (const t of foldable) {
        rowsAffected[t] = (
          db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${needsFold(t)}`).get() as { n: number }
        ).n;
      }
      if (hasChannelsTable) {
        rowsAffected['channels'] = (
          db
            .prepare(
              `SELECT COUNT(*) AS n FROM channels
               WHERE ${pred('name')} AND EXISTS (
                 SELECT 1 FROM _buf_canon c
                 WHERE c.network_id = channels.network_id AND c.lkey = lower(channels.name)
                   AND c.canon <> channels.name)`,
            )
            .get() as { n: number }
        ).n;
      }

      const variantRows = db
        .prepare(
          `SELECT m.network_id AS networkId, lower(m.target) AS lkey, m.target AS target,
                  COUNT(*) AS messages
             FROM messages m WHERE ${pred('m.target')}
             GROUP BY m.network_id, m.target`,
        )
        .all() as { networkId: number; lkey: string; target: string; messages: number }[];
      const canonByKey = new Map<string, string>();
      for (const r of db
        .prepare(`SELECT network_id AS networkId, lkey, canon FROM _buf_canon`)
        .all() as {
        networkId: number;
        lkey: string;
        canon: string;
      }[]) {
        canonByKey.set(`${r.networkId}::${r.lkey}`, r.canon);
      }
      const grouped = new Map<string, FoldGroup>();
      for (const r of variantRows) {
        const k = `${r.networkId}::${r.lkey}`;
        let g = grouped.get(k);
        if (!g) {
          g = {
            networkId: r.networkId,
            lkey: r.lkey,
            canonical: canonByKey.get(k) ?? r.target,
            variants: [],
          };
          grouped.set(k, g);
        }
        g.variants.push({ target: r.target, messages: r.messages });
      }
      forks = [...grouped.values()].filter((g) => g.variants.length > 1);
    }

    if (!dryRun) {
      // target is not an indexed input of messages_fts, so its AFTER UPDATE
      // trigger does not fire.
      for (const t of ['messages', 'input_history'].filter((t) =>
        foldable.includes(t as (typeof TARGET_TABLES)[number]),
      )) {
        db.exec(`UPDATE ${t} SET target = ${canonExpr(t)} WHERE ${needsFold(t)}`);
      }

      // UNIQUE(network_id, name). Without the +k key carried over, a keyed
      // channel fails to auto-rejoin after the next reconnect.
      if (hasChannelsTable) {
        db.exec(`
        INSERT INTO channels (network_id, name, joined, created_at, key)
          SELECT ch.network_id, c.canon, ch.joined, ch.created_at, ch.key
          FROM channels ch JOIN _buf_canon c
            ON c.network_id = ch.network_id AND c.lkey = lower(ch.name)
          WHERE ${pred('ch.name')} AND c.canon <> ch.name
        ON CONFLICT(network_id, name) DO UPDATE SET
          joined = MAX(channels.joined, excluded.joined),
          created_at = MIN(channels.created_at, excluded.created_at),
          key = COALESCE(channels.key, excluded.key)
      `);
        db.exec(`
        DELETE FROM channels WHERE ${pred('name')} AND EXISTS (
          SELECT 1 FROM _buf_canon c
          WHERE c.network_id = channels.network_id AND c.lkey = lower(channels.name)
            AND c.canon <> channels.name)
      `);
      }

      // Keeps the furthest read pointer and clear marker so nothing resurfaces
      // as unread.
      if (foldable.includes('buffer_reads')) {
        db.exec(`
        INSERT INTO buffer_reads
          (user_id, network_id, target, last_read_message_id, updated_at,
           cleared_before_message_id, cleared_at)
          SELECT br.user_id, br.network_id, c.canon, br.last_read_message_id, br.updated_at,
                 br.cleared_before_message_id, br.cleared_at
          FROM buffer_reads br JOIN _buf_canon c
            ON c.network_id = br.network_id AND c.lkey = lower(br.target)
          WHERE ${pred('br.target')} AND c.canon <> br.target
        ON CONFLICT(user_id, network_id, target) DO UPDATE SET
          last_read_message_id =
            MAX(buffer_reads.last_read_message_id, excluded.last_read_message_id),
          -- Keep the *furthest* /clear boundary (and its matching cleared_at) so
          -- folding can't un-clear messages the user cleared in the other variant.
          -- NULLIF restores NULL when neither row had a marker.
          cleared_before_message_id = NULLIF(
            MAX(COALESCE(buffer_reads.cleared_before_message_id, 0),
                COALESCE(excluded.cleared_before_message_id, 0)), 0),
          cleared_at = CASE
            WHEN COALESCE(excluded.cleared_before_message_id, 0)
                 > COALESCE(buffer_reads.cleared_before_message_id, 0)
            THEN excluded.cleared_at ELSE buffer_reads.cleared_at END,
          updated_at = MAX(buffer_reads.updated_at, excluded.updated_at)
      `);
        db.exec(`DELETE FROM buffer_reads WHERE ${needsFold('buffer_reads')}`);
      }

      // An off-case row is the junk buffer the user closed; the canonical
      // buffer's own state wins.
      if (foldable.includes('closed_buffers')) {
        db.exec(`DELETE FROM closed_buffers WHERE ${needsFold('closed_buffers')}`);
      }

      // An existing canonical row wins; the off-case row is dropped.
      for (const t of [
        'pinned_buffers',
        'nicklist_collapsed',
        'channel_notify_settings',
        'user_drafts',
      ].filter((t) => foldable.includes(t as (typeof TARGET_TABLES)[number]))) {
        db.exec(`UPDATE OR IGNORE ${t} SET target = ${canonExpr(t)} WHERE ${needsFold(t)}`);
        db.exec(`DELETE FROM ${t} WHERE ${needsFold(t)}`);
      }

      // A dropped duplicate pin leaves a gap; reorderPins assumes 0..n-1.
      if (foldable.includes('pinned_buffers')) {
        db.exec(`
        WITH renum AS (
          SELECT user_id, network_id, target,
                 ROW_NUMBER() OVER (
                   PARTITION BY user_id, network_id ORDER BY position ASC, target ASC
                 ) - 1 AS new_pos
          FROM pinned_buffers
        )
        UPDATE pinned_buffers SET position = (
          SELECT new_pos FROM renum
          WHERE renum.user_id = pinned_buffers.user_id
            AND renum.network_id = pinned_buffers.network_id
            AND renum.target = pinned_buffers.target
        )
      `);
      }
    }

    db.exec(`DROP TABLE _buf_canon`);
    return { scope, applied: !dryRun, rowsAffected, forks };
  };

  // Apply runs in one transaction, so a failure cannot leave a half-folded
  // buffer; dryRun writes only its connection-local temp table and runs
  // outside one.
  // Immediate by name: the tool passes its own connection, not the server's,
  // and the work reads before it writes.
  return dryRun ? work() : db.transaction(work).immediate();
}
