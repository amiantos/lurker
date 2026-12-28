// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Import order: this file's statements rely on step 3 having run.
import './03-versions-12-17.js';
import { seedFavoritesFromContacts } from '../contactsToFavoritesSeed.js';
import {
  DEFAULT_AVATAR_SET,
  LEGACY_AVATAR_SET_IDS,
  currentAvatarSetId,
} from '../../../shared/avatarTiles.js';
import {
  LAYOUT_SETTING_KEY,
  RENAMED_SETTING_KEYS,
  currentLayoutValue,
  currentSettingKey,
  withCurrentSettingKeys,
} from '../../../shared/settingsRenames.js';
import { foldTargetWith, type Casemapping } from '../../../shared/casemapping.js';
import { unthemeFontRendering } from '../unthemeFontRendering.js';
import { seedReactionUse } from '../seedReactionUse.js';
import {
  mintSentinelBuffers,
  mintOrphanBuffersFromSatellites,
  rebuildSatellitesToBufferId,
} from '../normalizeBuffers.js';
import db from './connection.js';
import { type ForeignKeyListRow, ensureColumn, columnExists, tableExists } from './helpers.js';
import { schemaVersion } from './02-versions-1-11.js';

// v18 (#695): the six per-buffer view-state tables rebuild onto (user_id, buffer_id).
// Shape-gated, so a kill between the rebuild and the version bump re-runs as a no-op. Immediate:
// Litestream can stale a deferred BEGIN's snapshot (#603).
if (schemaVersion < 18 && columnExists('buffer_reads', 'target')) {
  mintSentinelBuffers(db);
  mintOrphanBuffersFromSatellites(db, [
    'buffer_reads',
    'input_history',
    'pinned_buffers',
    'nicklist_collapsed',
    'channel_notify_settings',
    'user_drafts',
  ]);
  const rebuild = db.transaction(() => rebuildSatellitesToBufferId(db));
  const prevFk = db.pragma('foreign_keys', { simple: true });
  db.pragma('foreign_keys = OFF');
  try {
    rebuild.immediate();
  } finally {
    db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
  }
}

