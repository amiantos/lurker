// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The tables and indexes of a database in its current shape. An older
// database is brought up to it by the numbered steps.

import db from './connection.js';

export function migrate() {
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

    -- A setting's value for one network or one buffer (#1768), for the keys the
    -- registry gives a scope. A buffer's row wins over its network's, which
    -- wins over user_settings. Values are JSON, as in user_settings.
    CREATE TABLE IF NOT EXISTS network_settings (
      user_id INTEGER NOT NULL,
      network_id INTEGER NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, network_id, key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS buffer_settings (
      user_id INTEGER NOT NULL,
      buffer_id INTEGER NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, buffer_id, key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (buffer_id) REFERENCES buffers(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_buffer_settings_buffer ON buffer_settings(buffer_id);
    CREATE INDEX IF NOT EXISTS idx_network_settings_network ON network_settings(network_id);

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

    -- Numbered buffers (#1734): the number a user gave a buffer, for /go and
    -- the quick switcher. One buffer per number, one number per buffer.
    CREATE TABLE IF NOT EXISTS buffer_numbers (
      user_id INTEGER NOT NULL,
      buffer_id INTEGER NOT NULL,
      number INTEGER NOT NULL,
      PRIMARY KEY (user_id, number),
      UNIQUE (user_id, buffer_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (buffer_id) REFERENCES buffers(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_buffer_numbers_buffer
      ON buffer_numbers(buffer_id);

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
