// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import Database from 'better-sqlite3';
import { foldMutedIntoIgnoreRules } from './migrateMutedFold.js';
import { migrateSmartFilterToEventMode } from './migrateEventMode.js';
import { seedFavoritesFromContacts } from './contactsToFavoritesSeed.js';
import path from 'path';
import fs from 'fs';
import { isNodeMode } from '../utils/edition.js';
import { EARLY_PRUNE_TYPES } from '../../shared/eventFilter.js';
import {
  SERVER_COUNTABLE_TYPES_SQL,
  UNREAD_RULE_COLUMNS,
  countableSql,
  hiddenReplySql,
  serverBufferSql,
} from './unreadRule.js';
import {
  DEFAULT_AVATAR_SET,
  LEGACY_AVATAR_SET_IDS,
  currentAvatarSetId,
} from '../../shared/avatarTiles.js';
import {
  LAYOUT_SETTING_KEY,
  RENAMED_SETTING_KEYS,
  currentLayoutValue,
  currentSettingKey,
  withCurrentSettingKeys,
} from '../../shared/settingsRenames.js';
import { foldBufferCase } from './foldBufferCase.js';
import { unthemeFontRendering } from './unthemeFontRendering.js';
import {
  normalizeMessagesBufferIds,
  messagesBackfillDone,
  mintSentinelBuffers,
  mintOrphanBuffersFromSatellites,
  rebuildSatellitesToBufferId,
} from './normalizeBuffers.js';
import {
  seedUploaderConfig,
  reconcileBuiltInUploaders,
  reconcileLegacyUploadSettings,
  renameHoarderDriver,
  reconcileHostedUploaderFromEnv,
} from './uploaderConfigSeed.js';