// messages.id of the line a draft or history entry replies to. After the v18
// rebuild, which recreates both tables. No foreign key: the line is looked up
// on read, so retention taking it just drops the reply.
ensureColumn('user_drafts', 'reply_message_id', 'INTEGER');
ensureColumn('user_drafts', 'reply_addressed', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('input_history', 'reply_message_id', 'INTEGER');
ensureColumn('input_history', 'reply_addressed', 'INTEGER NOT NULL DEFAULT 0');
// A dev DB that ran the #650 branch early has the table without these.
ensureColumn('upload_sessions', 'state', "TEXT NOT NULL DEFAULT 'open'");
ensureColumn('upload_sessions', 'result', 'TEXT');

// A favorite and a pin are mutually exclusive; the favorite wins. Runs every
// boot for rows that predate the invariant. Position gaps are harmless.
db.exec(`DELETE FROM pinned_buffers WHERE EXISTS (
  SELECT 1 FROM favorite_buffers f
  WHERE f.user_id = pinned_buffers.user_id AND f.buffer_id = pinned_buffers.buffer_id
)`);

// v19: favorites replace contacts. Gated on the table: fresh installs never
// create it. One transaction, so a failure leaves contacts and schema_version
// for a retry next boot.
if (schemaVersion < 19 && tableExists('contacts')) {
  const seeded = db.transaction(() => seedFavoritesFromContacts(db));
  const count = seeded.immediate();
  if (count > 0) console.log(`[db] migrated ${count} friend(s) into buffer favorites`);
}

// v20 (#590): used_by_user_id was ON DELETE SET NULL, so deleting a user made
// the invite they redeemed valid again. Rebuild with CASCADE (SQLite cannot
// alter a foreign key in place) and drop rows with used_at set but no redeemer:
// spent invites whose redeemer was deleted.
// Only a count is logged: an invite token is a credential.
// Gated on the live constraint: fresh installs already have CASCADE.
if (schemaVersion < 20) {
  const usedByFk = (
    db.prepare(`PRAGMA foreign_key_list(invite_tokens)`).all() as ForeignKeyListRow[]
  ).find((f) => f.from === 'used_by_user_id');
  if (usedByFk && usedByFk.on_delete !== 'CASCADE') {
    const rebuild = db.transaction(() => {
      const doomed = (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM invite_tokens
             WHERE used_by_user_id IS NULL AND used_at IS NOT NULL`,
          )
          .get() as { n: number }
      ).n;
      db.exec(`DROP INDEX IF EXISTS idx_invite_tokens_unused`);
      db.exec(`
        CREATE TABLE invite_tokens_new (
          token TEXT PRIMARY KEY,
          created_by INTEGER NOT NULL,
          expires_at TEXT,
          used_by_user_id INTEGER,
          used_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (used_by_user_id) REFERENCES users(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO invite_tokens_new
          (token, created_by, expires_at, used_by_user_id, used_at, created_at)
        SELECT token, created_by, expires_at, used_by_user_id, used_at, created_at
        FROM invite_tokens
        WHERE NOT (used_by_user_id IS NULL AND used_at IS NOT NULL)
      `);
      db.exec(`DROP TABLE invite_tokens`);
      db.exec(`ALTER TABLE invite_tokens_new RENAME TO invite_tokens`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_invite_tokens_unused
               ON invite_tokens(token) WHERE used_by_user_id IS NULL`);
      return doomed;
    });
    const prevFk = db.pragma('foreign_keys', { simple: true });
    db.pragma('foreign_keys = OFF');
    let purged = 0;
    try {
      // Immediate: Litestream's sync can stale a deferred BEGIN's snapshot, and
      // the write upgrade then fails with SQLITE_BUSY_SNAPSHOT, which
      // busy_timeout does not retry (#603).
      purged = rebuild.immediate();
    } finally {
      db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
    }
    if (purged > 0) {
      console.log(`[db] closed ${purged} invite(s) resurrected by a user deletion (#590)`);
    }
  }
}

// Restrictions the invite's account is born with. After the v20 rebuild, which
// recreates the table from its own column list.
ensureColumn('invite_tokens', 'restrictions', 'TEXT');

// v21 (#994): away state is per network. The user's row is copied to each of
// their networks. Gated on the old table: fresh installs never create it.
if (schemaVersion < 21 && tableExists('user_away_state')) {
  const split = db.transaction(() => {
    const copied = db
      .prepare(
        `INSERT OR IGNORE INTO network_away_state
           (network_id, user_id, away_datetime, back_datetime, away_message, auto_set)
         SELECT n.id, a.user_id, a.away_datetime, a.back_datetime, a.away_message, a.auto_set
         FROM user_away_state a JOIN networks n ON n.user_id = a.user_id`,
      )
      .run().changes;
    db.exec(`DROP TABLE user_away_state`);
    return copied;
  });
  const copied = split.immediate();
  if (copied > 0) console.log(`[db] split away state onto ${copied} network(s) (#994)`);
}

// v22 (#1080): the 'dcc' grant split into dcc.chat and dcc.receive. An existing
// grant keeps both.
if (
  schemaVersion < 22 &&
  db.prepare(`SELECT 1 FROM user_capabilities WHERE capability = 'dcc' LIMIT 1`).get()
) {
  const splitDcc = db.transaction(() => {
    for (const part of ['dcc.chat', 'dcc.receive']) {
      db.prepare(
        `INSERT OR IGNORE INTO user_capabilities (user_id, capability, enabled, updated_at)
         SELECT user_id, ?, enabled, updated_at FROM user_capabilities WHERE capability = 'dcc'`,
      ).run(part);
    }
    return db.prepare(`DELETE FROM user_capabilities WHERE capability = 'dcc'`).run().changes;
  });
  const split = splitDcc.immediate();
  console.log(`[db] split ${split} DCC grant(s) into chat + receive (#1080)`);
}

// v23 (#1125): transfer rows outlive their network (SET NULL), so files on disk
// stay counted against the storage limit. A resumed file's path stays only on
// its newest row, so it is not counted twice.
if (schemaVersion < 23) {
  const old = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'dcc_transfers'`)
    .get() as { sql: string } | undefined;
  if (old && /REFERENCES networks\s*\(id\)\s*ON DELETE CASCADE/i.test(old.sql)) {
    const cols =
      'id, user_id, network_id, peer_nick, direction, filename, advertised_size, ' +
      'received_bytes, destination_path, state, passive, token, peer_host, peer_port, ' +
      'trigger_text, crc_expected, crc_actual, crc_status, error, created_at, updated_at, ' +
      'completed_at, file_deleted_at';
    const rebuild = db.transaction(() => {
      db.exec(`
        CREATE TABLE dcc_transfers_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          network_id INTEGER,
          peer_nick TEXT NOT NULL COLLATE NOCASE,
          direction TEXT NOT NULL DEFAULT 'recv',
          filename TEXT NOT NULL,
          advertised_size INTEGER NOT NULL,
          received_bytes INTEGER NOT NULL DEFAULT 0,
          destination_path TEXT,
          state TEXT NOT NULL,
          passive INTEGER NOT NULL DEFAULT 0,
          token INTEGER,
          peer_host TEXT,
          peer_port INTEGER,
          trigger_text TEXT,
          crc_expected TEXT,
          crc_actual TEXT,
          crc_status TEXT,
          error TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          completed_at TEXT,
          file_deleted_at TEXT,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE SET NULL
        );
        INSERT INTO dcc_transfers_new (${cols}) SELECT ${cols} FROM dcc_transfers;
        DROP TABLE dcc_transfers;
        ALTER TABLE dcc_transfers_new RENAME TO dcc_transfers;
        CREATE INDEX IF NOT EXISTS idx_dcc_transfers_user ON dcc_transfers(user_id, id DESC);
      `);
    });
    const prevFk = db.pragma('foreign_keys', { simple: true });
    db.pragma('foreign_keys = OFF');
    try {
      rebuild.immediate();
    } finally {
      db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
    }
    console.log('[db] DCC transfers now outlive their network (#1125)');
  }
  const handedOver = db.transaction(
    () =>
      db
        .prepare(
          `UPDATE dcc_transfers SET destination_path = NULL
           WHERE destination_path IS NOT NULL AND EXISTS (
             SELECT 1 FROM dcc_transfers newer
             WHERE newer.user_id = dcc_transfers.user_id
               AND newer.destination_path = dcc_transfers.destination_path
               AND newer.id > dcc_transfers.id)`,
        )
        .run().changes,
  );
  const released = handedOver.immediate();
  if (released > 0) console.log(`[db] ${released} older DCC row(s) let go of a resumed file`);
}

// v24 (#1133): each completed transfer still holding its file gets a dcc_files
// row. destination_path stays as a mirror for clients that read it. After v23,
// whose rebuild does not know the column.
if (schemaVersion < 24) {
  ensureColumn('dcc_transfers', 'file_id', 'INTEGER REFERENCES dcc_files(id) ON DELETE SET NULL');
  const keep = db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT id, user_id, destination_path, filename, received_bytes, peer_nick, network_id,
                COALESCE(completed_at, updated_at) AS at
         FROM dcc_transfers
         WHERE state = 'completed' AND destination_path IS NOT NULL AND file_id IS NULL
         ORDER BY id`,
      )
      .all() as {
      id: number;
      user_id: number;
      destination_path: string;
      filename: string;
      received_bytes: number;
      peer_nick: string;
      network_id: number | null;
      at: string;
    }[];
    const insert = db.prepare(
      `INSERT INTO dcc_files (user_id, path, name, size, origin, peer_nick, network_id, created_at)
       VALUES (?, ?, ?, ?, 'received', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', ?))`,
    );
    const link = db.prepare('UPDATE dcc_transfers SET file_id = ? WHERE id = ?');
    for (const r of rows) {
      const file = insert.run(
        r.user_id,
        r.destination_path,
        r.filename,
        r.received_bytes,
        r.peer_nick,
        r.network_id,
        r.at,
      );
      link.run(file.lastInsertRowid, r.id);
    }
    return rows.length;
  });
  const kept = keep.immediate();
  if (kept > 0) console.log(`[db] ${kept} received DCC file(s) are now kept as files (#1133)`);
}
// v25 (#1085): the XDCC queue. attempt is 2 on the one automatic retry;
// requested_at is when the request went to the bot, bot_acked_at when the bot
// first answered.
if (schemaVersion < 25) {
  ensureColumn('dcc_transfers', 'pack', 'INTEGER');
  ensureColumn('dcc_transfers', 'queue_seq', 'INTEGER');
  ensureColumn('dcc_transfers', 'attempt', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('dcc_transfers', 'requested_at', 'TEXT');
  ensureColumn('dcc_transfers', 'bot_acked_at', 'TEXT');
}
// v26 (#1082): a kept file carries its checksum result, filled from the transfer
// that received it.
if (schemaVersion < 26) {
  ensureColumn('dcc_files', 'crc_status', 'TEXT');
  const filled = db
    .prepare(
      `UPDATE dcc_files
         SET crc_status = (SELECT t.crc_status FROM dcc_transfers t
                           WHERE t.file_id = dcc_files.id AND t.direction = 'recv'
                           ORDER BY t.id DESC LIMIT 1)
       WHERE origin = 'received' AND crc_status IS NULL`,
    )
    .run().changes;
  if (filled > 0) console.log(`[db] ${filled} kept DCC file(s) now say how they verified (#1082)`);
}
// v27 (#1157): whether a transfer runs over TLS (SSEND), so an accept or resume
// after a restart wraps its socket the same way.
if (schemaVersion < 27) {
  ensureColumn('dcc_transfers', 'secure', 'INTEGER NOT NULL DEFAULT 0');
}
// v28: layouts renamed (shared/settingsRenames.ts). Setting keys are re-keyed in
// user_settings and inside saved themes; `auto` and `standard` layout rows drop
// to the default; a legacy avatar set id moves to its successor, or drops where
// that is the default. user_settings values are JSON.
if (schemaVersion < 28) {
  const moved = db
    .transaction(() => {
      let keys = 0;
      const rekey = db.prepare(`UPDATE OR REPLACE user_settings SET key = ? WHERE key = ?`);
      for (const [oldKey, newKey] of Object.entries(RENAMED_SETTING_KEYS)) {
        keys += rekey.run(newKey, oldKey).changes;
      }

      let themes = 0;
      const rows = db.prepare(`SELECT id, values_json FROM user_themes`).all() as Array<{
        id: number;
        values_json: string;
      }>;
      const retheme = db.prepare(`UPDATE user_themes SET values_json = ? WHERE id = ?`);
      for (const row of rows) {
        let values: unknown;
        try {
          values = JSON.parse(row.values_json);
        } catch {
          continue;
        }
        if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
        const had = values as Record<string, unknown>;
        if (!Object.keys(had).some((key) => currentSettingKey(key) !== key)) continue;
        retheme.run(JSON.stringify(withCurrentSettingKeys(had)), row.id);
        themes++;
      }

      let layouts = 0;
      const layoutRows = db
        .prepare(`SELECT user_id, value FROM user_settings WHERE key = ?`)
        .all(LAYOUT_SETTING_KEY) as Array<{ user_id: number; value: string }>;
      const setLayout = db.prepare(
        `UPDATE user_settings SET value = ? WHERE user_id = ? AND key = ?`,
      );
      const dropLayout = db.prepare(`DELETE FROM user_settings WHERE user_id = ? AND key = ?`);
      for (const row of layoutRows) {
        let was: unknown;
        try {
          was = JSON.parse(row.value);
        } catch {
          was = undefined;
        }
        const now = currentLayoutValue(was);
        if (now === was) continue;
        if (now === null) dropLayout.run(row.user_id, LAYOUT_SETTING_KEY);
        else setLayout.run(JSON.stringify(now), row.user_id, LAYOUT_SETTING_KEY);
        layouts++;
      }

      let sets = 0;
      for (const old of LEGACY_AVATAR_SET_IDS) {
        const now = currentAvatarSetId(old);
        sets +=
          now === DEFAULT_AVATAR_SET
            ? db
                .prepare(`DELETE FROM user_settings WHERE key = 'look.avatars.set' AND value = ?`)
                .run(JSON.stringify(old)).changes
            : db
                .prepare(
                  `UPDATE user_settings SET value = ? WHERE key = 'look.avatars.set' AND value = ?`,
                )
                .run(JSON.stringify(now), JSON.stringify(old)).changes;
      }
      return { keys, themes, layouts, sets };
    })
    .immediate();
  if (moved.keys + moved.themes + moved.layouts + moved.sets > 0) {
    console.log(
      `[db] layouts renamed: ${moved.keys} setting(s) re-keyed, ${moved.themes} theme(s), ` +
        `${moved.layouts} layout choice(s), ${moved.sets} avatar set pointer(s)`,
    );
  }
}

// Partial: most rows are not queued packs. After the v25 block, which adds the
// column.
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_dcc_transfers_pack
     ON dcc_transfers(user_id, network_id, peer_nick, pack) WHERE pack IS NOT NULL`,
);
// After the v24 block, which adds the column.
db.exec('CREATE INDEX IF NOT EXISTS idx_dcc_transfers_file ON dcc_transfers(file_id)');

// v29: instance networks that were not offered are deleted, not re-offered:
// that would undo an admin's removal and reopen them under the lockdown. The
// column stays, always 1, so the wire shape does not change.
if (schemaVersion < 29) {
  const gone = db.prepare('DELETE FROM instance_network WHERE enabled = 0').run().changes;
  if (gone > 0) console.log(`[db] removed ${gone} instance network(s) that were not offered`);
}

// v30: font size, weight and smoothing move from themes to user settings.
if (schemaVersion < 30) {
  const { lifted, themes } = unthemeFontRendering(db);
  if (lifted > 0 || themes > 0) {
    console.log(
      `[db] font size, weight and smoothing left ${themes} saved theme(s); ${lifted} value(s) kept as settings`,
    );
  }
}

// v31: RPE2E (#382) removed. Messages it decrypted are ordinary rows and stay;
// keys, trust pins and per-channel settings are dropped.
if (schemaVersion < 31) {
  // One immediate transaction, so the notice lines and the drops land together.
  db.transaction(() => {
    // A channel that had /e2e on now sends in the clear. The notice is written
    // before the drops: the config table is what names those channels.
    const hadConfig = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'e2e_channel_config'`)
      .get();
    if (hadConfig) {
      const enabled = db
        .prepare(
          `SELECT c.user_id, c.network_id, c.channel, n.casemapping
             FROM e2e_channel_config c
             JOIN networks n ON n.id = c.network_id
            WHERE c.enabled = 1`,
        )
        .all() as Array<{
        user_id: number;
        network_id: number;
        channel: string;
        casemapping: string | null;
      }>;
      // The config holds the name as typed; the buffer is found by the
      // network's fold (`#room[` is `#room{` under rfc1459).
      const buffer = db.prepare(
        `SELECT id, target FROM buffers WHERE user_id = ? AND network_id = ? AND target_folded = ?`,
      );
      const say = db.prepare(
        `INSERT INTO messages (buffer_id, network_id, target, time, type, text)
         VALUES (?, ?, ?, ?, 'error', ?)`,
      );
      const now = new Date().toISOString();
      const told = new Set<number>();
      for (const c of enabled) {
        const folded = foldTargetWith(c.casemapping as Casemapping | null, c.channel);
        const b = buffer.get(c.user_id, c.network_id, folded) as
          | { id: number; target: string }
          | undefined;
        if (!b || told.has(b.id)) continue;
        told.add(b.id);
        say.run(
          b.id,
          c.network_id,
          b.target,
          now,
          '/e2e encryption was removed in Lurker 2.9.0. What you send here is no longer encrypted. See /setkey for FiSH keys.',
        );
      }
    }
    for (const table of [
      'e2e_outgoing_recipients',
      'e2e_autotrust',
      'e2e_channel_config',
      'e2e_outgoing_sessions',
      'e2e_incoming_sessions',
      'e2e_peers',
      'e2e_identity',
    ]) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
  }).immediate();
}

