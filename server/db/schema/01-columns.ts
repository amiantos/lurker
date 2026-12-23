// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Step 1: the base schema, then the columns and indexes added to it since.

import fs from 'fs';
import db, { dbPath } from './connection.js';
import { ensureColumn, columnExists, backfillFirstAdmin } from './helpers.js';
import { migrate } from './baseSchema.js';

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
// The top of a chain of replies: the root's msgid, set on every reply at insert
// (its parent's root, or — when the parent has none, or isn't one we hold —
// the parent's msgid). The line that started the chain stores nothing; it's
// found by its own msgid. So a whole chain is its root row (idx_messages_msgid)
// plus every row naming it here, and reply_msgid on each links the tree. Read
// by retention (db/retention.ts), which keeps a reply with what it answers.
// (Written for the reply threads panel, removed in 2.9.0.)
ensureColumn('messages', 'reply_root_msgid', 'TEXT');
// A chain's replies in one range: (buffer, root). Partial — replies only.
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

// Never infer a speaker for an existing mark until the user opts in.
ensureColumn('user_relay_bots', 'continuation_bytes', 'INTEGER NOT NULL DEFAULT 0');

// #1335: a second kind of export, chat logs as plain text. `kind` is 'account'
// (the .lurk archive, which every earlier row is) or 'logs'; a user holds one
// job of each. `log_scope` is what a logs job covers ('buffer' | 'network' |
// 'all') and `log_label` names it for the reader ("#lurker on Libera"): a
// name as it was when asked for, never looked up again.
ensureColumn('data_exports', 'kind', "TEXT NOT NULL DEFAULT 'account'");
ensureColumn('data_exports', 'log_scope', 'TEXT');
ensureColumn('data_exports', 'log_label', 'TEXT');
