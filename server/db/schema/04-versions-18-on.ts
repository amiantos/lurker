// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Step 4: the one-shot changes from schema version 18 on.

// The step before this one, first: this file's statements rely on its having run.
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
import {
  mintSentinelBuffers,
  mintOrphanBuffersFromSatellites,
  rebuildSatellitesToBufferId,
} from '../normalizeBuffers.js';
import db from './connection.js';
import { type ForeignKeyListRow, ensureColumn, columnExists, tableExists } from './helpers.js';
import { schemaVersion } from './02-versions-1-11.js';

// --- v18: satellite tables onto buffer_id (#695) -----------------------------
//
// The six per-buffer view-state tables (read pointers, input history, pins,
// nicklist toggles, notify flags, drafts) rebuild onto (user_id, buffer_id)
// keys and lose their name columns entirely; see normalizeBuffers.ts for the
// bodies and the case-twin merge policies.
//
// Version + shape gated: the block re-runs harmlessly after a kill between
// the transaction and the version bump (columnExists turns it into a no-op),
// and the whole rebuild is ONE immediate transaction — these tables are
// thousands of rows, so atomic-and-quick, with the write lock taken up front
// (the Litestream deferred-BEGIN snapshot race, see the v16 block).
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

// A composer draft's reply, and the one an input-history entry was sent with:
// the stored line it answers (messages.id) and whether the Reply put `nick: `
// in the text. After the v18 rebuild above, which recreates both tables. No
// foreign key: the line is looked up when the row is read
// (DRAFT_REPLY_PARENT_COL), so retention taking it just drops the reply, with
// nothing to keep in step and no index the retention delete would have to check.
ensureColumn('user_drafts', 'reply_message_id', 'INTEGER');
ensureColumn('user_drafts', 'reply_addressed', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('input_history', 'reply_message_id', 'INTEGER');
ensureColumn('input_history', 'reply_addressed', 'INTEGER NOT NULL DEFAULT 0');
// #650: upload_sessions shipped to no release without these, but a dev DB
// that ran the branch before them has the table.
ensureColumn('upload_sessions', 'state', "TEXT NOT NULL DEFAULT 'open'");
ensureColumn('upload_sessions', 'result', 'TEXT');

// One placement per buffer: a favorite and a pin are mutually exclusive
// (favorite⇒unpin and pin⇒unfavorite in the wsHub verbs). Enforce it on every
// boot for rows that predate the invariant — chiefly v19 migrations that
// seeded a favorite onto an already-pinned DM before the seed learned to drop
// the pin. The favorite wins (matching the seed's intent); idempotent, and a
// no-op once clean. Position holes are harmless (ORDER BY tolerates gaps,
// pinBuffer appends at MAX+1, the next unpin/reorder re-densifies).
db.exec(`DELETE FROM pinned_buffers WHERE EXISTS (
  SELECT 1 FROM favorite_buffers f
  WHERE f.user_id = pinned_buffers.user_id AND f.buffer_id = pinned_buffers.buffer_id
)`);

// v19: buffer favorites replace the Friends/Contacts system. Seed a favorite
// (an open DM buffer, minted/reopened if need be) from each contact's primary
// target, then drop the contacts tables. Gated on the tables actually existing:
// fresh installs never create them (their DDL left with the friends removal),
// so the gate below is what distinguishes "old DB carrying friends data" from
// "born after the feature". Runs in one transaction — a failure leaves the
// contacts tables (and schema_version) untouched for a retry next boot.
if (schemaVersion < 19 && tableExists('contacts')) {
  const seeded = db.transaction(() => seedFavoritesFromContacts(db));
  const count = seeded.immediate();
  if (count > 0) console.log(`[db] migrated ${count} friend(s) into buffer favorites`);
}

// Issue #590: invite_tokens.used_by_user_id carried ON DELETE SET NULL, so
// deleting a user RESURRECTED the invite they had redeemed — the id went NULL,
// inviteStatus() saw no redeemer and reported 'valid', and a one-time link the
// admin considered spent was live again for whoever still had the URL. Rebuild
// the table with ON DELETE CASCADE (SQLite cannot alter a foreign key in place)
// — same swap shape as the #301/#350 migrations above.
//
// Then purge the invites this already resurrected. `consumeInvite` writes
// used_by_user_id and used_at together, so a row with used_at set but no
// redeemer is not an ambiguous case: it is precisely an invite that WAS spent
// and whose redeemer has since been deleted. Flipping the constraint only stops
// the next revival; without this sweep every already-revived link on an
// instance that has ever deleted a user stays redeemable.
//
// Deleting them is what makes history CONSISTENT rather than what makes it
// lossy: from here on a user deletion takes the invite with it, so these rows
// are exactly the ones that would already be gone had the constraint been right
// when their redeemer was removed. The sweep finishes a deletion that was
// botched. Carrying them forward instead is the asymmetric option — an
// ownerless consumed row that could only ever exist for deletions predating
// this upgrade. Only a count is logged, deliberately: an invite token is a
// credential and does not belong in the log.
//
// Gated on the live constraint rather than on schema_version alone: fresh
// installs get CASCADE from the CREATE TABLE above and must copy nothing.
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
      // Copy everything EXCEPT the resurrected rows — they are spent invites
      // wearing a pending row's shape, and carrying them over would leave the
      // very links this migration exists to close still usable.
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
      // .immediate(), because this transaction opens with a read: on a hosted
      // cell a deferred BEGIN takes a snapshot that Litestream's once-a-second
      // sync can stale, and the write upgrade then dies with SQLITE_BUSY_SNAPSHOT,
      // which busy_timeout does not retry (see lurker#603).
      purged = rebuild.immediate();
    } finally {
      db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
    }
    if (purged > 0) {
      console.log(`[db] closed ${purged} invite(s) resurrected by a user deletion (#590)`);
    }
  }
}

