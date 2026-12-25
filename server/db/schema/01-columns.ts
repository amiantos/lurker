// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Step 1: the base schema, then the columns and indexes added to it since.

import fs from 'fs';
import db, { dbPath } from './connection.js';
import { ensureColumn, columnExists, backfillFirstAdmin } from './helpers.js';
import { migrate } from './baseSchema.js';

migrate();

// SQLite creates the DB under the process umask (0644 in the Docker image), and
// it holds raw session tokens and, without LURKER_SECRET_KEY, plaintext IRC
// credentials. Best-effort: a file another uid owns must not stop the boot.
for (const suffix of ['', '-wal', '-shm']) {
  try {
    fs.chmodSync(dbPath + suffix, 0o600);
  } catch {
    /* absent (no WAL yet) or not ours */
  }
}

// The table holds only transient live state, so dropping it is safe: the next
// IRC connect rebuilds it.
if (columnExists('peer_presence_state', 'offline_datetime')) {
  db.exec(`DROP TABLE peer_presence_state`);
  db.exec(`
    CREATE TABLE peer_presence_state (
      network_id INTEGER NOT NULL,
      nick TEXT NOT NULL COLLATE NOCASE,
      state TEXT NOT NULL,
      state_at TEXT NOT NULL,
      PRIMARY KEY (network_id, nick),
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
  `);
}
// Only meaningful when state='away'.
ensureColumn('peer_presence_state', 'away_message', 'TEXT');

// `muted` is deprecated (#359). Added only while the table is still name-keyed:
// the v18 rebuild drops it, and an ungated ensureColumn would re-add it on every
// later boot. The else branch heals databases where that happened.
if (columnExists('channel_notify_settings', 'target')) {
  ensureColumn('channel_notify_settings', 'muted', 'INTEGER NOT NULL DEFAULT 0');
} else if (columnExists('channel_notify_settings', 'muted')) {
  db.exec(`ALTER TABLE channel_notify_settings DROP COLUMN muted`);
}