// v32: reply threads (`chat.threads`, #1225) removed, with
// `buffers.unread_replies`. SQLite refuses to drop a column a trigger names, so
// the unread triggers go first; ensureUnreadTriggersCurrent recreates them.
// Gated on what the database holds, not the version: a 2.8 build run after a
// rollback recreates the table and column, and can save the setting, without
// lowering the version.
{
  const staleFollows = tableExists('thread_follows');
  const staleTally = columnExists('buffers', 'unread_replies');
  const staleSetting = !!db
    .prepare(`SELECT 1 FROM user_settings WHERE key = 'chat.threads' LIMIT 1`)
    .get();
  if (staleFollows || staleTally || staleSetting) {
    db.transaction(() => {
      db.exec(`DROP TABLE IF EXISTS thread_follows`);
      db.prepare(`DELETE FROM user_settings WHERE key = 'chat.threads'`).run();
      if (columnExists('buffers', 'unread_replies')) {
        for (const name of ['messages_unread_ai', 'messages_unread_ad', 'messages_unread_au']) {
          db.exec(`DROP TRIGGER IF EXISTS ${name}`);
        }
        db.exec(`ALTER TABLE buffers DROP COLUMN unread_replies`);
      }
    }).immediate();
  }
}

// How often a user has sent each reaction, for the picker's quick row (#1659).
// Made here and not in the base schema so the seed from stored history runs
// once, with the table. `used_at` is epoch milliseconds.
if (!tableExists('reaction_use')) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE reaction_use (
        user_id INTEGER NOT NULL,
        value TEXT NOT NULL,
        uses INTEGER NOT NULL,
        used_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, value),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
    seedReactionUse(db);
  }).immediate();
}