// The restrictions an invite's account is born with (shared/accountRestrictions.ts),
// copied onto the user row at redemption, so a limited account never exists
// unrestricted, not even between "accepted" and "the admin got to the Users
// pane". Added AFTER the v20 rebuild above: that swap recreates the table from
// its own column list, and a column added before it would not survive on an
// install coming up from v19.
ensureColumn('invite_tokens', 'restrictions', 'TEXT');

// #994: away moved from one row per user to one row per network. An account
// that's away now is away on each of its networks, as it was on the wire, so
// the row is copied to every network the user has; then the old table goes.
// Gated on the old table: fresh installs never create it.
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
  // .immediate(): see the v20 block above (lurker#603).
  const copied = split.immediate();
  if (copied > 0) console.log(`[db] split away state onto ${copied} network(s) (#994)`);
}

// #1080: the one 'dcc' grant became two, so an admin can allow chats without
// letting files land on the box. An account granted DCC before the split could
// do both, so it keeps both. Gated on an old row existing: fresh installs never
// write one.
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
  // .immediate(): see the v20 block above (lurker#603).
  const split = splitDcc.immediate();
  console.log(`[db] split ${split} DCC grant(s) into chat + receive (#1080)`);
}

// #1125: received DCC files are counted against a storage limit through the
// rows that own them, so two things the old schema allowed have to go.
//   1. Deleting a network cascaded its transfer rows away while the files
//      stayed on disk: uncounted, and out of the user's reach. The rows now
//      outlive the network (network_id SET NULL), which takes a table rebuild.
//   2. A resume continued its earlier row's partial under a new row and both
//      kept the path, so the file counted twice and deleting the older row
//      removed the newer row's file. Each path goes to its newest row (the one
//      that resumed it), as markDccReceiving now keeps it.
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
      // .immediate(): see the v20 block above (lurker#603).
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