ensureColumn('link_previews', 'poster_key', 'TEXT');
ensureColumn('instance_network', 'tags_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('instance_network', 'users', 'INTEGER');
ensureColumn('instance_network', 'channel_count', 'INTEGER');
ensureColumn('messages', 'extra', 'TEXT');
// nick!user@host of the sender, for hostmask ignore matching. NULL for system
// events and for rows older than the column.
ensureColumn('messages', 'userhost', 'TEXT');
ensureColumn('networks', 'sasl_account', 'TEXT');
ensureColumn('networks', 'sasl_password', 'TEXT');
ensureColumn('networks', 'trusted_certificates', 'INTEGER NOT NULL DEFAULT 1');
// CertFP (#459): the TLS client certificate, for NickServ CertFP or SASL
// EXTERNAL. Both are written together or not at all, and encrypted at rest.
ensureColumn('networks', 'client_cert', 'TEXT');
ensureColumn('networks', 'client_key', 'TEXT');
// Newline-delimited raw IRC commands sent after RPL_WELCOME. A `WAIT <seconds>`
// line pauses before the next command.
ensureColumn('networks', 'connect_commands', 'TEXT');
// Proxy for the IRC socket (#303). Stored as parts, not a URL: a stored secret
// is never sent back to a client, so a URL could not be edited without retyping
// the password. Only `proxy_enabled` decides whether the dial is proxied.
ensureColumn('networks', 'proxy_enabled', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('networks', 'proxy_type', 'TEXT');
ensureColumn('networks', 'proxy_host', 'TEXT');
ensureColumn('networks', 'proxy_port', 'INTEGER');
ensureColumn('networks', 'proxy_username', 'TEXT');
// Encrypted at rest.
ensureColumn('networks', 'proxy_password', 'TEXT');
// Per-user sidebar order, dense 0..n-1. Ties fall back to id ASC.
ensureColumn('networks', 'position', 'INTEGER NOT NULL DEFAULT 0');
// ISUPPORT CASEMAPPING, captured on connect (#707). NULL until the network
// declares one; folding uses Unicode lowercase until then. A change triggers
// the per-network re-fold.
ensureColumn('networks', 'casemapping', 'TEXT');
// The user's self-set modes, as `+g-i`, replayed after every registration
// (#1181) as irssi does. NULL until one is set.
ensureColumn('networks', 'user_modes', 'TEXT');
// Whether outbound lines are paced against the server's flood clock (#1193).
// Off for a network whose server exempts the user (an oper, a pacing bouncer).
ensureColumn('networks', 'flood_protection', 'INTEGER NOT NULL DEFAULT 1');
// Set by a manual disconnect (#1588). Overrides `autoconnect` across restarts
// and outages until the user connects again.
ensureColumn('networks', 'user_disconnected', 'INTEGER NOT NULL DEFAULT 0');
// Sidebar collapse state (#1432), stored here so it follows the user between
// devices.
ensureColumn('networks', 'collapsed', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('networks', 'hide_muted', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('users', 'password_hash', 'TEXT');
ensureColumn('users', 'last_seen_at', 'TEXT');
// Orthogonal to role. A paused account keeps its data and can read history, but
// is disconnected from IRC and cannot reconnect or send. Set by the operator
// (standalone) or the control plane (node edition).
ensureColumn('users', 'is_paused', 'INTEGER NOT NULL DEFAULT 0');

// Admin-set ident override for the built-in identd (#643); NULL derives it from
// the username. Not user-writable: the ident is how a network operator tells
// members of a shared IP apart.
ensureColumn('users', 'ident', 'TEXT');

// JSON naming the hosts the account may connect to and whether it may upload;
// NULL for no restrictions. Set by the admin or the control plane.
ensureColumn('users', 'restrictions', 'TEXT');

// 'admin' or 'user'. A single-user install that predates the column has its
// lone user backfilled to admin.
ensureColumn('users', 'role', `TEXT NOT NULL DEFAULT 'user'`);
backfillFirstAdmin();

// Case-insensitive username uniqueness. Guarded: on an instance that already
// has a case-twin pair the CREATE fails, and that must not crash-loop the boot.
// Those accounts are grandfathered, and this retries every boot.
try {
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_nocase
       ON users(username COLLATE NOCASE)`,
  );
} catch (err) {
  // Only the duplicate-pair case is survivable. Anything else, such as a
  // transient SQLITE_BUSY (#603), rethrows so a restart retries it.
  const code = (err as { code?: string }).code;
  if (code !== 'SQLITE_CONSTRAINT_UNIQUE' && code !== 'SQLITE_CONSTRAINT_PRIMARYKEY') throw err;
  console.warn(
    '[db] case-insensitive username index not created — two accounts differ only by case. ' +
      'They keep working; rename or delete one to enforce it at the DB level. ' +
      `(${(err as Error).message})`,
  );
}

// Buffer identity (#695). Nullable because ALTER ADD COLUMN cannot add NOT NULL
// without a constant default; "never NULL" is an application invariant.
// CASCADE, not NO ACTION: user/network deletes cascade into buffers and
// messages in unspecified order, and NO ACTION could abort one mid-cascade.
ensureColumn('messages', 'buffer_id', 'INTEGER REFERENCES buffers(id) ON DELETE CASCADE');

// The buffer an absorbed row's messages are draining to during a chunked merge
// (#1307); NULL on every real buffer. CASCADE: a survivor deleted mid-drain
// takes the part not yet moved with it.
ensureColumn('buffers', 'merged_into', 'INTEGER REFERENCES buffers(id) ON DELETE CASCADE');
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_buffers_merged_into ON buffers(merged_into)
   WHERE merged_into IS NOT NULL`,
);

// The highlight rule that matched the message. Its index
// (idx_messages_matched_buf) is keyed by buffer_id, so it is built after the
// buffer_id backfill.
ensureColumn('messages', 'matched_rule_id', 'INTEGER');

// Alt-row parity per buffer, computed at insert. Only message/action/notice
// flip the bit; system events store 0.
ensureColumn('messages', 'alt', 'INTEGER NOT NULL DEFAULT 0');

// IRCv3 msgid (#450). Not unique: the closed-buffer NOTICE mirror and a
// replaying upstream can produce duplicates, and a constraint failure inside
// publish() would drop the message.
ensureColumn('messages', 'msgid', 'TEXT');

// The reactor's hostmask, so the activity feed can apply a host-mask ignore
// added after the fact.
ensureColumn('message_reactions', 'userhost', 'TEXT');
// Serves the bouncer's CHATHISTORY replay of reactions by network and time
// range (#991), as soju replays the TAGMSGs it stores.
db.exec(`CREATE INDEX IF NOT EXISTS idx_message_reactions_net_time
         ON message_reactions(network_id, time)`);
// An unreact keeps its row as a tombstone stamped with the removal time
// (#1009), so bouncer history can replay it as a +draft/unreact TAGMSG, as soju
// does. A re-react replaces the tombstone with a fresh row.
ensureColumn('message_reactions', 'removed_at', 'TEXT');
db.exec(`CREATE INDEX IF NOT EXISTS idx_message_reactions_net_removed
         ON message_reactions(network_id, removed_at)
         WHERE removed_at IS NOT NULL`);
// Standing reactions only, so the activity feed never walks past tombstones.
db.exec(`CREATE INDEX IF NOT EXISTS idx_message_reactions_to_self_standing
         ON message_reactions(network_id, id)
         WHERE to_self = 1 AND self = 0 AND removed_at IS NULL`);
db.exec(`DROP INDEX IF EXISTS idx_message_reactions_to_self`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_msgid
         ON messages(network_id, msgid)
         WHERE msgid IS NOT NULL`);

// IRCv3 replies (#993): the msgid a line answers, from its +reply or
// +draft/reply tag. The parent is looked up at read time, so one that retention
// has taken reads as unavailable.
ensureColumn('messages', 'reply_msgid', 'TEXT');
// The line answers one of the user's own lines, from someone else. A highlight
// with no rule behind it, so it stays out of matched_rule_id.
ensureColumn('messages', 'reply_to_self', 'INTEGER NOT NULL DEFAULT 0');
// The reply_to_self index, idx_messages_reply_self_buf, is built by
// ensureHighlightIndexesCurrent, after its payload columns (from_ignored,
// notable) exist.
// The root msgid of a reply chain, set on every reply at insert: the parent's
// root, or the parent's msgid when it has none or is not held. The root row
// itself stores NULL. Read by retention, which keeps a reply with what it
// answers.
ensureColumn('messages', 'reply_root_msgid', 'TEXT');
db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_reply_root
         ON messages(buffer_id, reply_root_msgid)
         WHERE reply_root_msgid IS NOT NULL`);

// Redaction (draft/message-redaction, #1013). The write sets `text` to NULL,
// which drops the line from FTS, reply quotes and bouncer replay; these record
// when, by whom and why.
ensureColumn('messages', 'redacted_at', 'TEXT');
ensureColumn('messages', 'redacted_by', 'TEXT');
ensureColumn('messages', 'redact_reason', 'TEXT');
// The redacted line's text (#1593), in its own column so nothing indexes,
// quotes or replays it. Read only by redactionOf. NULL on a line redacted
// before the column existed.
ensureColumn('messages', 'redacted_text', 'TEXT');

// The sender matched the owner's ignore list at insert, so unread and highlight
// counts can exclude ignored senders in SQL. Never recomputed.
ensureColumn('messages', 'from_ignored', 'INTEGER NOT NULL DEFAULT 0');

// A server-buffer copy of a NOTICE to a closed buffer (#439). Excluded from
// search so it does not double up its real copy.
ensureColumn('messages', 'mirrored', 'INTEGER NOT NULL DEFAULT 0');

// Server-buffer notability (#470). Lurker's own connection-status notices are
// stamped 0: they render but never mark the server buffer unread. Read only by
// the :server: unread count and the highlight counts.
const hadNotableColumn = columnExists('messages', 'notable');
ensureColumn('messages', 'notable', 'INTEGER NOT NULL DEFAULT 1');
// Gated on the column having been absent, so the full-table backfill runs once
// and not on every later boot.
if (!hadNotableColumn) demoteLegacyServerStatusNotices();

db.exec(`DROP INDEX IF EXISTS idx_messages_buffer`);

// Exported for tests. A hoisted declaration, so the gated call above reaches
// it. The nick heuristic applies to historical rows only; new rows have
// `notable` stamped at publish.
export function demoteLegacyServerStatusNotices(): void {
  db.exec(
    `UPDATE messages SET notable = 0
       WHERE type = 'notice' AND nick = 'lurker' AND target LIKE ':server:%'`,
  );
}

// The /clear marker. cleared_before_message_id is the highest message id
// hidden; cleared_at is when /clear ran. Both NULL means not cleared.
ensureColumn('buffer_reads', 'cleared_before_message_id', 'INTEGER');
ensureColumn('buffer_reads', 'cleared_at', 'TEXT');

// Node edition stores the thumbnail as a CDN object, not an inline BLOB. NULL
// means the API serves the BLOB via /api/uploads/:id/thumb.
ensureColumn('upload_history', 'thumbnail_url', 'TEXT');

// Node edition: whether the upload was reported to the control plane's
// moderation index. A periodic flush retries rows still at 0.
ensureColumn('upload_history', 'synced_to_cp', 'INTEGER NOT NULL DEFAULT 0');

// Set when the control plane takes the upload down for moderation. The row
// stays as a tombstone; the bytes are gone from storage.
ensureColumn('upload_history', 'removed', 'INTEGER NOT NULL DEFAULT 0');

// The uploader_config row that produced the upload, and the driver's opaque
// delete handle (#510). `ref` is NULL for non-deletable drivers.
ensureColumn('upload_history', 'uploader_config_id', 'INTEGER');
ensureColumn('upload_history', 'ref', 'TEXT');

// A nullable timestamp, not a boolean: favourites sort by when they were
// starred, and a nullable column survives importing an archive written before
// it existed.
ensureColumn('upload_history', 'favorited_at', 'TEXT');

// When the previews decoder answered about a video or audio upload's poster,
// with a frame or with none (#778). NULL means it has not been asked yet.
ensureColumn('upload_history', 'poster_tried_at', 'TEXT');

// idx_upload_history_user cannot serve an ORDER BY favorited_at: without this
// SQLite sorts the user's whole upload history before applying LIMIT. Partial,
// so it holds only starred rows.
db.exec(`CREATE INDEX IF NOT EXISTS idx_upload_history_favorites
  ON upload_history(user_id, favorited_at DESC) WHERE favorited_at IS NOT NULL`);

// The offer's address and port, so an unsolicited DCC SEND recorded as
// pending_approval can be accepted later (#270).
ensureColumn('dcc_transfers', 'peer_host', 'TEXT');
ensureColumn('dcc_transfers', 'peer_port', 'INTEGER');
// When the user deleted the received file from the server (#1125). The row
// stays as history; its destination_path is cleared.
ensureColumn('dcc_transfers', 'file_deleted_at', 'TEXT');

// Consecutive push-delivery failures (#441): reset on any success, and used to
// disable a chronically failing endpoint.
ensureColumn('push_subscriptions', 'fail_count', 'INTEGER NOT NULL DEFAULT 0');

// Native push (#490): APNs and FCM deliver to a device token, not a Web Push
// URL. Every earlier row is Web Push, so the default needs no backfill.
ensureColumn('push_subscriptions', 'transport', "TEXT NOT NULL DEFAULT 'webpush'");

// A fixed source label on a relay-bot mark (#1620), for a bot whose envelope
// names no platform. Empty means none.
ensureColumn('user_relay_bots', 'source', "TEXT NOT NULL DEFAULT ''");

// `kind` is 'account' (the .lurk archive) or 'logs' (#1335); a user holds one
// job of each. `log_scope` is 'buffer' | 'network' | 'all'; `log_label` is the
// name as it was when the export was requested.
ensureColumn('data_exports', 'kind', "TEXT NOT NULL DEFAULT 'account'");
ensureColumn('data_exports', 'log_scope', 'TEXT');
ensureColumn('data_exports', 'log_label', 'TEXT');