// Guardrail: under vitest, refuse to fall back to the real database. A test
// that forgets to isolate DATABASE_PATH would otherwise open data/lurker.db and
// write into it — exactly how ircConnection.test.ts leaked "Joined #anime" rows
// into the operator's prod DB. Fail loud instead of silently polluting.
// (server/test-utils/isolateDb.ts is the fix for static-import test files.)
if (process.env.VITEST && !process.env.DATABASE_PATH) {
  throw new Error(
    'db/index.ts: refusing to open the production database (data/lurker.db) under test. ' +
      'Set DATABASE_PATH to an isolated path — import server/test-utils/isolateDb.ts first, ' +
      'or use the set-env-then-dynamic-import pattern.',
  );
}
const dbPath = process.env.DATABASE_PATH || path.join(import.meta.dirname, '../../data/lurker.db');
// Absolute path to the SQLite file, exported so the export worker can open its
// own readonly connection to the exact same database (and so exportJobs can
// site the data/exports/ artifact dir next to it) without re-deriving the path.
export const DATABASE_FILE = dbPath;
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
// WAL leaves synchronous at FULL, which fsyncs on every auto-commit write — and
// better-sqlite3 is synchronous on the main thread, so that fsync blocks the same
// event loop serving WS fan-out, IRC socket reads, and HTTP. NORMAL is safe under
// WAL (a power-loss can lose only the last transaction, never corrupt the file)
// and lifts the fsync off the hot path — the dominant win for a cell absorbing a
// netsplit's burst of membership-churn inserts, which arrive correlated across
// every tenant on the same network at once.
db.pragma('synchronous = NORMAL');
// Don't let a transient lock (a WAL checkpoint, or any future second connection)
// surface as an immediate SQLITE_BUSY throw — wait for it to clear. Two
// budgets (#748): steady state waits 5 s, because a blocked write blocks the
// event loop that serves everyone; the MIGRATIONS below wait two minutes,
// because nothing is being served yet and the lock one of them meets can be
// long. A migration or an index build commits hundreds of megabytes of WAL in
// one go, and on a hosted cell Litestream answers with a RESTART checkpoint
// that holds the write lock for as long as the checkpoint takes — minutes on
// a cell's disk — so the NEXT migration statement would hit SQLITE_BUSY at
// 5 s. The 2.0.0 upgrade did (seedUploaderConfig, after a five-minute
// migration); 2.4.2 rebuilds three indexes in a row. The budget drops back at
// the end of this module, once drainWal has emptied the WAL — see there.
export const BOOT_BUSY_TIMEOUT_MS = 120_000;
export const BUSY_TIMEOUT_MS = 5000;
db.pragma(`busy_timeout = ${BOOT_BUSY_TIMEOUT_MS}`);
db.pragma('foreign_keys = ON');

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      expires_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS networks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 6697,
      tls INTEGER NOT NULL DEFAULT 1,
      trusted_certificates INTEGER NOT NULL DEFAULT 1,
      nick TEXT NOT NULL,
      username TEXT,
      realname TEXT,
      server_password TEXT,
      autoconnect INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_networks_user ON networks(user_id);

    -- First-class buffer registry: a buffer exists because a row exists, not
    -- because messages exist (the old derived model). Replaces the retired
    -- channels table (autojoin/key carrier) and closed_buffers (per-user hide
    -- list) — see the schemaVersion 16 backfill. target keeps the canonical
    -- display casing; target_folded (ASCII lower) is the ONLY lookup key,
    -- enforced by idx_buffers_key (coalesced like idx_buffer_reads_key so a
    -- NULL-network row dedupes). kind: channel | dm | server | system —
    -- server/system rows are reserved for now (wsHub's walk synthesizes those
    -- uncloseable buffers). state: open | closed; a 'closed' row with NULL
    -- closed_at means "never surfaced" (a config-seeded autojoin channel
    -- awaiting its first join echo), not "user closed it". autojoin is written
    -- on the join ECHO, never the request, so a forwarded/failed join can't
    -- plant a rejoin. key is the channel +k key, encrypted at rest.
    CREATE TABLE IF NOT EXISTS buffers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      network_id INTEGER,
      target TEXT NOT NULL,
      target_folded TEXT NOT NULL,
      kind TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'open',
      autojoin INTEGER NOT NULL DEFAULT 0,
      key TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      closed_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_buffers_key
      ON buffers(user_id, IFNULL(network_id, 0), target_folded);
    CREATE INDEX IF NOT EXISTS idx_buffers_network ON buffers(network_id);

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      network_id INTEGER NOT NULL,
      target TEXT NOT NULL,
      time TEXT NOT NULL,
      type TEXT NOT NULL,
      nick TEXT,
      text TEXT,
      kind TEXT,
      self INTEGER NOT NULL DEFAULT 0,
      extra TEXT,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    -- The per-buffer index lives further down as idx_messages_unread, because it
    -- needs columns (type, from_ignored, notable) this CREATE TABLE predates and
    -- ensureColumn adds later. It supersedes the old idx_messages_buffer, which
    -- is dropped there.

    -- network_id is nullable: NULL keys the app-scoped system buffer (#355),
    -- which has no network. The composite PK stays (network buffers dedupe on it,
    -- and migrations like foldBufferCase use it as an ON CONFLICT target), but a
    -- composite PK treats a NULL network_id as distinct — so the system buffer's
    -- row is instead deduped by the coalesced index idx_buffer_reads_key (created
    -- near the end of this file), which the runtime upserts target.
    CREATE TABLE IF NOT EXISTS buffer_reads (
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
    );

    -- Self-presence, one row per network (#994): /away sets the network you're
    -- on, /away -all sets every one, as in WeeChat and Quassel. A network that
    -- was never away has no row. The completed-pair shape (both away_datetime
    -- and back_datetime set, kept until the next /away) is what lets a
    -- returning client render both markers — "you went away here" and "you
    -- came back here" — anchored by message timestamps. auto_set preserves the
    -- manual-vs-auto distinction across server restarts, so auto-back clears
    -- only the networks auto-away set, after a process bounce too.
    -- user_id is the network's owner, carried for the per-user reads.
    CREATE TABLE IF NOT EXISTS network_away_state (
      network_id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      away_datetime TEXT,
      back_datetime TEXT,
      away_message TEXT,
      auto_set INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_network_away_state_user ON network_away_state(user_id);

    -- Our own IRCv3 metadata on a network (#1189): display-name, avatar, …
    -- Most servers forget it at disconnect (ergo keeps it only for an
    -- always-on client), so Lurker keeps it and re-sets what the server lacks
    -- after each fresh registration. value NULL is a saved unset: the key is
    -- cleared there too. user_id is the network's owner, for the export.
    CREATE TABLE IF NOT EXISTS network_metadata (
      network_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      key TEXT NOT NULL,
      value TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (network_id, key),
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_network_metadata_user ON network_metadata(user_id);

    -- Other people's IRCv3 metadata on a network (#1246, #1269): the last
    -- record heard for each nick, kept after they leave so the lines they
    -- wrote keep their avatar and display name. absent_since is NULL while
    -- the nick is present (a member, a watched DM peer, ourselves) and the
    -- time it stopped being so otherwise; the snapshot ships absent records
    -- for a while, the disk keeps them until the nick has no lines left.
    -- nick is the spelling last seen; nick_lower is the connection's key.
    CREATE TABLE IF NOT EXISTS user_metadata_cache (
      network_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      nick TEXT NOT NULL,
      nick_lower TEXT NOT NULL,
      record TEXT NOT NULL,
      absent_since TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (network_id, nick_lower),
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_user_metadata_cache_user ON user_metadata_cache(user_id);

    CREATE TABLE IF NOT EXISTS user_settings (
      user_id INTEGER NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- A highlight rule marks a matching message (line accent + sidebar dot).
    -- pattern is the keyword/regex (NULL for a pure mask rule); mask is an
    -- optional nick!user@host glob that highlights every message from matching
    -- senders; channels is an optional CSV scope. Network scope lives in the
    -- highlight_rule_networks junction (no rows = global). kind is the unified
    -- substr / full / regex vocabulary shared with ignore rules (glob rows still
    -- match for back-compat).
    CREATE TABLE IF NOT EXISTS highlight_rules (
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
    );
    CREATE INDEX IF NOT EXISTS idx_highlight_rules_user ON highlight_rules(user_id);

    -- Auto-nick rules can be claimed by multiple networks (one rule per
    -- (user, nick) pattern, attached to every network that uses that nick).
    CREATE TABLE IF NOT EXISTS highlight_rule_networks (
      rule_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      PRIMARY KEY (rule_id, network_id),
      FOREIGN KEY (rule_id) REFERENCES highlight_rules(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_highlight_rule_networks_network
      ON highlight_rule_networks(network_id);

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);

    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS input_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      target TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_input_history_buffer
      ON input_history(user_id, network_id, target, id DESC);

    CREATE TABLE IF NOT EXISTS invite_tokens (
      token TEXT PRIMARY KEY,
      created_by INTEGER NOT NULL,
      expires_at TEXT,
      used_by_user_id INTEGER,
      used_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      -- Both ends CASCADE: an invite row describes a transaction between two
      -- live accounts, so it dies with either. used_by_user_id was SET NULL
      -- (#590) — which silently RESURRECTED a spent invite when its redeemer
      -- was deleted: used_by_user_id went NULL, inviteStatus() read 'valid'
      -- again, and a one-time link admins believed was spent became live for a
      -- second stranger. See the schemaVersion 20 rebuild for existing DBs.
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (used_by_user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_invite_tokens_unused
      ON invite_tokens(token) WHERE used_by_user_id IS NULL;

    -- Admin-issued account recovery links (#855). A member locked out of an
    -- account redeems one to set a password or enroll a fresh passkey; there is
    -- no email address to run a self-service reset against.
    --
    -- Only the SHA-256 of the token is stored. The raw value exists solely in
    -- the link the admin hands over, so a read of this table cannot recover an
    -- account -- unlike invite_tokens, which stores its token raw because an
    -- invite only creates a NEW account rather than taking over an existing one.
    --
    -- user_id is UNIQUE: issuing a link replaces any outstanding one, so there
    -- is at most one row per account and 'invalidate the others' costs nothing.
    -- Redemption DELETEs the row, which is what makes a link single-use.
    --
    -- created_by is SET NULL rather than CASCADE because the link belongs to the
    -- account being recovered, not to the admin who issued it -- an admin
    -- leaving must not strand a member mid-recovery. The #590 resurrection trap
    -- that made invite_tokens.used_by_user_id CASCADE cannot recur here:
    -- liveness reads expires_at only, and a spent row is gone rather than
    -- flagged, so no nulled column can turn a dead link live again.
    CREATE TABLE IF NOT EXISTS account_recovery_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL UNIQUE,
      created_by INTEGER,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS webauthn_credentials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      credential_id TEXT NOT NULL UNIQUE,
      public_key BLOB NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports TEXT,
      device_type TEXT,
      backed_up INTEGER NOT NULL DEFAULT 0,
      label TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      last_used_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_webauthn_user ON webauthn_credentials(user_id);

    -- Per-network cache of /LIST results. Populated by ircConnection on each
    -- explicit refresh, then served as paginated search slices via wsHub.
    -- COLLATE NOCASE on name handles ASCII channel-name search; topic uses
    -- LIKE COLLATE NOCASE without an index (≤low thousands of rows per
    -- network after the network_id filter, scan is fine).
    CREATE TABLE IF NOT EXISTS chanlist_channels (
      network_id INTEGER NOT NULL,
      name TEXT NOT NULL COLLATE NOCASE,
      topic TEXT,
      num_users INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (network_id, name),
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_chanlist_users
      ON chanlist_channels(network_id, num_users DESC);

    CREATE TABLE IF NOT EXISTS chanlist_meta (
      network_id INTEGER PRIMARY KEY,
      fetched_at TEXT,
      in_progress INTEGER NOT NULL DEFAULT 0,
      total_count INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );

    -- Per-user log of every successful image upload. Thumbnail is a 128² JPEG
    -- generated at upload time and served back via /api/uploads/:id/thumb,
    -- so the recent-uploads modal stays cheap even if the original lives on a
    -- third-party host. provider is the upload destination ('dropper', 'catbox',
    -- 'x0') so the modal can label rows and so we know whether to attempt any
    -- provider-side delete (none today; tracked as a follow-up).
    CREATE TABLE IF NOT EXISTS upload_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      provider TEXT NOT NULL,
      url TEXT NOT NULL,
      filename TEXT,
      mime TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      width INTEGER,
      height INTEGER,
      thumbnail BLOB,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_upload_history_user
      ON upload_history(user_id, id DESC);

    -- Per-user feature capabilities, admin-granted. A generic (user_id,
    -- capability) store rather than a one-off column so the forthcoming per-user
    -- admin control panel can manage every gated feature uniformly; DCC's
    -- 'dcc.chat' and 'dcc.receive' (#1080) are the entries so far. Absence of
    -- a row means the capability is OFF — capabilities are opt-in, granted by
    -- an operator.
    CREATE TABLE IF NOT EXISTS user_capabilities (
      user_id INTEGER NOT NULL,
      capability TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, capability),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- A file arriving in chunks (#650): uploads and imports, each chunk its own
    -- request so no proxy's body limit caps the file. The bytes so far are a
    -- file under tmp/upload-sessions named by id; its size is the offset, so
    -- nothing here counts bytes. state: 'open' taking chunks, 'processing'
    -- while complete hands the file on, 'done' with the answer complete gave
    -- in result ({status, body} JSON), kept so a client whose connection
    -- dropped can still read it. updated_at moves with every chunk and at
    -- done, and a session idle for a day is swept with its file.
    CREATE TABLE IF NOT EXISTS upload_sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      purpose TEXT NOT NULL,
      size INTEGER NOT NULL,
      filename TEXT NOT NULL,
      mime TEXT,
      uploader_id INTEGER,
      state TEXT NOT NULL DEFAULT 'open',
      result TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- How much a user's received DCC files may take on disk (#1125), set by an
    -- admin. No row means no limit.
    CREATE TABLE IF NOT EXISTS dcc_storage_limits (
      user_id INTEGER PRIMARY KEY,
      limit_bytes INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Server-side DCC (Direct Client-to-Client) file transfers — the receive side
    -- of the XDCC download manager (#270). One row per offered/accepted transfer.
    -- The IRC connection lives on the cell, so the bytes land here on disk
    -- (destination_path) and stream to the browser on demand; nothing about a
    -- transfer touches the message tables. state drives the download-manager UI
    -- (see DccTransferState in db/dccTransfers.ts). advertised_size/received_bytes
    -- are 64-bit (SQLite INTEGER) so files over 4 GiB stay exact. peer_nick
    -- collates NOCASE so an inbound offer matches the trigger we sent regardless
    -- of how the bot cases its nick.
    CREATE TABLE IF NOT EXISTS dcc_transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      -- NULL once the network is deleted: the files received on it stay the
      -- user's, to download, delete and count against their limit (#1125).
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
      -- Secure DCC (#1157): the transfer runs over TLS (SSEND).
      secure INTEGER NOT NULL DEFAULT 0,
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
      -- The kept file a completed receive produced (#1133); see dcc_files.
      file_id INTEGER REFERENCES dcc_files(id) ON DELETE SET NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dcc_transfers_user
      ON dcc_transfers(user_id, id DESC);

    -- A DCC file the account keeps on the server (#1133): a completed receive,
    -- or (with #1086) a file uploaded to send. It owns its path. The transfer
    -- that received it points here (dcc_transfers.file_id) and stays as
    -- history; a partial still belongs to its transfer, which resumes it.
    -- Deleting the file is the user's to do, and nothing expires.
    CREATE TABLE IF NOT EXISTS dcc_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      size INTEGER NOT NULL,
      origin TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      -- Who a received file came from, and on which network. Kept on the file
      -- so clearing the transfer from the list keeps them.
      peer_nick TEXT,
      network_id INTEGER REFERENCES networks(id) ON DELETE SET NULL,
      -- How a received file checked out against the CRC32 in its name (#1082),
      -- as on the transfer; null for an upload.
      crc_status TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_dcc_files_user ON dcc_files(user_id, id DESC);

    -- Per-(network, nick) presence state for DM peers. Single row per peer
    -- holding only the most recent transition event (state) and when it
    -- happened (state_at). state is one of: online, offline, away, back.
    -- Marker rendering is singular — whichever transition fired last wins.
    -- nick collates NOCASE so WHOIS case-flips dont fragment.
    CREATE TABLE IF NOT EXISTS peer_presence_state (
      network_id INTEGER NOT NULL,
      nick TEXT NOT NULL COLLATE NOCASE,
      state TEXT NOT NULL,
      state_at TEXT NOT NULL,
      PRIMARY KEY (network_id, nick),
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );

    -- Per-(user, network) pinned buffer list. Pinned channels/DMs float to the
    -- top of the sidebar in user-controlled order; position is a dense integer
    -- scoped per (user_id, network_id), rewritten in full on each reorder so we
    -- don't have to chase sparse gaps. Pin survives part (the channel stays in
    -- the sidebar) but not close — the client filters the pinned section by
    -- open buffers, so a row without an open buffer is invisible and would
    -- desync the client's pin set from ours. Close-buffer therefore implies
    -- unpin (see wsHub close-buffer handler).
    CREATE TABLE IF NOT EXISTS pinned_buffers (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      target TEXT NOT NULL,
      position INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (user_id, network_id, target),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_pinned_buffers_user_net
      ON pinned_buffers(user_id, network_id, position);

    -- Per-user favorite buffer list (replaced the Friends/Contacts system).
    -- Favorited channels surface in a "Favorites" section, favorited DMs in a
    -- "Friends" section — one flag, kind-filtered client-side. Unlike pins
    -- (per-network), position density is per USER: favorites span networks in
    -- one user-controlled global order, and the kind-filtered sections stay
    -- independently reorderable because a subset reorder preserves the
    -- relative order of unmentioned rows. Born buffer_id-keyed at v19 — no
    -- name-keyed generation ever existed. Close-buffer implies unfavorite
    -- (same reasoning as pins; see wsHub close-buffer handler).
    CREATE TABLE IF NOT EXISTS favorite_buffers (
      user_id INTEGER NOT NULL,
      buffer_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (user_id, buffer_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (buffer_id) REFERENCES buffers(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_favorite_buffers_user
      ON favorite_buffers(user_id, position);

    -- Custom categories (#1531): named, ordered groups of buffers from any
    -- network, shown above the networks. Names are unique per user without
    -- case. collapsed is the fold, synced like a network's.
    CREATE TABLE IF NOT EXISTS buffer_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL COLLATE NOCASE,
      position INTEGER NOT NULL,
      collapsed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE (user_id, name),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Which category a buffer is in. Keyed (user_id, buffer_id): a buffer has
    -- one home. position orders within the category and need not be dense
    -- (see db/categories.ts).
    CREATE TABLE IF NOT EXISTS category_buffers (
      user_id INTEGER NOT NULL,
      buffer_id INTEGER NOT NULL,
      category_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (user_id, buffer_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (buffer_id) REFERENCES buffers(id) ON DELETE CASCADE,
      FOREIGN KEY (category_id) REFERENCES buffer_categories(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_category_buffers_category
      ON category_buffers(category_id, position);
    CREATE INDEX IF NOT EXISTS idx_category_buffers_buffer
      ON category_buffers(buffer_id);

    -- Whether a built-in sidebar section ('friends', 'favorites') is folded.
    -- Sparse: no row is unfolded.
    CREATE TABLE IF NOT EXISTS sidebar_sections (
      user_id INTEGER NOT NULL,
      section TEXT NOT NULL,
      collapsed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, section),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Per-buffer override of data.retention.lines
    -- (lurker-dev/RETENTION_PLAN.md). Sparse: a row exists only where the
    -- user set an override; max_lines 0 is an EXPLICIT "unlimited here"
    -- (still clamped to the operator ceiling at enforcement), absence means
    -- "inherit the global setting". Born buffer_id-keyed like
    -- favorite_buffers — never part of the v18 name-key rebuilds.
    CREATE TABLE IF NOT EXISTS buffer_retention (
      user_id INTEGER NOT NULL,
      buffer_id INTEGER NOT NULL,
      max_lines INTEGER NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, buffer_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (buffer_id) REFERENCES buffers(id) ON DELETE CASCADE
    );

    -- Per-(user, network, channel) override for the desktop nicklist's
    -- collapsed state. Only channels the user has explicitly toggled get a
    -- row; absent a row the global look.layout.show_member_list default
    -- applies. collapsed is 1 (hidden) or 0 (shown).
    CREATE TABLE IF NOT EXISTS nicklist_collapsed (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      target TEXT NOT NULL,
      collapsed INTEGER NOT NULL,
      PRIMARY KEY (user_id, network_id, target),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );

    -- Per-(user, network, channel) notification settings. Today only the
    -- always_notify flag lives here ("treat every message in this channel
    -- like a highlight for push/toast purposes"); future per-channel notify
    -- prefs (mute, sound override, etc.) can be added as columns. Absent a
    -- row, all flags default to 0.
    CREATE TABLE IF NOT EXISTS channel_notify_settings (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      target TEXT NOT NULL,
      notify_always INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, network_id, target),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );

    -- Slack-style per-buffer draft storage. Each row is the half-typed input
    -- for one (user, network, target). Sparse — only buffers with a non-empty
    -- body have a row; clearing the draft (send, manual clear, or empty body
    -- after edits) deletes the row outright. updated_at is the last-write-wins
    -- key for resolving cross-device races. Cascades on user and network so
    -- account/network deletion cleans up implicitly.
    CREATE TABLE IF NOT EXISTS user_drafts (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      target TEXT NOT NULL,
      body TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, network_id, target),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );

    -- Per-user ignore list, irssi-style (issue #301, scoping #350). network_id
    -- NULL = a global rule that applies on every network (the default); a real
    -- network_id scopes the rule to that one network. A rule AND-s optional
    -- dimensions: mask (NULL/'*' = anyone; a bare nick globs the nick,
    -- a nick!user@host form globs the hostmask), channels (NULL = all buffers;
    -- else CSV of channel globs), pattern (NULL = any text; matched per
    -- pattern_kind 'substr'|'full'|'regex'), and levels (CSV of event-type
    -- tokens, e.g. 'ALL' or 'JOINS,PARTS,QUITS' or 'PUBLIC,NOHIGHLIGHT'). is_except
    -- makes a longest-mask-wins whitelist rule; expires_at auto-removes it.
    -- mask collates NOCASE so /ignore Bozo and /ignore bozo fold together. No
    -- UNIQUE constraint: the same mask may carry different levels/channels.
    CREATE TABLE IF NOT EXISTS ignored_masks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      network_id INTEGER,
      mask TEXT COLLATE NOCASE,
      channels TEXT,
      pattern TEXT,
      pattern_kind TEXT NOT NULL DEFAULT 'substr',
      levels TEXT NOT NULL DEFAULT 'ALL',
      is_except INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ignored_masks_user_net
      ON ignored_masks(user_id, network_id);

    -- Per-(user, network, nick) free-form notes about a contact — "lives in
    -- Berlin", spouse's name, whatever the operator wants to remember about
    -- the person behind a nick. nick collates NOCASE so case-flips don't
    -- fragment; same nick on different networks gets its own row because
    -- the people may not be the same.
    CREATE TABLE IF NOT EXISTS user_nick_notes (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      nick TEXT NOT NULL COLLATE NOCASE,
      note TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, network_id, nick),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_user_nick_notes_user_net
      ON user_nick_notes(user_id, network_id);

    -- Metadata a user set on somebody else (#1449): a display name, a colour,
    -- a time zone, for their own eyes. On a network with IRCv3 metadata it
    -- stands in front of what that person set; elsewhere it is all there is.
    -- A NULL value hides theirs. Keyed like a nick note; the PK serves the
    -- per-user read (user_id first), so there is no second index.
    CREATE TABLE IF NOT EXISTS user_nick_metadata (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      nick TEXT NOT NULL COLLATE NOCASE,
      key TEXT NOT NULL,
      value TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, network_id, nick, key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );

    -- Command aliases (#276): a name the user gives to one or more commands.
    -- Per user, not per network. name is stored lower case and without its
    -- slash (shared/aliases.ts), so the key is the word as typed, folded.
    CREATE TABLE IF NOT EXISTS user_aliases (
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      body TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, name),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Per-(user, network, nick) relay-bot marks (#277). A marked nick is a
    -- relay / bridge bot; the client re-attributes its messages to the speaker
    -- embedded in the envelope, e.g. [Discord] <alice> hi. Row presence is the
    -- mark; the pattern column is an optional custom template (empty = built-in
    -- defaults), and source an optional fixed label for a bot whose envelope
    -- names no platform (#1620). Same NOCASE / per-network keying as notes.
    CREATE TABLE IF NOT EXISTS user_relay_bots (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      nick TEXT NOT NULL COLLATE NOCASE,
      pattern TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (user_id, network_id, nick),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_user_relay_bots_user_net
      ON user_relay_bots(user_id, network_id);

    -- Per-(user, message) bookmarks. Operator hits "Save" on a message in the
    -- context menu to pin it for later recall via the bookmarks modal. The
    -- message_id FK cascades, so bookmarks evaporate when their underlying
    -- network/buffer is deleted — no orphan rows pointing at vanished history.
    -- Authorization on insert is enforced at the query layer (the message must
    -- belong to one of the caller's networks).
    CREATE TABLE IF NOT EXISTS user_bookmarks (
      user_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (user_id, message_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_user_bookmarks_user_msg
      ON user_bookmarks(user_id, message_id DESC);

    -- IRCv3 reactions (+draft/react / +draft/unreact, keyed to their parent by
    -- +reply). One row per (message, reactor, value): a react inserts, and an
    -- unreact leaves the row as a tombstone (removed_at, added below, #1009) for
    -- bouncer history. Everything showing where reactions stand skips those.
    -- The message_id FK cascades, so retention and buffer/network deletes take a
    -- line's reactions with it. A reaction whose parent we never stored is
    -- dropped at receive time rather than parked — there's nothing to hang it on.
    -- nick is as sent; nick_folded (ASCII lowercase) is the identity an unreact
    -- matches on. self = we sent it (learned from the echo, never on send);
    -- to_self = the parent is one of our own lines, which is what the reactions
    -- feed lists — denormalised so that feed is an index range, not a join scan.
    -- network_id carries no FK of its own: the message_id cascade already
    -- covers a network delete, and an FK here would want a full index on
    -- network_id (the feed's is partial, which SQLite can't use to enforce one).
    CREATE TABLE IF NOT EXISTS message_reactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      nick TEXT NOT NULL,
      nick_folded TEXT NOT NULL,
      value TEXT NOT NULL,
      self INTEGER NOT NULL DEFAULT 0,
      to_self INTEGER NOT NULL DEFAULT 0,
      time TEXT NOT NULL,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_message_reactions_key
      ON message_reactions(message_id, nick_folded, value);
    -- The feed's partial index is idx_message_reactions_to_self_standing, below:
    -- it needs removed_at, which a table created here doesn't have yet.

    -- Reply threads the user is part of (#1225, db/threadFollows.ts): a row
    -- appears when they post in a thread, are highlighted in one, or someone
    -- answers in a thread they started. The thread is its root msgid in the
    -- buffer (messages.reply_root_msgid), not a row id, because the root may
    -- be a line we never held. read_id is the newest reply the user has seen
    -- in the thread panel — the thread's own unread, since sitting in the
    -- channel reads the channel's pointer past replies the channel hides.
    CREATE TABLE IF NOT EXISTS thread_follows (
      user_id INTEGER NOT NULL,
      buffer_id INTEGER NOT NULL,
      root_msgid TEXT NOT NULL,
      read_id INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (user_id, buffer_id, root_msgid),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (buffer_id) REFERENCES buffers(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_thread_follows_buffer ON thread_follows(buffer_id);

    -- Saved theme presets: per-user snapshots of the \`themed\` settings-registry
    -- keys (shared/settingsRegistry.ts), stored as one JSON object per theme.
    -- The built-in Dark/Light themes are code (shared/themePresets.ts), never
    -- rows here. values_json is validated against the registry on every write
    -- (services/themesService.ts). name is NOCASE + unique per user so "ocean"
    -- and "Ocean" can't coexist; the service checks first for a friendly error,
    -- the constraint backstops races. The look.theme.* user_settings values
    -- reference id as a decimal string; deleting a theme resets any pointer
    -- aimed at it (service-side), so no FK exists for that relationship.
    CREATE TABLE IF NOT EXISTS user_themes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL COLLATE NOCASE,
      values_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE (user_id, name),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_user_themes_user ON user_themes(user_id);

    -- Uploaded avatar tile sets (#607): a named set of square WebP tiles a user
    -- uploaded as a zip, behind generated avatars. Tiles are blobs here rather
    -- than files on disk: a hosted cell has no app-owned file store that
    -- survives, and the export/import path carries blobs already. The
    -- look.avatars.set user_settings value points at a set id as a decimal
    -- string ('default' is the bundled set); deleting a set resets a pointer
    -- aimed at it (service-side), so no FK exists for that relationship.
    CREATE TABLE IF NOT EXISTS avatar_sets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL COLLATE NOCASE,
      count INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE (user_id, name),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_avatar_sets_user ON avatar_sets(user_id);
    CREATE TABLE IF NOT EXISTS avatar_set_tiles (
      set_id INTEGER NOT NULL,
      idx INTEGER NOT NULL,
      data BLOB NOT NULL,
      PRIMARY KEY (set_id, idx),
      FOREIGN KEY (set_id) REFERENCES avatar_sets(id) ON DELETE CASCADE
    );

    -- Per-user bearer tokens for the HTTP API + MCP server. token_hash is the
    -- hex SHA-256 of the raw token; the raw value is shown once at creation
    -- time and never stored. scope is 'read' (read-only verbs) or 'read-write'
    -- (also allows send/set verbs). Revocation is soft via revoked_at so the
    -- admin UI can still display the token name in the historical list.
    CREATE TABLE IF NOT EXISTS api_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      last_used_at TEXT,
      revoked_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

    -- OAuth 2 authorization server (#891). A third-party client registers itself
    -- (open, RFC 7591), the member approves it in the browser, and the client
    -- exchanges the one-time code for an access token with the same access as a
    -- password sign-in. Public clients only: client_id is public and there is no
    -- client secret, because with open registration a secret proves nothing.
    -- PKCE binds each code to whoever started the flow instead.
    --
    -- first_authorized_at is set on the first approval. Registrations still NULL
    -- an hour after creation are purged, which is what bounds a table anyone can
    -- write to.
    CREATE TABLE IF NOT EXISTS oauth_apps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id TEXT NOT NULL UNIQUE,
      client_name TEXT NOT NULL,
      client_uri TEXT,
      redirect_uris TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      first_authorized_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_apps_pending
      ON oauth_apps(created_at) WHERE first_authorized_at IS NULL;

    -- One row per approval until the client exchanges it. Only the SHA-256 of the
    -- code is stored, and exchanging DELETEs the row, which is what makes a code
    -- single-use. Bound to the redirect_uri and PKCE challenge it was issued for.
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY,
      app_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Access tokens. SHA-256 only, never expire, and revoking DELETEs the row.
    -- push_subscriptions.oauth_token_id cascades from it (added at the end of
    -- this file), so an app's push registrations go with its token.
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT NOT NULL UNIQUE,
      app_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      last_used_at TEXT,
      FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user_app ON oauth_tokens(user_id, app_id);

    -- Per-user data-export jobs. A request to export account data spawns a
    -- background worker (separate readonly SQLite connection) that builds the
    -- .lurk archive to disk under data/exports/<token>.lurk; the row tracks
    -- status/progress/artifact so a "ready" export survives reloads and an
    -- interrupted job is recoverable after a restart. status is one of
    -- 'pending' | 'running' | 'done' | 'error'. token names the on-disk file
    -- (unguessable); the download endpoint still gates on session + ownership.
    -- expires_at drives the TTL sweep; the artifact is deleted once it lapses.
    -- Not part of the export contract (instance-local operational state) — see
    -- the 'skip' entry in db/exportSchema.ts.
    CREATE TABLE IF NOT EXISTS data_exports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      include_messages INTEGER NOT NULL DEFAULT 0,
      total_rows INTEGER NOT NULL DEFAULT 0,
      processed_rows INTEGER NOT NULL DEFAULT 0,
      filename TEXT,
      file_path TEXT,
      byte_size INTEGER,
      token TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      started_at TEXT,
      completed_at TEXT,
      expires_at TEXT,
      downloaded_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_data_exports_user ON data_exports(user_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_data_exports_expires ON data_exports(expires_at);

    -- Durable backing store for the system buffer (the "Lurker" sidebar header,
    -- issue #355). A line is either GLOBAL (user_id NULL — broadcast to every
    -- connected user, e.g. "server starting up" or a future admin/control-plane
    -- notice) or PER-USER (user_id set — that account's own lifecycle log:
    -- network connect/disconnect, joins, presence batches). Deliberately a
    -- separate table from the chat-message store: no FTS, no highlight/ignore
    -- matching, no read-state — an operational log, not chat. source tags origin
    -- (server | client | admin | control-plane) so the client can style/route
    -- and so the broadcast follow-up can mark control-plane lines. fields is an
    -- optional JSON blob. Retention is count-capped per scope (see
    -- db/systemMessages.ts), so the table stays small even on a busy cell — and
    -- a persisted global line is still visible to users who connect after it was
    -- written, which is what an admin notice wants. (See db/systemMessages.ts;
    -- separate from the messages table on purpose.)
    CREATE TABLE IF NOT EXISTS system_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      ts TEXT NOT NULL,
      level TEXT NOT NULL DEFAULT 'info',
      scope TEXT NOT NULL DEFAULT 'lurker',
      source TEXT NOT NULL DEFAULT 'server',
      text TEXT NOT NULL DEFAULT '',
      fields TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_system_messages_recent ON system_messages(user_id, id);

    -- Resolved link-preview metadata, keyed by URL rather than by message or by
    -- user: the whole point is that a link pasted in forty channels by forty
    -- people is fetched once. Nothing here is per-account, so there's no
    -- user_id and no FK — it's a cache, and dropping the table costs a refetch.
    --
    -- FAILURES ARE CACHED TOO, and that's load-bearing rather than an
    -- optimisation. A dead link, a 403 from a datacenter-IP block, or a page
    -- with no metadata sits in old scrollback forever; without a negative entry
    -- every scroll past it reopens a socket, and hammering a host that just
    -- challenged us is how a rate-limit becomes a ban. status is
    -- 'ok' | 'unavailable', and unavailable rows get a much shorter TTL so a
    -- site that was merely down gets another chance before long.
    --
    -- Not part of the export contract (derived public data, not the user's) —
    -- see the 'skip' entry in db/exportSchema.ts.
    CREATE TABLE IF NOT EXISTS link_previews (
      url_hash TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ok',
      kind TEXT NOT NULL DEFAULT 'page',
      title TEXT,
      description TEXT,
      site_name TEXT,
      author TEXT,
      image_url TEXT,
      image_width INTEGER,
      image_height INTEGER,
      embed_url TEXT,
      mime TEXT,
      -- Byte-cache key of a stored poster frame (video/audio kinds only), set only
      -- when the poster was actually stored — so descriptor minting can be a plain
      -- column read rather than a cache-existence probe. NULL means "no poster",
      -- which is a complete, renderable state.
      poster_key TEXT,
      fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_link_previews_expires ON link_previews(expires_at);

    -- Bookkeeping for the preview BYTE cache (issue #681). ⚠ Metadata only — the
    -- bytes live on disk or in a bucket, never here. The DB is Litestream-replicated
    -- to R2, so blobs in a table would continuously ship every cached image to object
    -- storage, which is the expensive mistake that looks convenient at the time.
    --
    -- Existence lives here rather than being probed from the backend because the
    -- point of the cache is to avoid a round trip: a HEAD to S3 on every byte request
    -- would trade an origin fetch for a bucket fetch. It also gives the local backend its LRU
    -- accounting for free — a SUM(size) and an ORDER BY beat a readdir and N stats.
    CREATE TABLE IF NOT EXISTS preview_cache (
      cache_key TEXT PRIMARY KEY,
      backend TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      -- ⚠ ISO-8601 WITH Z, not datetime('now'). Two reasons, and the second is a
      -- measured bug: this column is read back into Date.parse, and
      -- "YYYY-MM-DD HH:MM:SS" is not ISO, so V8 parses it as LOCAL time — stored
      -- 08:01:12 UTC came back as 15:01:12Z on a UTC-7 machine, skewing the age
      -- bound by the operator's offset. It is also what link_previews already
      -- stores (see NOW_ISO there), because ISO-with-Z is lexicographically
      -- ordered and so compares correctly as TEXT in SQL.
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      last_access TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    -- ⚠ COMPOSITE, and COVERING. Both eviction reads filter on backend and order by
    -- last_access, so an index on last_access alone still scans — and the size
    -- column has to be in it too, or SUM(size) fetches every matching row from the
    -- table instead of reading the index. These run synchronously on the one shared
    -- connection that also serves WebSocket fan-out and IRC sockets, on the byte
    -- path, so at a 2 GiB ceiling that is tens of thousands of row reads per store.
    -- (No backticks in here: this is inside a JS template literal.)
    CREATE INDEX IF NOT EXISTS idx_preview_cache_evict
      ON preview_cache(backend, last_access, created_at, size);
    -- ⚠⚠ A SECOND index, for the age sweep, because the eviction one cannot serve
    -- it. That one leads (backend, last_access), so a query filtering
    -- created_at < ? and ordering by created_at gets
    -- "SEARCH ... (backend=?) + USE TEMP B-TREE FOR ORDER BY" — it reads and sorts
    -- EVERY row for the backend before LIMIT can discard any of them. Harmless for
    -- local, whose row count is bounded by its size ceiling; not harmless for s3,
    -- which has no ceiling and no eviction by design and so grows for the life of
    -- the instance. This runs hourly on the one shared connection that also serves
    -- WebSocket fan-out and IRC sockets, which is the stall the comment above is
    -- about. With this index the same query is a range SEARCH and stops at LIMIT.
    CREATE INDEX IF NOT EXISTS idx_preview_cache_age
      ON preview_cache(backend, created_at);

    -- RPE2E end-to-end-encryption keyring (issue #382). Secrets — the identity
    -- private key and the session keys — are stored as secretCrypto envelopes
    -- (TEXT, the same lk1.* at-rest scheme as network credentials); public
    -- material (pubkeys, fingerprints) is BLOB with a length CHECK so a
    -- truncated/corrupt restore fails loud here, not deep in crypto. The
    -- identity is per-ACCOUNT (one keypair shared across a user's networks, so a
    -- peer verifies the fingerprint once); everything else is scoped per (user,
    -- network) since IRC handles and channels are network-specific. IRC-target
    -- columns (handle / channel / scope / last_handle / last_nick) are
    -- COLLATE NOCASE per house style — servers send inconsistent casing, so the
    -- composite PKs dedupe and lookups fold case (the E2eManager still owns the
    -- exact on-the-wire casing that goes into the AAD). See server/db/e2e.ts.
    CREATE TABLE IF NOT EXISTS e2e_identity (
      user_id INTEGER PRIMARY KEY,
      pubkey BLOB NOT NULL CHECK (length(pubkey) = 32),
      privkey TEXT NOT NULL,
      fingerprint BLOB NOT NULL CHECK (length(fingerprint) = 16),
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS e2e_peers (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      fingerprint BLOB NOT NULL CHECK (length(fingerprint) = 16),
      pubkey BLOB NOT NULL CHECK (length(pubkey) = 32),
      last_handle TEXT COLLATE NOCASE,
      last_nick TEXT COLLATE NOCASE,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      global_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (global_status IN ('pending', 'trusted', 'revoked')),
      PRIMARY KEY (user_id, network_id, fingerprint),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_e2e_peers_handle
      ON e2e_peers(user_id, network_id, last_handle);
    CREATE TABLE IF NOT EXISTS e2e_incoming_sessions (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      handle TEXT NOT NULL COLLATE NOCASE,
      channel TEXT NOT NULL COLLATE NOCASE,
      fingerprint BLOB NOT NULL CHECK (length(fingerprint) = 16),
      sk TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'trusted', 'revoked')),
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, network_id, handle, channel),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_e2e_incoming_channel
      ON e2e_incoming_sessions(user_id, network_id, channel);
    CREATE TABLE IF NOT EXISTS e2e_outgoing_sessions (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      channel TEXT NOT NULL COLLATE NOCASE,
      sk TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      pending_rotation INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, network_id, channel),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS e2e_channel_config (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      channel TEXT NOT NULL COLLATE NOCASE,
      enabled INTEGER NOT NULL DEFAULT 0,
      mode TEXT NOT NULL DEFAULT 'normal'
        CHECK (mode IN ('auto-accept', 'normal', 'quiet')),
      PRIMARY KEY (user_id, network_id, channel),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS e2e_autotrust (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      scope TEXT NOT NULL COLLATE NOCASE,
      handle_pattern TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (user_id, network_id, scope, handle_pattern),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS e2e_outgoing_recipients (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      channel TEXT NOT NULL COLLATE NOCASE,
      handle TEXT NOT NULL COLLATE NOCASE,
      fingerprint BLOB NOT NULL CHECK (length(fingerprint) = 16),
      first_sent_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, network_id, channel, handle),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_e2e_recipients_handle
      ON e2e_outgoing_recipients(user_id, network_id, handle);

    -- FiSH keys (#1607): one Blowfish key per channel or nick, as the user set
    -- it (/setkey) or as a DH1080 exchange made it. Keyed by the name on the
    -- wire, folded by the network's casemapping: a key for a nick needs no
    -- buffer to exist. key_enc is a secretCrypto envelope (plaintext on a
    -- self-host with no LURKER_SECRET_KEY). mode_open = 1 while a key made by
    -- an exchange that named no mode may still follow the peer's first line.
    CREATE TABLE IF NOT EXISTS fish_keys (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      target TEXT NOT NULL,
      target_folded TEXT NOT NULL,
      key_enc TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('cbc', 'ecb')),
      mode_open INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, network_id, target_folded),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );

    -- Configured uploaders (issue #510): a named instance of an upload driver
    -- with its settings filled in. scope 'instance' rows are admin-defined
    -- (secrets held server-side); 'user' rows are a user's own. config_json holds
    -- the non-secret fields; secrets_enc is a secretCrypto envelope (lk1.*) of the
    -- secret fields — plaintext no-op on self-host without LURKER_SECRET_KEY,
    -- decrypted server-side at upload time and never sent to a client. locked
    -- expresses the hosted "you get this default, can't touch it" case without a
    -- separate edition fork; at most one instance row may be is_default. The
    -- denormalized driver string on upload_history keeps display working even if
    -- the config row is later deleted.
    CREATE TABLE IF NOT EXISTS uploader_config (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL CHECK (scope IN ('instance','user')),
      owner_user_id INTEGER,
      driver TEXT NOT NULL,
      label TEXT NOT NULL,
      config_json TEXT NOT NULL DEFAULT '{}',
      secrets_enc TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      offered_to_users INTEGER NOT NULL DEFAULT 0,
      locked INTEGER NOT NULL DEFAULT 0,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_uploader_config_owner
      ON uploader_config(owner_user_id) WHERE scope = 'user';
    -- At most one instance default (partial unique index over is_default=1).
    CREATE UNIQUE INDEX IF NOT EXISTS idx_uploader_config_one_default
      ON uploader_config(is_default) WHERE scope = 'instance' AND is_default = 1;

    -- Minimal instance-level key/value settings (issue #510). Keys today:
    -- uploads.allow_user_defined and networks.allow_user_defined ('1'|'0').
    CREATE TABLE IF NOT EXISTS instance_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Admin-defined network presets (#298): the networks THIS instance
    -- recommends, floated to the top of the picker. Deliberately NOT a scope
    -- column on the networks table (the uploader_config shape) — an uploader is
    -- a shared thing you send to, but an IRC connection is inherently per-user
    -- (own nick, own SASL, own session), so an admin cannot own one, only
    -- recommend it. A preset is a template a user instantiates into their own
    -- networks row; that keeps the networks table (and everything in ircManager
    -- that assumes a user owns the row) completely untouched.
    --
    -- channels_json is a JSON string[] of recommended channels, pre-checked in
    -- the first-run flow. Mirrors the shape of the client's builtinNetworks.json
    -- so the picker can merge the two lists.
    CREATE TABLE IF NOT EXISTS instance_network (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 6697,
      tls INTEGER NOT NULL DEFAULT 1,
      sasl_likely_required INTEGER NOT NULL DEFAULT 0,
      channels_json TEXT NOT NULL DEFAULT '[]',
      -- What the picker shows on a builtin's card, for the admin to fill in
      -- about their own network: tags (a JSON string[]) and the two counts.
      -- All optional; a card shows only what it was given.
      tags_json TEXT NOT NULL DEFAULT '[]',
      users INTEGER,
      channel_count INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Push log (#1272): one row per push ATTEMPT per user, so "I didn't get a
    -- notification" has evidence. A 'suppressed' row names the gate that
    -- stopped it (maybePush / deliver), a 'sent' or 'failed' row is one device
    -- with the push service's answer. Never the message text: kind, where,
    -- who, which message, which device. Pruned to 7 days (prunePushLog).
    CREATE TABLE IF NOT EXISTS push_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      at TEXT NOT NULL,
      kind TEXT NOT NULL,
      network_id INTEGER,
      network_name TEXT,
      target TEXT,
      nick TEXT,
      message_id INTEGER,
      outcome TEXT NOT NULL,
      reason TEXT,
      transport TEXT,
      device TEXT,
      status INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_push_log_user_id ON push_log(user_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_push_log_at ON push_log(at);

    -- The engine catch-up mark (#1068, db/engineMarks.ts): per network and
    -- engine socket, the highest engine line seq this instance has stored a
    -- row for. Read at re-attach to skip re-delivered lines exactly; written
    -- in the same transaction as the rows.
    CREATE TABLE IF NOT EXISTS engine_marks (
      network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
      socket TEXT NOT NULL,
      seq INTEGER NOT NULL,
      PRIMARY KEY (network_id, socket)
    ) WITHOUT ROWID;
  `);
}

/** A row from `PRAGMA table_info(<table>)`. */
interface TableInfoRow {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

// PRAGMA foreign_key_list(<table>) — one row per foreign key. Used to detect a
// constraint that a migration needs to rewrite, since SQLite can only change a
// foreign key by rebuilding the table.
interface ForeignKeyListRow {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string | null;
  on_update: string;
  on_delete: string;
  match: string;
}

function ensureColumn(table: string, column: string, def: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as TableInfoRow[];
  if (!cols.find((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  }
}

function columnExists(table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as TableInfoRow[];
  return !!cols.find((c) => c.name === column);
}

function tableExists(table: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
}

function indexExists(name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?`).get(name);
}

// Above this many rows, a one-shot index build or rebuild gets the "blocks
// startup, do not kill" warning (the builds below and the heals here).
const INDEX_BUILD_WARN_ROWS = 250_000;

/**
 * Build — or REBUILD — an index whose DDL may have changed under the same
 * name. `CREATE INDEX IF NOT EXISTS` keys on the name alone, so after an edit
 * to an index's columns or predicate a deployed database keeps its stale
 * b-tree forever: INDEXED BY statements fail to prepare (a boot crash-loop a
 * fresh-DB CI run can never see), or reads quietly lose the covering walk
 * they were built for. Comparing the live DDL in sqlite_master with the
 * constant turns "the shape changed" into one ordinary rebuild. Warns on BOTH
 * paths that build on a big table — a stale shape, and an absent index, which
 * is what the next boot sees after a kill mid-rebuild — so the operator is
 * always told not to kill it. Exported so a heal is testable against a
 * deliberately stale index (messagesEqp.test.ts).
 */
export function ensureIndexCurrent(name: string, ddl: string, why: string): void {
  const normalize = (sql: string) =>
    sql
      .replace(/\s+/g, ' ')
      .replace(/IF NOT EXISTS /, '')
      .trim();
  const live = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`)
    .get(name) as { sql: string } | undefined;
  const stale = live !== undefined && normalize(live.sql) !== normalize(ddl);
  if (stale) db.exec(`DROP INDEX ${name}`);
  if (
    (stale || live === undefined) &&
    db.prepare(`SELECT 1 FROM messages LIMIT 1 OFFSET ?`).get(INDEX_BUILD_WARN_ROWS)
  ) {
    console.warn(
      `[db] ${stale ? 'rebuilding' : 'building'} ${name} (${why}) — one-time, blocks startup, ` +
        `not resumable. Do not kill the process.`,
    );
  }
  db.exec(ddl);
}

// The two highlight partial indexes (#1073). Each holds only its stamp's rows
// — rule-matched, or a reply to the user — keyed (buffer_id, id DESC), which
// is what every highlight read seeks. The three payload columns make those
// reads index-ONLY: SQLite never drops `matched_rule_id IS NOT NULL` as
// implied by the partial index's own predicate, so without the stamp in the
// index the feed fetched the table row of every rule highlight just to
// re-check it (one scattered read per highlight per page, 1.2 s cold on the
// #1070 reporter's cell); and countHighlightsNewer filters from_ignored and
// notable, so without those the unread-highlight count fetched a row per
// highlight too. Both columns in both indexes, so the count's reply probe
// (reply_to_self = 1 AND matched_rule_id IS NULL …) is covered as well.
// Partial, so each is small; a rebuild is one pass over the table.
// messagesEqp.test.ts pins COVERING INDEX for the feed and the count.
const MATCHED_INDEX_DDL = `CREATE INDEX IF NOT EXISTS idx_messages_matched_buf
             ON messages(buffer_id, id DESC, matched_rule_id, from_ignored, notable)
             WHERE matched_rule_id IS NOT NULL`;
const REPLY_INDEX_DDL = `CREATE INDEX IF NOT EXISTS idx_messages_reply_self_buf
         ON messages(buffer_id, id DESC, matched_rule_id, from_ignored, notable)
         WHERE reply_to_self = 1`;
export function ensureHighlightIndexesCurrent(): void {
  ensureIndexCurrent('idx_messages_matched_buf', MATCHED_INDEX_DDL, 'highlight payload columns');
  ensureIndexCurrent('idx_messages_reply_self_buf', REPLY_INDEX_DDL, 'highlight payload columns');
}

// Recovery for pre-role SELF-HOSTED installs: if no admin exists, promote the
// earliest user so a single-user install that pre-dates the role column keeps
// control. Deliberately SKIPPED in node edition — a cell is managed by the
// orchestrator and has no operator-admin, so auto-promoting a tenant would
// breach the hosted tenant/admin boundary (a tenant must never become admin).
export function backfillFirstAdmin(): void {
  if (isNodeMode()) return;
  const adminCount = (
    db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin'`).get() as { n: number }
  ).n;
  if (adminCount === 0) {
    // Promote the earliest-created user (id ASC) if any exist.
    db.exec(`UPDATE users SET role = 'admin'
             WHERE id = (SELECT id FROM users ORDER BY id LIMIT 1)`);
  }
}

migrate();

// The database holds every session token raw and, on an install without
// LURKER_SECRET_KEY, every IRC credential in the clear, and SQLite creates it
// under the process umask — 0644 in the Docker image, world-readable in a
// bind-mounted data/. session-secret.key next to it is written 0600; hold the
// DB and its WAL companions to the same bar. Best-effort: a file another uid
// owns (data/ created by root, Lurker now run as a user) refuses the chmod,
// and that must not stop the boot.
for (const suffix of ['', '-wal', '-shm']) {
  try {
    fs.chmodSync(dbPath + suffix, 0o600);
  } catch {
    /* absent (no WAL yet) or not ours */
  }
}

// One-shot rebuild for peer_presence_state schema change. Old layout had
// four separate datetime columns (offline/online/away/back); replaced with
// a single (state, state_at) pair so the client can render exactly one
// marker per peer (the most recent transition). The table only holds
// transient live state, so dropping it is safe — next IRC connect rebuilds
// it from JOIN/WHOIS events.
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
// away_message column: the message the peer set with /away, surfaced in the
// marker. Nullable; only meaningful when state='away'.
ensureColumn('peer_presence_state', 'away_message', 'TEXT');

// DEPRECATED (issue #359): the per-channel display-only `muted` flag was folded
// into the ignore engine as a NOUNREAD+NONOTIFY rule (mute now silences
// notifications too). The column is retained (always written 0) so older images
// still satisfy the schema; the boot migration below converts any lingering
// muted=1 rows into ignore rules. No new code reads or sets it.
// Only while the table is still name-keyed (pre-v18 shape): the v18 rebuild
// drops `muted` for good, and an ungated ensureColumn here would RE-ADD it on
// every later boot — which then re-arms the muted→ignore fold below against a
// table whose network_id no longer exists (a warn on every startup). The
// elif self-heals databases bitten by the window where that happened.
if (columnExists('channel_notify_settings', 'target')) {
  ensureColumn('channel_notify_settings', 'muted', 'INTEGER NOT NULL DEFAULT 0');
} else if (columnExists('channel_notify_settings', 'muted')) {
  db.exec(`ALTER TABLE channel_notify_settings DROP COLUMN muted`);
}

// Poster frames for video/audio link previews arrived with the lurker-previews
// decoder split; rows from before it simply have no poster until they re-resolve.
ensureColumn('link_previews', 'poster_key', 'TEXT');
ensureColumn('instance_network', 'tags_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('instance_network', 'users', 'INTEGER');
ensureColumn('instance_network', 'channel_count', 'INTEGER');
ensureColumn('messages', 'extra', 'TEXT');
// nick!user@host of the sender, captured at ingest so client-side hostmask
// ignore filters can match incoming and persisted messages. NULL for system
// events that have no sender and for rows that pre-date this column.
ensureColumn('messages', 'userhost', 'TEXT');
ensureColumn('networks', 'sasl_account', 'TEXT');
ensureColumn('networks', 'sasl_password', 'TEXT');
ensureColumn('networks', 'trusted_certificates', 'INTEGER NOT NULL DEFAULT 1');
// CertFP (#459): the TLS client certificate this network presents, so services
// can recognise the user by its fingerprint — passively (NickServ CertFP) or
// through SASL EXTERNAL. Stored as a pair because a cert without its key can't
// complete a handshake; both are written together or not at all, and both are
// encrypted at rest (see exportSchema encryptedColumns).
ensureColumn('networks', 'client_cert', 'TEXT');
ensureColumn('networks', 'client_key', 'TEXT');
// Newline-delimited raw IRC commands fired after RPL_WELCOME, IRCCloud-style.
// Supports `WAIT <seconds>` lines that pause before the next command.
ensureColumn('networks', 'connect_commands', 'TEXT');
// SOCKS5 / HTTP CONNECT proxy for this network's IRC socket (#303). Stored as
// parts rather than a URL because Lurker never hands a stored secret back to a
// client: under one `socks5://user:pass@host:1080` string the form could only
// ever show a redacted value, so changing the port would mean retyping the
// password. See shared/proxy.ts (parsing + validation) and
// server/utils/proxyDial.ts (the dial itself).
//
// ⚠ `proxy_enabled` is the ONLY thing the dial path asks. Credentials with the
// flag off means direct, deliberately — it lets someone go direct for a minute
// without deleting what they configured, and it gives "is this proxied" one
// unambiguous field instead of something inferred from a non-empty host.
ensureColumn('networks', 'proxy_enabled', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('networks', 'proxy_type', 'TEXT');
ensureColumn('networks', 'proxy_host', 'TEXT');
ensureColumn('networks', 'proxy_port', 'INTEGER');
ensureColumn('networks', 'proxy_username', 'TEXT');
// Encrypted at rest, like every other network secret (see exportSchema).
ensureColumn('networks', 'proxy_password', 'TEXT');
// Per-user sidebar order. Dense integers (0..n-1) maintained on every
// create/reorder; ties fall back to id ASC so freshly migrated rows stay in
// their original creation order. See schemaVersion < 6 backfill below.
ensureColumn('networks', 'position', 'INTEGER NOT NULL DEFAULT 0');
// The server-declared ISUPPORT CASEMAPPING, captured on connect (#707). NULL
// until the network first declares one; target folding falls back to the
// legacy Unicode-lowercase rule until then (db/casemapping.ts). A change is
// what triggers the per-network re-fold (db/refoldBuffers.ts).
ensureColumn('networks', 'casemapping', 'TEXT');
// The user modes the user set on themselves (`/mode <own nick> +g`), as `+g-i`,
// replayed after every registration (#1181) the way irssi replays its
// wanted_usermode. NULL until the user sets one.
ensureColumn('networks', 'user_modes', 'TEXT');
// Whether outbound lines are paced against the server's flood clock (#1193).
// On for everyone; off for a network whose server exempts the user (an oper,
// a bouncer that paces upstream itself), where waiting only slows them down.
ensureColumn('networks', 'flood_protection', 'INTEGER NOT NULL DEFAULT 1');
// Whether the user disconnected this network by hand (#1588). `autoconnect` is
// about coming back after a restart or an outage; a disconnect someone asked
// for outlasts both, until they ask to connect again.
ensureColumn('networks', 'user_disconnected', 'INTEGER NOT NULL DEFAULT 0');
// Whether the sidebar folds this network down to its header (#1432). View
// state, kept here so it follows the user between devices.
ensureColumn('networks', 'collapsed', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('networks', 'hide_muted', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('users', 'password_hash', 'TEXT');
ensureColumn('users', 'last_seen_at', 'TEXT');
// Account access state, orthogonal to role. A paused account keeps all its data
// but is disconnected from IRC and barred from reconnecting or sending — it can
// still browse history read-only. Set by the operator (standalone) or by the
// control plane (node edition) when a hosted account is suspended / past-due /
// canceled; the cell stays billing-blind and only mirrors this one verdict.
ensureColumn('users', 'is_paused', 'INTEGER NOT NULL DEFAULT 0');

// Admin-set ident override for the built-in identd (#643). NULL — the norm —
// means "derive it from the account username"; see shared/ident.ts. Deliberately
// not user-writable: the ident is how a network operator tells one member of a
// shared IP from another, so letting members pick it defeats the identd.
ensureColumn('users', 'ident', 'TEXT');

// Per-account restrictions (shared/accountRestrictions.ts): a JSON object
// naming the hosts this account may connect to and whether it may upload, or
// NULL — the norm — for no restrictions. Set by the admin (standalone) or pushed
// by the control plane (node edition); like is_paused, the cell mirrors the
// verdict and never learns the reason.
ensureColumn('users', 'restrictions', 'TEXT');

// Roles: 'admin' can manage invites and other users; 'user' is everyone else.
// On a fresh install the first user (created via /api/auth/setup) is promoted
// to admin by routes/auth.js. On an existing single-user install pre-dating
// this column, backfill that lone user to admin so they retain control.
ensureColumn('users', 'role', `TEXT NOT NULL DEFAULT 'user'`);
backfillFirstAdmin();

// Case-insensitive uniqueness for usernames, enforced by the DB so it can't be
// bypassed by a path that forgets to ask (the `username TEXT UNIQUE` above only
// stops an EXACT repeat, which let 'Brad' and 'brad' coexist as two accounts).
//
// Deliberately guarded rather than a plain migration: on an instance that ALREADY
// has such a pair, creating this index fails, and an unguarded CREATE at boot
// would take the whole server down in a crash-loop over two legacy rows nobody
// has complained about. Those accounts are grandfathered instead (see
// listGrandfatheredUsernames + shared/username.ts), the route-level check still
// refuses new collisions, and this retries every boot so it self-heals the
// moment the operator renames or deletes one of the pair.
try {
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_nocase
       ON users(username COLLATE NOCASE)`,
  );
} catch (err) {
  // ONLY the duplicate-pair case is survivable. A blanket catch would also
  // swallow a transient SQLITE_BUSY / SQLITE_BUSY_SNAPSHOT — the exact boot
  // failure a Litestream-backed cell has hit before (fix #603) — silently
  // leaving the DB-level backstop absent for the life of the process while
  // sending the operator hunting for a case-twin pair that doesn't exist.
  // Anything else rethrows and fails the boot like every other statement in
  // this file, so a restart retries it.
  const code = (err as { code?: string }).code;
  if (code !== 'SQLITE_CONSTRAINT_UNIQUE' && code !== 'SQLITE_CONSTRAINT_PRIMARYKEY') throw err;
  console.warn(
    '[db] case-insensitive username index not created — two accounts differ only by case. ' +
      'They keep working; rename or delete one to enforce it at the DB level. ' +
      `(${(err as Error).message})`,
  );
}

// Buffer identity (#695): every read path keys messages by buffer_id → buffers(id);
// `target` remains as an insert-time observation only. Added here (nullable —
// ALTER ADD COLUMN can't add NOT NULL without a constant default, and the
// backfill is resumable across boots); "never NULL" is the application
// invariant, enforced by insertMessage and established for existing rows by
// the flag-driven backfill after the version blocks below. CASCADE rather
// than NO ACTION because user/network deletes cascade into buffers and
// messages in unspecified order — NO ACTION could abort a legitimate account
// deletion mid-cascade. deleteBuffer's "only when no history" contract stays
// a code contract (and sentinel rows are undeletable by kind guard).
ensureColumn('messages', 'buffer_id', 'INTEGER REFERENCES buffers(id) ON DELETE CASCADE');

// A merge too big for one transaction leaves the absorbed row behind while
// its messages follow in chunks (#1307, db/bufferMergeDrain.ts): merged_into
// names the buffer they are moving to, and is NULL on every real buffer.
// CASCADE, because a survivor deleted mid-drain takes the conversation with
// it, the part not yet moved included. The index is what the drain, the boot
// resume and that cascade look the column up by; partial, since nearly every
// row is NULL.
ensureColumn('buffers', 'merged_into', 'INTEGER REFERENCES buffers(id) ON DELETE CASCADE');
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_buffers_merged_into ON buffers(merged_into)
   WHERE merged_into IS NOT NULL`,
);

// Persist which rule matched each message so the highlights modal can read
// from disk instead of scanning whatever happens to be loaded in client memory.
// Partial index keeps it cheap — only matched rows live in the index.
//
// The index itself (idx_messages_matched_buf) is built after the buffer_id
// backfill below — its key is buffer_id. Its (network_id, target) predecessor
// is no longer created: no statement issues that predicate shape anymore, and
// module load is linear, so even a transition boot never queries between here
// and the swap. The old index is dropped there.
ensureColumn('messages', 'matched_rule_id', 'INTEGER');

// Per-(network, target) alt-row parity, computed at insert time so the client
// can stripe chat lines without doing its own counting. Only chat-shaped types
// (message/action/notice) flip the bit; system events store 0 and are never
// styled with .line.alt. See schemaVersion < 2 backfill below.
ensureColumn('messages', 'alt', 'INTEGER NOT NULL DEFAULT 0');

// IRCv3 server-assigned message id (#450), captured from the msgid tag on
// message-tags networks (own sends learn theirs via echo-message). Foundation
// for react/reply, which reference a target message by msgid. Deliberately
// NON-unique: the closed-buffer NOTICE mirror and a replaying upstream may
// legitimately produce duplicates, and a constraint failure inside publish()
// would drop the message. Partial index — untagged rows stay out of it.
ensureColumn('messages', 'msgid', 'TEXT');

// The reactor's hostmask, as the reaction arrived — so the activity feed can
// apply a host-mask ignore added after the fact, as message rows do.
ensureColumn('message_reactions', 'userhost', 'TEXT');
// The reactions in a stretch of a network's history, in time order: the
// bouncer's CHATHISTORY replays them among the lines they stand on (#991), as
// soju replays the TAGMSGs it stores. The table has no other index a network +
// time range can use, and it holds every user's reactions.
db.exec(`CREATE INDEX IF NOT EXISTS idx_message_reactions_net_time
         ON message_reactions(network_id, time)`);
// An unreact keeps its row as a tombstone, stamped with when it was taken back
// (#1009): bouncer history replays it as a +draft/unreact TAGMSG at that time,
// as soju replays the unreacts it logs, so a client that was away hears it.
// Everything that shows the reactions standing on a line skips tombstones. A
// re-react replaces one with a fresh row (db/reactions.ts addReaction).
ensureColumn('message_reactions', 'removed_at', 'TEXT');
// The unreacts in a stretch of a network's history, for that replay.
db.exec(`CREATE INDEX IF NOT EXISTS idx_message_reactions_net_removed
         ON message_reactions(network_id, removed_at)
         WHERE removed_at IS NOT NULL`);
// The activity feed's range, standing reactions only, so it never walks past
// tombstones. Replaces idx_message_reactions_to_self, which kept them.
db.exec(`CREATE INDEX IF NOT EXISTS idx_message_reactions_to_self_standing
         ON message_reactions(network_id, id)
         WHERE to_self = 1 AND self = 0 AND removed_at IS NULL`);
db.exec(`DROP INDEX IF EXISTS idx_message_reactions_to_self`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_msgid
         ON messages(network_id, msgid)
         WHERE msgid IS NOT NULL`);

// IRCv3 replies (#993): the msgid a line answers, from its +reply (or
// +draft/reply) tag. Only the msgid is stored; the line it names is looked up
// when rows are read (REPLY_COL in db/messages.ts), so a parent that retention
// has since taken simply reads as unavailable, with nothing to keep in step.
ensureColumn('messages', 'reply_msgid', 'TEXT');
// Stamped at insert: the line answers one of the user's own lines, from
// someone else. A reply to you is a highlight without your nick in it, so
// every highlight read ORs this in beside matched_rule_id (HIGHLIGHTED_SQL).
// Kept out of matched_rule_id because no rule matched — that column names one.
ensureColumn('messages', 'reply_to_self', 'INTEGER NOT NULL DEFAULT 0');
// Its index, idx_messages_reply_self_buf (REPLY_INDEX_DDL), is built by
// ensureHighlightIndexesCurrent further down: its payload columns
// (from_ignored, notable) are added to the table after this point.
// The top of a reply's thread: the root's msgid, set on every reply at insert
// (its parent's root, or — when the parent has none, or isn't one we hold —
// the parent's msgid). The line that started the thread stores nothing; it's
// found by its own msgid. So a whole thread is its root row (idx_messages_msgid)
// plus every row naming it here, and reply_msgid on each links the tree. Read
// by the thread panel (listThread in db/messages.ts, db/threadFollows.ts).
ensureColumn('messages', 'reply_root_msgid', 'TEXT');
// A thread's replies in one range: (buffer, root). Partial — replies only.
db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_reply_root
         ON messages(buffer_id, reply_root_msgid)
         WHERE reply_root_msgid IS NOT NULL`);

// Message redaction (draft/message-redaction, #1013): a line the network said
// was deleted. Its text goes — set to NULL, so the FTS trigger drops it from
// search, REPLY_COL quotes nothing, and the chathistory filter (text IS NOT
// NULL) keeps it out of bouncer replay — and these say that it went: when,
// by whom (the REDACT's sender, author or op), and the reason if one came.
// A row with redacted_at set is a placeholder wherever it shows.
ensureColumn('messages', 'redacted_at', 'TEXT');
ensureColumn('messages', 'redacted_by', 'TEXT');
ensureColumn('messages', 'redact_reason', 'TEXT');
// What the line said (#1593), moved here by the same write that NULLs `text`.
// A separate column so every read that the NULL cleans stays clean — nothing
// indexes this one, quotes it, or replays it. It is read in one place: the
// `redaction` a row carries (redactionOf), to the owner's own clients and to
// whatever they authorized (REST, MCP). Showing it is the reader's choice.
// NULL on a line deleted before this column existed: those words are gone.
ensureColumn('messages', 'redacted_text', 'TEXT');

// Sender matched the network owner's ignore list at insert time. Stamped on
// the row so countNewer/countHighlightsNewer can exclude ignored senders
// without doing a JS-side mask scan over every unread row — the client's
// render-time ignore filter only covers what's already on screen, so badge
// counts (and the highlights modal) needed their own path. Set once at
// insert; never recomputed. Old rows default to 0, which is conservative —
// they remain visible/countable, matching pre-fix behavior.
ensureColumn('messages', 'from_ignored', 'INTEGER NOT NULL DEFAULT 0');

// Marks a server-buffer copy of a closed-buffer NOTICE (#439). The real copy
// lives in the sender's buffer; this duplicate is surfaced in the server buffer
// so a notice to a closed buffer isn't invisible. Excluded from search so it
// doesn't double up its real copy. Old rows default to 0 (not a mirror).
ensureColumn('messages', 'mirrored', 'INTEGER NOT NULL DEFAULT 0');

// Server-buffer notability (#470). Lurker's own connection-status notices —
// connecting/reconnecting, nick fallback/in-use/reclaimed, MONITOR-limit (all
// published with nick:'lurker') — are stamped notable=0 so they still render in
// the server buffer but never mark it unread. Genuine inbound notices/messages,
// server errors (killed/banned/etc.), and closed-buffer NOTICE mirrors stay
// notable=1 (the default). The column is consulted by countServerBufferUnread
// (the :server: unread count) and countHighlightsNewer (highlight counts); the
// generic channel/DM unread count never filters on it, so channels/DMs are
// unaffected. Old rows default to 1 — no behavior change for existing history.
const hadNotableColumn = columnExists('messages', 'notable');
ensureColumn('messages', 'notable', 'INTEGER NOT NULL DEFAULT 1');
// One-time backfill on the migration that introduces the column: existing rows
// all defaulted to notable=1, so historical Lurker status notices ("Connecting…",
// "Reconnecting…" etc. — published with nick:'lurker' into a :server: buffer)
// would keep marking the server buffer unread until read. Demote them so the new
// behavior applies to existing history too. Gated on the column having been
// absent, so it runs exactly once — never a repeated full scan on later boots.
if (!hadNotableColumn) demoteLegacyServerStatusNotices();

// The per-buffer covering index (#469's design, re-keyed by buffer_id) is
// built after the buffer_id backfill below — its key column doesn't have
// values until then. The full rationale (covering payload columns, warn-probe
// idiom, measured costs) lives at that build site. Warn threshold shared with
// it:

// Retire the ancient idx_messages_buffer (network_id, target, id DESC) on DBs
// old enough to still carry it — superseded twice over by now. (Its
// replacement idx_messages_unread is itself dropped after the buffer_id
// backfill below.)
db.exec(`DROP INDEX IF EXISTS idx_messages_buffer`);

// #470 backfill body, split out so it can be unit-tested against seeded rows
// (a hoisted declaration, so the gated call above reaches it). Demotes only
// Lurker's own status notices — nick:'lurker' NOTICEs in a :server: buffer — so
// genuine inbound content in channels/DMs is never touched. The nick heuristic is
// used only here for historical rows; going forward the notable flag is stamped
// explicitly at publish, never inferred from nick.
export function demoteLegacyServerStatusNotices(): void {
  db.exec(
    `UPDATE messages SET notable = 0
       WHERE type = 'notice' AND nick = 'lurker' AND target LIKE ':server:%'`,
  );
}

// Per-(user, buffer) /clear marker. cleared_before_message_id is the highest
// message id hidden from the live view; messages with id > it remain visible.
// cleared_at is the wall-clock time the user issued /clear (shown in the
// divider). Both NULL means the buffer has never been cleared (or the user
// undid the clear). Stored on buffer_reads so the per-buffer state stays in
// one row — close-buffer doesn't touch buffer_reads, so the clear survives
// reopen.
ensureColumn('buffer_reads', 'cleared_before_message_id', 'INTEGER');
ensureColumn('buffer_reads', 'cleared_at', 'TEXT');

// Node-edition uploads store the thumbnail as a remote CDN object under a
// `thumbs/` prefix instead of an inline BLOB, so it doesn't bloat the cell DB
// (and every D3 R2 backup snapshot). Standalone leaves this NULL and keeps the
// BLOB. When set, it's the public thumbnail URL; when NULL, the API falls back
// to serving the BLOB via /api/uploads/:id/thumb.
ensureColumn('upload_history', 'thumbnail_url', 'TEXT');

// Node edition reports each upload to the control plane's moderation index. This
// flag tracks whether that report landed; a periodic flush retries rows still at
// 0 so a CP outage never silently drops a record. Standalone leaves it at 0 and
// never reads it — the flush is node-gated, so it has no effect there.
ensureColumn('upload_history', 'synced_to_cp', 'INTEGER NOT NULL DEFAULT 0');

// Set when the control plane takes the upload down for moderation. The row stays
// (so the owner sees a "removed by moderation" tombstone instead of a dead
// image), but the bytes are gone from storage. Standalone never sets it.
ensureColumn('upload_history', 'removed', 'INTEGER NOT NULL DEFAULT 0');

// Issue #510: which configured uploader (uploader_config.id) produced this
// upload — for a later delete + display — and `ref`, the driver's opaque delete
// handle (object key / disk key), NULL for non-deletable drivers (all P0
// drivers). The denormalized `provider` string above is kept for display even if
// the uploader_config row is later deleted. Behavior-neutral in P0: no path yet
// reads these back, they're the seam later phases (delete, s3/local) build on.
ensureColumn('upload_history', 'uploader_config_id', 'INTEGER');
ensureColumn('upload_history', 'ref', 'TEXT');

// Starred uploads — the user's own quick-access set (the reaction gif they post
// weekly, the diagram they keep re-linking). A nullable TIMESTAMP rather than a
// boolean for two reasons: it records WHEN you starred something, which is the
// order the favourites views want (star a two-year-old upload today and it
// belongs at the FRONT, not buried under things you starred long ago); and a
// nullable column survives importing an archive written before it existed, where
// a NOT NULL one would fail the insert (see the synced_to_cp note in
// exportSchema.ts for the same trap).
ensureColumn('upload_history', 'favorited_at', 'TEXT');

// When the previews decoder was asked for a video or audio upload's poster and
// answered about the file: a frame (now the thumbnail), or that there is none
// to be had (#778). Rows uploaded before posters existed have NULL and are
// asked about when a list shows them; NULL with no thumbnail also means the
// decoder couldn't be asked yet. Nullable, as favorited_at is and for its reason.
ensureColumn('upload_history', 'poster_tried_at', 'TEXT');

// The favourites view orders by favorited_at, which idx_upload_history_user
// (user_id, id DESC) cannot serve — SQLite falls back to walking EVERY row the
// user has ever uploaded and sorting them in a temp b-tree, then applying LIMIT.
// The id-ordered browse stops after a page of index entries; this one does not,
// so its cost grows with total history, and the composer's attach menu fires it
// on every tap of the paperclip.
//
// PARTIAL, on the same predicate the query uses: the index then holds one entry
// per STARRED row rather than one per upload, which is the whole point — a
// curated set is tiny next to the history it was curated from. `removed` is left
// out deliberately; filtering a handful of tombstones out of an already-small
// set is free, and including it would only bloat the index.
db.exec(`CREATE INDEX IF NOT EXISTS idx_upload_history_favorites
  ON upload_history(user_id, favorited_at DESC) WHERE favorited_at IS NOT NULL`);

// The offer's address/port, persisted so an unsolicited DCC SEND recorded as
// pending_approval can be accepted later (the user clicks Accept seconds/minutes
// after the bot offered). #270 phase 2.
ensureColumn('dcc_transfers', 'peer_host', 'TEXT');
ensureColumn('dcc_transfers', 'peer_port', 'INTEGER');
// When the user deleted the received file from the server (#1125). The row
// stays as history; its destination_path is cleared.
ensureColumn('dcc_transfers', 'file_deleted_at', 'TEXT');

// Consecutive push-delivery failures (#441): reset to 0 on any success, bumped
// on a non-permanent error, and used to disable a chronically-failing endpoint
// so it stops erroring on every notification.
ensureColumn('push_subscriptions', 'fail_count', 'INTEGER NOT NULL DEFAULT 0');

// #490: native push. A row now says which transport it speaks, because APNs and
// FCM deliver to an opaque device token rather than a Web Push service URL and
// carry no ECDH keypair. Every pre-existing row is Web Push by definition, which
// is also why the default is safe to rely on rather than backfill.
ensureColumn('push_subscriptions', 'transport', "TEXT NOT NULL DEFAULT 'webpush'");

// #1620: a fixed source label on a relay-bot mark, for a bot whose envelope
// names no platform. Empty is "none", which is what every earlier mark has.
ensureColumn('user_relay_bots', 'source', "TEXT NOT NULL DEFAULT ''");

// #1335: a second kind of export, chat logs as plain text. `kind` is 'account'
// (the .lurk archive, which every earlier row is) or 'logs'; a user holds one
// job of each. `log_scope` is what a logs job covers ('buffer' | 'network' |
// 'all') and `log_label` names it for the reader ("#lurker on Libera"): a
// name as it was when asked for, never looked up again.
ensureColumn('data_exports', 'kind', "TEXT NOT NULL DEFAULT 'account'");
ensureColumn('data_exports', 'log_scope', 'TEXT');
ensureColumn('data_exports', 'log_label', 'TEXT');

// Schema versioning lets us retire one-shot recovery blocks once every
// production DB has run through them. Bump SCHEMA_VERSION when adding a new
// recovery block, and delete blocks for versions far enough in the past.
const SCHEMA_VERSION = 30;
const schemaVersionRow = db
  .prepare(`SELECT value FROM app_meta WHERE key = 'schema_version'`)
  .get() as { value: string } | undefined;
const schemaVersion = schemaVersionRow ? parseInt(schemaVersionRow.value, 10) || 0 : 0;

if (schemaVersion < 1) {
  // Migrate highlight_rules from the old (user_id, auto_managed_network_id)
  // model — which produced a duplicate rule for every network sharing a nick —
  // to a many-to-many junction. No-op on fresh installs.
  ensureColumn('highlight_rules', 'auto_managed', 'INTEGER NOT NULL DEFAULT 0');

  const hasLegacyAutoColumn = columnExists('highlight_rules', 'auto_managed_network_id');

  if (hasLegacyAutoColumn) {
    db.exec(`UPDATE highlight_rules
             SET auto_managed = 1
             WHERE auto_managed_network_id IS NOT NULL AND auto_managed = 0`);
    db.exec(`INSERT OR IGNORE INTO highlight_rule_networks (rule_id, network_id)
             SELECT id, auto_managed_network_id
             FROM highlight_rules
             WHERE auto_managed_network_id IS NOT NULL`);
  }

  // Collapse duplicate auto rules: keep the lowest id per (user, pattern,
  // case_sensitive), rewire any junction entries from the duplicates to the
  // canonical row, then delete the duplicates.
  db.exec(`
    WITH canonical AS (
      SELECT MIN(id) AS keep_id, user_id, pattern, case_sensitive
      FROM highlight_rules
      WHERE auto_managed = 1
      GROUP BY user_id, pattern, case_sensitive
    )
    UPDATE highlight_rule_networks
    SET rule_id = (
      SELECT c.keep_id FROM canonical c
      JOIN highlight_rules r ON r.user_id = c.user_id
                            AND r.pattern = c.pattern
                            AND r.case_sensitive = c.case_sensitive
      WHERE r.id = highlight_rule_networks.rule_id
    )
    WHERE rule_id IN (
      SELECT r.id FROM highlight_rules r
      JOIN canonical c ON r.user_id = c.user_id
                      AND r.pattern = c.pattern
                      AND r.case_sensitive = c.case_sensitive
      WHERE r.auto_managed = 1 AND r.id <> c.keep_id
    )
  `);

  db.exec(`DELETE FROM highlight_rules
           WHERE auto_managed = 1
             AND id NOT IN (
               SELECT MIN(id) FROM highlight_rules
               WHERE auto_managed = 1
               GROUP BY user_id, pattern, case_sensitive
             )`);

  // The legacy column had a foreign key to networks(id), and SQLite refuses to
  // ALTER TABLE DROP COLUMN on a column that's part of an FK definition.
  // Foreign keys are disabled during the swap so the cascade from
  // highlight_rule_networks.rule_id doesn't wipe the junction when we drop the
  // old table. ids are preserved, so junction rows continue to point correctly.
  if (hasLegacyAutoColumn) {
    const rebuild = db.transaction(() => {
      db.exec(`DROP INDEX IF EXISTS uq_highlight_rules_auto`);
      db.exec(`
        CREATE TABLE highlight_rules_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          pattern TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'plain',
          case_sensitive INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1,
          auto_managed INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO highlight_rules_new
          (id, user_id, pattern, kind, case_sensitive, enabled, auto_managed, created_at)
        SELECT
          id, user_id, pattern, kind, case_sensitive, enabled, auto_managed, created_at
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

if (schemaVersion < 2) {
  // Backfill messages.alt for existing rows. Walk every chat-shaped row in id
  // order, keeping a per-(network_id, target) parity that flips on each one;
  // system events keep alt=0. Fresh installs hit zero rows and finish instantly.
  const stripedRows = db
    .prepare(
      `SELECT id, network_id, target FROM messages
              WHERE type IN ('message', 'action', 'notice')
              ORDER BY id ASC`,
    )
    .all() as Array<{ id: number; network_id: number; target: string }>;
  const setAlt = db.prepare(`UPDATE messages SET alt = ? WHERE id = ?`);
  const backfill = db.transaction(() => {
    const parity = new Map<string, number>();
    for (const row of stripedRows) {
      const key = `${row.network_id}\0${row.target}`;
      const next = (parity.get(key) ?? 1) ^ 1;
      parity.set(key, next);
      setAlt.run(next, row.id);
    }
  });
  backfill();
}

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
ensureMessagesFts('drop');

if (schemaVersion < 4) {
  // Rename the existing in-client toast setting key to a unified-intent name.
  // The old key gated only the in-client toast while push fired implicitly,
  // so it was misleading. The new key governs the user's intent ("notify me
  // about highlights") and the existing visibility gate picks toast vs push.
  // Migration is value-preserving: read old → write new → drop old, per user.
  const oldKey = 'notifications.highlight.toast.enabled';
  const newKey = 'notifications.highlight.enabled';
  const oldRows = db
    .prepare(`SELECT user_id, value FROM user_settings WHERE key = ?`)
    .all(oldKey) as Array<{ user_id: number; value: string }>;
  const renameKey = db.transaction((rows: Array<{ user_id: number; value: string }>) => {
    const upsert = db.prepare(`
      INSERT INTO user_settings (user_id, key, value, updated_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT (user_id, key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);
    for (const row of rows) upsert.run(row.user_id, newKey, row.value);
    db.prepare(`DELETE FROM user_settings WHERE key = ?`).run(oldKey);
  });
  renameKey(oldRows);
}

if (schemaVersion < 5) {
  // Drop NOT NULL on upload_history.thumbnail so text uploads (which have no
  // thumbnail) can be recorded. SQLite can't ALTER COLUMN, so rebuild the
  // table and copy rows over. Indexes are recreated below.
  const needsRebuild = (() => {
    const cols = db.prepare(`PRAGMA table_info(upload_history)`).all() as TableInfoRow[];
    const thumb = cols.find((c) => c.name === 'thumbnail');
    return !!thumb && thumb.notnull === 1;
  })();
  if (needsRebuild) {
    const rebuild = db.transaction(() => {
      db.exec(`DROP INDEX IF EXISTS idx_upload_history_user`);
      db.exec(`
        CREATE TABLE upload_history_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          provider TEXT NOT NULL,
          url TEXT NOT NULL,
          filename TEXT,
          mime TEXT NOT NULL,
          byte_size INTEGER NOT NULL,
          width INTEGER,
          height INTEGER,
          thumbnail BLOB,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO upload_history_new
          (id, user_id, provider, url, filename, mime, byte_size, width, height, thumbnail, created_at)
        SELECT
          id, user_id, provider, url, filename, mime, byte_size, width, height, thumbnail, created_at
        FROM upload_history
      `);
      db.exec(`DROP TABLE upload_history`);
      db.exec(`ALTER TABLE upload_history_new RENAME TO upload_history`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_upload_history_user
               ON upload_history(user_id, id DESC)`);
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

if (schemaVersion < 6) {
  // Seed networks.position so existing rows keep their original (id-asc) order
  // in the sidebar after the column lands. Per-user numbering: each user's
  // networks renumber 0..n-1 independently so reorders never collide across
  // accounts. Fresh installs see no rows here.
  const users = db.prepare(`SELECT DISTINCT user_id AS userId FROM networks`).all() as Array<{
    userId: number;
  }>;
  const listForUser = db.prepare(`SELECT id FROM networks WHERE user_id = ? ORDER BY id ASC`);
  const setPos = db.prepare(`UPDATE networks SET position = ? WHERE id = ?`);
  const seed = db.transaction(() => {
    for (const { userId } of users) {
      let i = 0;
      for (const row of listForUser.all(userId) as Array<{ id: number }>) {
        setPos.run(i, row.id);
        i += 1;
      }
    }
  });
  // .immediate(): reads before it writes (#603, #748).
  seed.immediate();
}

// tableExists gate: fresh installs never create closed_buffers (retired by
// schemaVersion 16) and have no pinned rows to repair — see the v9 gate below.
if (schemaVersion < 7 && tableExists('closed_buffers')) {
  // Issue #112 backfill: before this version, close-buffer left the
  // pinned_buffers row intact. The client filters the pinned section by open
  // buffers, so the orphan was invisible — but it made the client's pin set
  // smaller than the server's, and the next reorder failed the set-match
  // check in reorderPins and snapped back. Drop the orphans (target also in
  // closed_buffers), then renumber positions per (user, network) so they
  // stay dense (0..n-1) as the rest of the code assumes.
  db.exec(`
    DELETE FROM pinned_buffers
    WHERE EXISTS (
      SELECT 1 FROM closed_buffers c
      WHERE c.user_id = pinned_buffers.user_id
        AND c.network_id = pinned_buffers.network_id
        AND c.target = pinned_buffers.target
    )
  `);
  db.exec(`
    WITH renum AS (
      SELECT user_id, network_id, target,
             ROW_NUMBER() OVER (
               PARTITION BY user_id, network_id
               ORDER BY position ASC, target ASC
             ) - 1 AS new_pos
      FROM pinned_buffers
    )
    UPDATE pinned_buffers
    SET position = (
      SELECT new_pos FROM renum
      WHERE renum.user_id = pinned_buffers.user_id
        AND renum.network_id = pinned_buffers.network_id
        AND renum.target = pinned_buffers.target
    )
  `);
}

// Gated on the legacy channels table: fresh installs no longer create the
// channels/closed_buffers tables the fold repairs (retired by schemaVersion 16),
// so a fresh DB — which starts at schemaVersion 0 and runs every block — must
// skip this one. Any DB that actually needs the fold predates v16 and still has
// the tables.
if (schemaVersion < 9 && tableExists('channels')) {
  // Issue #268/#289/#327 repair: a server relaying a different case than we
  // joined/opened with (DALnet's registered #Christian vs the #christian we
  // joined; a DM peer presented as `bob` vs the `Bob` we /query'd) forked a
  // second, metadata-less buffer keyed by the stray case. The live paths now
  // fold case forward; this one-shot merges any already-forked buffers into
  // their canonical case across every target-keyed table. Canonical = the case
  // variant carrying the most messages — i.e. the buffer you actually used. Ties
  // (equal counts) break by `target ASC`, purely for determinism. A target that
  // never drifted (a single case) maps to itself and is left untouched, so
  // #idleRPG stays #idleRPG. The ':'-virtual buffers are never folded; fresh
  // installs match no rows. scope 'all' covers channels AND DMs (and &/+/!
  // channels): the DM fork was found later (#289/#327) but the affected DBs are
  // still pre-9, so folding everything here cleans them on upgrade without a
  // separate migration. The logic lives in foldBufferCase() so the operator
  // script (tools/fold-buffer-case.ts) re-runs the exact same merge on demand.
  // report:false skips the human-facing fork summary (two extra `messages`
  // scans) the migration would only discard.
  foldBufferCase(db, { scope: 'all', report: false });
}

if (schemaVersion < 10) {
  // Issue #301: overhaul the ignore system to irssi's model. The old
  // ignored_masks held a single NOT NULL `mask` under a
  // UNIQUE(user_id,network_id,mask) constraint. The new shape adds optional
  // channels/pattern/pattern_kind/levels/is_except/expires_at, makes mask
  // nullable (NULL = anyone), and drops the UNIQUE so one mask can carry
  // different levels/channels. Changing a constraint requires a table rebuild.
  // Every legacy row becomes an ALL-level, no-pattern, all-channel rule — i.e.
  // "hide everything from this mask", exactly what it meant before. FKs are
  // toggled off during the swap so the cascade doesn't fire on DROP; id and
  // created_at are preserved. Fresh installs already have the new shape (the
  // CREATE TABLE in migrate() ran first) and this copies zero rows.
  const hasLegacyShape =
    columnExists('ignored_masks', 'mask') && !columnExists('ignored_masks', 'levels');
  if (hasLegacyShape) {
    const rebuild = db.transaction(() => {
      db.exec(`DROP INDEX IF EXISTS idx_ignored_masks_user_net`);
      db.exec(`
        CREATE TABLE ignored_masks_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          network_id INTEGER NOT NULL,
          mask TEXT COLLATE NOCASE,
          channels TEXT,
          pattern TEXT,
          pattern_kind TEXT NOT NULL DEFAULT 'substr',
          levels TEXT NOT NULL DEFAULT 'ALL',
          is_except INTEGER NOT NULL DEFAULT 0,
          expires_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO ignored_masks_new
          (id, user_id, network_id, mask, channels, pattern, pattern_kind, levels, is_except, expires_at, created_at)
        SELECT
          id, user_id, network_id, mask, NULL, NULL, 'substr', 'ALL', 0, NULL, created_at
        FROM ignored_masks
      `);
      db.exec(`DROP TABLE ignored_masks`);
      db.exec(`ALTER TABLE ignored_masks_new RENAME TO ignored_masks`);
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

if (schemaVersion < 11) {
  // Issue #350: make ignore scoping global-by-default. network_id was NOT NULL
  // (every rule tied to one network); now NULL means a global rule that applies
  // on every network. SQLite can't drop a NOT NULL via ALTER, so rebuild the
  // table — same swap shape as the #301 migration. Existing rows keep their
  // network_id verbatim (they stay network-scoped; nothing silently becomes
  // global), only the column constraint changes. Fresh installs already have the
  // nullable shape from the CREATE TABLE above, so detect the old NOT NULL via
  // table_info and skip the rebuild when it's already nullable (copies zero work).
  const netCol = (db.prepare(`PRAGMA table_info(ignored_masks)`).all() as TableInfoRow[]).find(
    (c) => c.name === 'network_id',
  );
  if (netCol && netCol.notnull === 1) {
    const rebuild = db.transaction(() => {
      db.exec(`DROP INDEX IF EXISTS idx_ignored_masks_user_net`);
      db.exec(`
        CREATE TABLE ignored_masks_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          network_id INTEGER,
          mask TEXT COLLATE NOCASE,
          channels TEXT,
          pattern TEXT,
          pattern_kind TEXT NOT NULL DEFAULT 'substr',
          levels TEXT NOT NULL DEFAULT 'ALL',
          is_except INTEGER NOT NULL DEFAULT 0,
          expires_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
        )
      `);
      db.exec(`
        INSERT INTO ignored_masks_new
          (id, user_id, network_id, mask, channels, pattern, pattern_kind, levels, is_except, expires_at, created_at)
        SELECT
          id, user_id, network_id, mask, channels, pattern, pattern_kind, levels, is_except, expires_at, created_at
        FROM ignored_masks
      `);
      db.exec(`DROP TABLE ignored_masks`);
      db.exec(`ALTER TABLE ignored_masks_new RENAME TO ignored_masks`);
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_ignored_masks_user_net ON ignored_masks(user_id, network_id)`,
      );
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

// --- v18: satellite tables onto buffer_id (#695) -----------------------------
//
// The six per-buffer view-state tables (read pointers, input history, pins,
// nicklist toggles, notify flags, drafts) rebuild onto (user_id, buffer_id)
// keys and lose their name columns entirely; see normalizeBuffers.ts for the
// bodies and the case-twin merge policies. The e2e tables deliberately do NOT
// join them — their `channel` is an IRC-side crypto-context string (DM
// pseudochannels, peer-supplied names), not a buffer reference; see
// bufferKeyedTables.ts 'wire-context'.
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
//   unread_replies   of those, the replies `chat.threads` hides (unreadRule.ts).
//   unread_fill_id   set while a count is being built in chunks (see
//                    unreadCounts.ts): the count then covers only ids up to it.
//
// Triggers and not a bump beside insertMessage because rows also arrive by
// import, leave by retention and move between buffers in a merge; a trigger
// sees all of them. They are rebuilt when the rule's SQL changes, and every
// count is dropped with them: a count kept under another rule is not this one.
ensureColumn('buffers', 'unread_after_id', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('buffers', 'unread_count', 'INTEGER');
ensureColumn('buffers', 'unread_replies', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('buffers', 'unread_fill_id', 'INTEGER');

const UNREAD_TRIGGERS: Record<string, string> = (() => {
  // One row's worth, added to or taken from the buffer it sits in. The WHERE is
  // on the `buffers` row: counted at all, the row is past the pointer, and (in a
  // fill) inside the part already walked.
  const apply = (row: 'new' | 'old', sign: '+' | '-') => `
    UPDATE buffers
       SET unread_count = unread_count ${sign} 1,
           unread_replies = unread_replies ${sign} ${hiddenReplySql(row)}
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

// --- end of the migrations: drain the WAL, then the steady-state lock budget --
//
// The migrations above may have left hundreds of megabytes in the WAL. Left
// there, Litestream's next sync starts a RESTART checkpoint over all of it,
// which holds the write lock for as long as the copy takes — and whichever
// writer meets it after boot (an IRC insert, a WS command, an hourly purge)
// throws SQLITE_BUSY at 5 s, uncaught, and the process crash-loops until the
// checkpoint ends (#748). So the WAL is drained HERE, before anything is
// served: PASSIVE checkpoints copy frames into the main file without ever
// taking the write lock, so nothing is blocked by them, and once they are done
// Litestream's checkpoint has nothing left to do. Litestream's own reader caps
// how far a PASSIVE pass can reach, so the loop lets it catch up between
// passes (a synchronous sleep: nothing else runs during boot). A WAL that is
// a few frames behind is steady state — Litestream's reader always trails a
// little — so "drained" is "under one auto-checkpoint's worth".
//
// Exported for the test. `budgetMs` caps the wait; `drained` says whether the
// loop got there. When PASSIVE itself is refused (busy: another process —
// Litestream — is mid-checkpoint) SQLite reports -1 for the counts, so the
// last real reading is kept and the warning names the lock instead.
const WAL_DRAINED_FRAMES = 1000; // PRAGMA wal_autocheckpoint's default
export function drainWal(budgetMs = BOOT_BUSY_TIMEOUT_MS): {
  drained: boolean;
  behind: number;
  checkpointedBytes: number;
  ms: number;
} {
  const started = Date.now();
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  const pageSize = db.pragma('page_size', { simple: true }) as number;
  let behind = -1;
  let last = -1;
  let busy = false;
  let drained = false;
  for (;;) {
    const r = (
      db.pragma('wal_checkpoint(PASSIVE)') as { busy: number; log: number; checkpointed: number }[]
    )[0];
    busy = r.busy === 1;
    if (r.log >= 0) {
      behind = r.log - r.checkpointed;
      last = r.checkpointed;
    }
    if (!busy && behind >= 0 && behind <= WAL_DRAINED_FRAMES) {
      drained = true;
      break;
    }
    if (Date.now() - started >= budgetMs) break;
    Atomics.wait(sleep, 0, 0, 250);
  }
  const ms = Date.now() - started;
  // What of this WAL is in the main file now — not what this call moved, which
  // PASSIVE doesn't report, and never the WAL's total, which would overstate
  // a drain that stopped short.
  const checkpointedBytes = Math.max(0, last) * pageSize;
  if (!drained) {
    console.warn(
      `[db] WAL not drained after ${(ms / 1000).toFixed(1)}s — ` +
        (busy
          ? 'another process holds the checkpoint lock (Litestream mid-checkpoint)'
          : `${behind} frames still behind`) +
        `; keeping the ${Math.round(BOOT_BUSY_TIMEOUT_MS / 1000)}s lock budget until it is`,
    );
  } else if (ms >= 1000) {
    console.log(
      `[db] WAL drained in ${(ms / 1000).toFixed(1)}s — ${Math.round(checkpointedBytes / 1e6)} MB checkpointed`,
    );
  }
  return { drained, behind, checkpointedBytes, ms };
}

/** The WAL is drained: a lock wait now blocks live traffic, so it gets 5 s. */
export function endBootPhase(): void {
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
}

// Drained → steady state now. Not drained within the budget → the long budget
// STAYS (a 5 s throw here is the crash loop this exists to prevent; a long
// wait blocks the loop but keeps the process), and a background pass — one
// PASSIVE checkpoint, no sleeping, so it never blocks for long — keeps
// draining until it is, then drops the budget.
if (drainWal().drained) {
  endBootPhase();
} else {
  const retry = setInterval(() => {
    if (drainWal(0).drained) {
      clearInterval(retry);
      endBootPhase();
      console.log('[db] WAL drained; lock budget back to steady state');
    }
  }, 15_000);
  retry.unref();
}

export default db;