// #1133: a received file becomes something the account keeps, apart from the
// transfer that received it. Each completed transfer still holding its file
// gets a dcc_files row and points at it; its destination_path stays as a
// mirror for clients that read it. After v23, whose rebuild doesn't know the
// column. A fresh install runs this too, finding nothing to move.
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
  // .immediate(): see the v20 block above (lurker#603).
  const kept = keep.immediate();
  if (kept > 0) console.log(`[db] ${kept} received DCC file(s) are now kept as files (#1133)`);
}
// #1085: the XDCC queue. A queued pack is a transfer row in state `queued`
// that knows its pack number and its place in that bot's queue; `attempt` is
// 2 on the one automatic retry; `requested_at` is when the request went to the
// bot and `bot_acked_at` when the bot first answered, which holds the
// auto-accept for as long as the bot's own queue takes. All nullable or
// defaulted, so no row needs rewriting.
if (schemaVersion < 25) {
  ensureColumn('dcc_transfers', 'pack', 'INTEGER');
  ensureColumn('dcc_transfers', 'queue_seq', 'INTEGER');
  ensureColumn('dcc_transfers', 'attempt', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('dcc_transfers', 'requested_at', 'TEXT');
  ensureColumn('dcc_transfers', 'bot_acked_at', 'TEXT');
}
// #1082: a kept file says how it checked out (verified, mismatch, no checksum,
// resumed), so the DCC window can say it even after its transfer is cleared.
// Filled from the transfer that received it, where that row is still there.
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
// #1157: secure DCC. A transfer remembers whether it runs over TLS (an SSEND),
// so an accept or resume after a restart wraps its socket the way the offer
// asked. Defaulted, so no row needs rewriting: everything before was plain.
if (schemaVersion < 27) {
  ensureColumn('dcc_transfers', 'secure', 'INTEGER NOT NULL DEFAULT 0');
}
// The message layouts were renamed: "standard" is Traditional and "compact"
// is Modern, and every setting that said so moved with them
// (shared/settingsRenames.ts).
//  - The density and timestamp keys are stored under their new names, in
//    user_settings and inside every saved theme's values.
//  - look.message.layout holds `modern` where it held `compact`. `auto` and
//    `standard` rows drop to the default, `traditional`: `standard` forced the
//    grid onto phones, which no choice does now.
//  - The Initial and Plain avatar sets each came in two inks and are one set
//    now that the ink follows the tile's colour: a pointer at an old id moves
//    to the set it became, or drops where that is the default.
// user_settings values are JSON, hence the stringify. Immediate: it reads the
// themes before it writes them.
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

// The queue's lookups by bot and pack (a failed pack's later tries, a bot's
// packs waiting or out). Partial: most rows aren't a queue's. After the block
// above, as the column is absent on an older install until it runs.
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_dcc_transfers_pack
     ON dcc_transfers(user_id, network_id, peer_nick, pack) WHERE pack IS NOT NULL`,
);
// Every lookup of a file's transfers goes by file_id (the files list's join,
// deleting a file, the foreign key's own check). Here, not in the base schema:
// on an older install the column only exists once the block above has run.
db.exec('CREATE INDEX IF NOT EXISTS idx_dcc_transfers_file ON dcc_transfers(file_id)');

// v29: an instance network is offered or it is not there. The admin pane had an
// "Offered" checkbox that kept a network listed but hidden from the picker and,
// under the lockdown, refused; it is gone, and what it had hidden goes with it
// (Brad, 2026-11-17: delete, don't re-offer — re-offering would put back what an
// admin deliberately took away, and under the lockdown would let users connect
// to it again). The column stays, always 1, so the wire shape does not change.
if (schemaVersion < 29) {
  const gone = db.prepare('DELETE FROM instance_network WHERE enabled = 0').run().changes;
  if (gone > 0) console.log(`[db] removed ${gone} instance network(s) that were not offered`);
}

// v30: font size, weight and smoothing are no longer part of a theme. Each
// user's active theme hands them to the user's own settings, then they leave
// every saved theme. See db/unthemeFontRendering.ts.
if (schemaVersion < 30) {
  const { lifted, themes } = unthemeFontRendering(db);
  if (lifted > 0 || themes > 0) {
    console.log(
      `[db] font size, weight and smoothing left ${themes} saved theme(s); ${lifted} value(s) kept as settings`,
    );
  }
}

// v31: RPE2E (#382) was removed in 2.9.0, and its keyring goes with it. Seven
// tables, no longer created above. Messages it decrypted are ordinary rows and
// stay; only the keys, trust pins and per-channel settings are dropped, and
// there is no way back to them.
if (schemaVersion < 31) {
  // One immediate transaction: it reads before it writes at boot, and the
  // lines and the drops land together, so an upgrade stopped halfway neither
  // says it twice nor leaves the settings behind unsaid.
  db.transaction(() => {
    // A channel that had /e2e on sends in the clear from here. Say so in it,
    // once, before the settings that knew which channels those were are gone.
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
      // The config held the name as it was typed; the buffer is found by the
      // network's own fold (`#room[` is `#room{` under rfc1459).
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

// Schema 32: the experimental reply threads (`chat.threads`, #1225)
// were removed in 2.9.0. The follows were read pointers into a panel that no
// longer exists, and the setting names nothing. Replies themselves are
// untouched, their roots included (retention reads those).
//
// `buffers.unread_replies`, the tally of replies a channel hid, goes too.
// SQLite refuses to drop a column a trigger names, so the unread triggers go
// first; ensureUnreadTriggersCurrent, below, finds them missing, drops every
// stored count and makes them again without the tally.
//
// Gated on what the database holds, not on the version: a 2.8 build run
// against it after a rollback makes the table and the column again (and can
// save the setting) without lowering the version, and the next upgrade must
// take them out again.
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
