// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The per-user export/import contract: every table in the live schema is
// declared 'export', 'partial' or 'skip'. exportSchema.test.js fails on any
// table or column not accounted for here.

// Bump only when an older importer cannot read the layout. A new optional
// archive file is not a bump: an older importer opens entries by name and
// never sees it.
export const EXPORT_FORMAT_VERSION = 2;

// encryptedColumns are secrets encrypted at rest when LURKER_SECRET_KEY is set:
// the export decrypts them, the import re-encrypts them, and db/secretBackfill.ts
// wraps leftover plaintext. On a 'skip' table they feed only the backfill.
//
// This module must not import the db singleton: the export builder loads it in
// a worker thread.

// FTS5 shadow tables (messages_fts_data, _idx, ...); the schema test filters
// them out by this prefix.
export const FTS_SHADOW_PREFIXES: string[] = ['messages_fts_'];

const USERS_SKIPPED_COLUMNS: Record<string, string> = Object.freeze({
  id: 'autoincrement, remapped to the importing user',
  password_hash: 'new instance issues its own credentials',
  role: 'first-user-becomes-admin rule on the target side reassigns roles',
  last_seen_at: 'tracked locally by each instance',
  created_at: 'tracked locally by each instance',
  is_paused: 'account access state, owned by the local instance / control plane',
  ident: 'admin-assigned identd name; the importing instance’s admin owns who is called what',
  restrictions: 'per-account limits, owned by the local instance / control plane like is_paused',
});

// scope: 'user_id' filters on user_id, 'via_network' on the user's networks,
//   'via_rules' on the user's highlight rules, 'identity' is the users row.
// rekeyOnImport: exported tables reference this pk, so the importer builds an
//   old-to-new id map for it.
// fkRekey: columns rewritten through the referenced table's map, so referenced
//   tables are inserted first.
// section: the archive file. 'data' is data.json, 'messages' is the streamed
//   messages.ndjson, anything else is <section>.json. Only a with-history
//   export writes a section other than data.

const DRAFT_REPLY_SKIPPED = {
  reply_message_id: 'names a messages.id, which a data-only restore lacks and a full one rekeys',
  reply_addressed: 'only means anything with reply_message_id',
};

const UNREAD_COUNT_SKIPPED =
  'derived: the stored unread count (#1436) is relative to message ids, which an ' +
  'import renumbers; an imported buffer is counted again when it is first read';

export const EXPORT_TABLES = Object.freeze({
  users: {
    mode: 'partial',
    scope: 'identity',
    section: 'data',
    columns: ['username'],
    skippedColumns: USERS_SKIPPED_COLUMNS,
    description:
      'Carries only the username so the manifest is human-readable. ' +
      'On import the row is mapped to whoever is logged in on the target instance.',
  },

  networks: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    pk: 'id',
    rekeyOnImport: true,
    fkRekey: { user_id: 'users' },
    // connect_commands routinely carries NickServ and oper passwords.
    // client_cert is public but stays with client_key (#459) so the pair shares
    // one storage regime.
    encryptedColumns: [
      'server_password',
      'sasl_account',
      'sasl_password',
      'connect_commands',
      'client_cert',
      'client_key',
      'proxy_password',
    ],
    columns: [
      'id',
      'user_id',
      'name',
      'host',
      'port',
      'tls',
      'trusted_certificates',
      'nick',
      'username',
      'realname',
      'server_password',
      'autoconnect',
      'created_at',
      'sasl_account',
      'sasl_password',
      'connect_commands',
      'client_cert',
      'client_key',
      'position',
      // Without the proxy columns a restored proxied network would connect
      // directly (#303).
      'proxy_enabled',
      'proxy_type',
      'proxy_host',
      'proxy_port',
      'proxy_username',
      'proxy_password',
      // casemapping is exported so registry folds don't churn and case-twins
      // don't merge on the first reconnect after a restore (#707).
      'casemapping',
      'user_modes',
      'flood_protection',
      'user_disconnected',
      'collapsed',
      'hide_muted',
    ],
  },

  // network_id is NULL for app-scoped rows. It is not fkRekeyNullable: that
  // would turn an orphaned network buffer into an app-scoped one.
  buffers: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    pk: 'id',
    rekeyOnImport: true,
    // Sentinel rows (:system:, :server:<id>) are install-local; the target mints
    // its own. A row a merge is still draining (#1307) is skipped too: its
    // messages land in the survivor by name.
    rowWhere: "target NOT LIKE ':%' AND merged_into IS NULL",
    fkRekey: { user_id: 'users', network_id: 'networks' },
    skippedColumns: {
      merged_into:
        'install-local: set only on a row whose messages a merge is still moving ' +
        '(bufferMergeDrain.ts), and such rows are not exported',
      unread_after_id: UNREAD_COUNT_SKIPPED,
      unread_count: UNREAD_COUNT_SKIPPED,
      unread_fill_id: UNREAD_COUNT_SKIPPED,
    },
    encryptedColumns: ['key'],
    columns: [
      'id',
      'user_id',
      'network_id',
      'target',
      'target_folded',
      'kind',
      'state',
      'autojoin',
      'key',
      'created_at',
      'closed_at',
    ],
  },

  messages: {
    mode: 'export',
    scope: 'via_network',
    section: 'messages',
    pk: 'id',
    rekeyOnImport: true,
    fkRekey: {
      network_id: 'networks',
      matched_rule_id: 'highlight_rules',
    },
    skippedColumns: {
      buffer_id:
        'install-local buffers(id) reference; the importer re-resolves it from ' +
        '(network_id, target) against the target install’s registry at insert time',
    },
    columns: [
      'id',
      'network_id',
      'target',
      'time',
      'type',
      'nick',
      'text',
      'kind',
      'self',
      'extra',
      'userhost',
      'matched_rule_id',
      'alt',
      'from_ignored',
      'mirrored',
      'notable',
      'msgid',
      'reply_msgid',
      'reply_to_self',
      'reply_root_msgid',
      'redacted_at',
      'redacted_by',
      'redact_reason',
      'redacted_text',
    ],
  },

  buffer_reads: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    // Imported after messages.ndjson: the importer defers any table whose fkRekey
    // targets 'messages'. A settings-only import drops these rows.
    fkRekey: {
      user_id: 'users',
      buffer_id: 'buffers',
      last_read_message_id: 'messages',
      cleared_before_message_id: 'messages',
    },
    // An unresolvable /clear marker becomes NULL rather than dropping the row and
    // its read pointer.
    fkRekeyNullable: ['cleared_before_message_id'],
    columns: [
      'user_id',
      'buffer_id',
      'last_read_message_id',
      'updated_at',
      'cleared_before_message_id',
      'cleared_at',
    ],
  },

  // An older archive's user_away_state is ignored on import (#994).
  network_away_state: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', network_id: 'networks' },
    columns: [
      'network_id',
      'user_id',
      'away_datetime',
      'back_datetime',
      'away_message',
      'auto_set',
    ],
  },

  // A null value is a saved unset (#1189).
  network_metadata: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', network_id: 'networks' },
    columns: ['network_id', 'user_id', 'key', 'value', 'updated_at'],
  },

  user_settings: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users' },
    columns: ['user_id', 'key', 'value', 'updated_at'],
  },

  // A value on a server console or the system buffer does not travel: those
  // buffers are not exported, so the importer drops the row.
  network_settings: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', network_id: 'networks' },
    columns: ['user_id', 'network_id', 'key', 'value', 'updated_at'],
  },

  buffer_settings: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', buffer_id: 'buffers' },
    columns: ['user_id', 'buffer_id', 'key', 'value', 'updated_at'],
  },

  highlight_rules: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    pk: 'id',
    rekeyOnImport: true,
    fkRekey: { user_id: 'users' },
    columns: [
      'id',
      'user_id',
      'pattern',
      'mask',
      'channels',
      'kind',
      'case_sensitive',
      'enabled',
      'auto_managed',
      'created_at',
    ],
  },

  highlight_rule_networks: {
    mode: 'export',
    scope: 'via_rules',
    section: 'data',
    fkRekey: { rule_id: 'highlight_rules', network_id: 'networks' },
    columns: ['rule_id', 'network_id'],
  },

  input_history: {
    mode: 'partial',
    scope: 'user_id',
    section: 'data',
    pk: 'id',
    fkRekey: { user_id: 'users', buffer_id: 'buffers' },
    columns: ['id', 'user_id', 'buffer_id', 'text', 'created_at'],
    skippedColumns: DRAFT_REPLY_SKIPPED,
  },

  upload_history: {
    // synced_to_cp and removed are INTEGER NOT NULL: left out of the INSERT they
    // take the DB default, so older archives still import.
    mode: 'partial',
    scope: 'user_id',
    section: 'data',
    pk: 'id',
    rekeyOnImport: true,
    fkRekey: { user_id: 'users', uploader_config_id: 'uploader_config' },
    // Nullable: rows uploaded through an instance uploader have no map entry
    // (#514), and an unmapped non-nullable FK drops the row.
    fkRekeyNullable: ['uploader_config_id'],
    // The BLOB ships as thumbnails/<id>.<ext> in the zip, ext sniffed from the
    // bytes (webp or jpg); data.json carries a hasThumbnail boolean.
    blobColumns: ['thumbnail'],
    columns: [
      'id',
      'user_id',
      'provider',
      'url',
      'filename',
      'mime',
      'byte_size',
      'width',
      'height',
      'thumbnail',
      'thumbnail_url',
      'uploader_config_id',
      'created_at',
      // Nullable, so an older archive without it imports as not starred.
      'favorited_at',
    ],
    skippedColumns: {
      synced_to_cp: 'operational: cell↔control-plane moderation-sync bookkeeping, not portable',
      removed: 'instance/CP-owned moderation state; a fresh instance starts it at the default 0',
      poster_tried_at:
        'instance-local: whether THIS instance’s previews decoder was asked for a poster. The ' +
        'thumbnail it made is carried; a row without one is asked about again on the target',
      ref:
        'driver-local delete handle (object/disk key). Deliberately NOT carried: the bytes it names ' +
        'live on the SOURCE instance’s disk/bucket, so a reap driven by it on the target would be ' +
        'either a no-op or, worse, aimed at someone else’s object with the same key (#514)',
    },
  },

  pinned_buffers: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', buffer_id: 'buffers', network_id: 'networks' },
    columns: ['user_id', 'buffer_id', 'network_id', 'position', 'created_at'],
  },

  favorite_buffers: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', buffer_id: 'buffers' },
    columns: ['user_id', 'buffer_id', 'position', 'created_at'],
  },

  buffer_categories: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    pk: 'id',
    rekeyOnImport: true,
    fkRekey: { user_id: 'users' },
    columns: ['id', 'user_id', 'name', 'position', 'collapsed', 'created_at'],
  },

  category_buffers: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', buffer_id: 'buffers', category_id: 'buffer_categories' },
    columns: ['user_id', 'buffer_id', 'category_id', 'position'],
  },

  // A number on a server console or the system buffer does not travel: those
  // buffers are not exported, so the importer drops the row.
  buffer_numbers: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', buffer_id: 'buffers' },
    columns: ['user_id', 'buffer_id', 'number'],
  },

  reaction_use: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users' },
    columns: ['user_id', 'value', 'uses', 'used_at'],
  },

  sidebar_sections: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users' },
    columns: ['user_id', 'section', 'collapsed'],
  },

  nicklist_collapsed: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', buffer_id: 'buffers' },
    columns: ['user_id', 'buffer_id', 'collapsed'],
  },

  channel_notify_settings: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', buffer_id: 'buffers' },
    columns: ['user_id', 'buffer_id', 'notify_always', 'updated_at'],
  },

  buffer_retention: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', buffer_id: 'buffers' },
    columns: ['user_id', 'buffer_id', 'max_lines', 'updated_at'],
  },

  user_drafts: {
    mode: 'partial',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', buffer_id: 'buffers' },
    columns: ['user_id', 'buffer_id', 'body', 'updated_at'],
    skippedColumns: DRAFT_REPLY_SKIPPED,
  },

  ignored_masks: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    pk: 'id',
    fkRekey: { user_id: 'users', network_id: 'networks' },
    columns: [
      'id',
      'user_id',
      'network_id',
      'mask',
      'channels',
      'pattern',
      'pattern_kind',
      'levels',
      'is_except',
      'expires_at',
      'created_at',
    ],
  },

  user_nick_notes: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', network_id: 'networks' },
    columns: ['user_id', 'network_id', 'nick', 'note', 'updated_at'],
  },

  user_nick_metadata: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', network_id: 'networks' },
    columns: ['user_id', 'network_id', 'nick', 'key', 'value', 'updated_at'],
  },

  user_aliases: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users' },
    columns: ['user_id', 'name', 'body', 'updated_at'],
  },

  user_relay_bots: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    fkRekey: { user_id: 'users', network_id: 'networks' },
    columns: ['user_id', 'network_id', 'nick', 'pattern', 'source', 'created_at'],
  },

  user_bookmarks: {
    mode: 'export',
    scope: 'user_id',
    section: 'bookmarks',
    fkRekey: { user_id: 'users', message_id: 'messages' },
    columns: ['user_id', 'message_id', 'created_at'],
  },

  // look.theme.* user_settings values reference these ids as decimal strings;
  // the importer rewrites them through this table's id map and drops a pointer
  // to a theme missing from the archive. A built-in id travels as-is.
  user_themes: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    pk: 'id',
    rekeyOnImport: true,
    fkRekey: { user_id: 'users' },
    columns: ['id', 'user_id', 'name', 'values_json', 'created_at', 'updated_at'],
  },

  // Avatar tile sets (#607). look.avatars.set in user_settings points at the id,
  // so it is rekeyed on import.
  avatar_sets: {
    mode: 'export',
    scope: 'user_id',
    section: 'data',
    pk: 'id',
    rekeyOnImport: true,
    fkRekey: { user_id: 'users' },
    columns: ['id', 'user_id', 'name', 'count', 'bytes', 'created_at'],
  },
  avatar_set_tiles: {
    mode: 'skip',
    reason:
      'the tiles of avatar_sets, blobs; carried as avatar_sets/<id>/<nnn>.webp zip entries by ' +
      'exportService and re-ingested through avatarSetsService on import, not as rows',
  },

  // A user's own uploaders (#514). secrets_enc is not in encryptedColumns: that
  // would make the exporter decrypt it into data.json.
  // scope is NOT NULL with no default, so it is carried; it is always 'user'.
  uploader_config: {
    mode: 'partial',
    scope: 'owned_uploaders',
    section: 'data',
    pk: 'id',
    // upload_history.uploader_config_id and the uploads.uploader_id setting are
    // rewritten through this id map on import.
    rekeyOnImport: true,
    fkRekey: { owner_user_id: 'users' },
    columns: ['id', 'scope', 'owner_user_id', 'driver', 'label', 'config_json', 'created_at'],
    skippedColumns: {
      secrets_enc:
        'credentials sealed with the source instance key: undecryptable on the target when keyed, ' +
        'and plaintext-in-the-zip when not. Re-entered by the user after import (#514)',
      enabled: 'local state; a restored uploader starts enabled (DDL default 1)',
      offered_to_users:
        'instance policy, not user data; DDL default 0 keeps an imported row personal',
      locked: 'instance policy (the hosted operator-managed row); DDL default 0',
      is_default:
        'instance policy; DDL default 0 so an import can never seize the instance default',
      updated_at: 'tracked locally by each instance',
    },
  },

  // Reactions (#992) reference messages(id), so they travel only with message
  // history, in reactions.json; one whose line was not imported is dropped.
  // Chips and the activity feed order by id, hence orderBy. nick_folded is
  // recomputed on import.
  message_reactions: {
    mode: 'export',
    scope: 'via_network',
    section: 'reactions',
    rowWhere: 'removed_at IS NULL',
    orderBy: 'id',
    insertOrIgnore: true,
    fkRekey: { message_id: 'messages', network_id: 'networks' },
    columns: [
      'message_id',
      'network_id',
      'nick',
      'nick_folded',
      'value',
      'self',
      'to_self',
      'time',
      'userhost',
    ],
    skippedColumns: {
      id:
        'local autoincrement; nothing exported references it (the activity feed pages on it, ' +
        'and a fresh sequence pages the same way)',
      removed_at:
        'only standing reactions are exported (rowWhere), so it is always NULL; tombstones ' +
        '(#1009) stay behind, as an older importer would restore them as standing',
    },
  },

  instance_settings: {
    mode: 'skip',
    reason: 'instance-level operational settings (e.g. uploads.allow_user_defined), not user data',
  },

  instance_network: {
    mode: 'skip',
    reason:
      'the networks THIS instance recommends (#298) — admin config, not user data. A user’s own ' +
      'networks live in `networks` and export normally; the presets belong to whichever instance ' +
      'they are imported into, which may recommend something else entirely',
  },

  sessions: {
    mode: 'skip',
    reason: 'cookie-based session tokens; new instance issues its own',
  },

  user_metadata_cache: {
    mode: 'skip',
    reason:
      'the last IRCv3 metadata heard for other nicks on a network (#1246) — other people’s ' +
      'avatars and display names, refilled by the network on the next connect, not user data',
  },

  link_previews: {
    mode: 'skip',
    reason:
      'a URL-keyed cache of publicly-fetched page metadata — derived data about other ' +
      'people’s web pages, not the user’s. Exporting it would leak which links the user ' +
      'has seen without adding anything they could not refetch',
  },

  preview_cache: {
    mode: 'skip',
    reason:
      'the index for the preview BYTE cache — url hashes, sizes and content types for ' +
      'files held on disk or in a bucket. Derived from link_previews, which is skipped ' +
      'for the same reason, and useless on a target instance whose cache directory or ' +
      'bucket does not contain the objects it names',
  },

  webauthn_credentials: {
    mode: 'skip',
    reason:
      'WebAuthn credentials are bound to the source instance origin (RP ID); ' +
      'user must re-register passkeys on the target instance',
  },

  push_subscriptions: {
    mode: 'skip',
    reason:
      'web-push endpoints + VAPID keys are per-server; user re-subscribes per device on the target',
  },

  push_log: {
    mode: 'skip',
    reason:
      'a week of push diagnostics (#1272) about devices and gates on THIS server; ' +
      'meaningless on another, and gone in seven days anyway',
  },

  engine_marks: {
    mode: 'skip',
    reason:
      'where THIS instance stands in the engine-held socket’s line numbering (#1068); ' +
      'another instance speaks to another engine, whose sockets and seqs these never name',
  },

  invite_tokens: {
    mode: 'skip',
    reason: 'admin/instance-scoped invitation state, not user data',
  },

  account_recovery_tokens: {
    mode: 'skip',
    reason:
      'a live credential for one account on THIS instance — carrying it to another would ' +
      'hand the archive holder a way in, and it is stored hashed so it could not be redeemed ' +
      'anywhere anyway',
  },

  api_tokens: {
    mode: 'skip',
    reason:
      'bearer-token credentials bound to this instance; user re-issues tokens on the target instance',
  },

  oauth_apps: {
    mode: 'skip',
    reason:
      'third-party app registrations with this instance; an app registers itself with the target instance',
  },

  oauth_codes: {
    mode: 'skip',
    reason: 'one-time authorization codes that expire within minutes; nothing to carry over',
  },

  oauth_tokens: {
    mode: 'skip',
    reason:
      'hashed access tokens for apps authorized on this instance; the user authorizes each app again on the target',
  },

  peer_presence_state: {
    mode: 'skip',
    reason: 'transient cache; rebuilt by IRC events on next connect',
  },

  chanlist_channels: {
    mode: 'skip',
    reason: 'transient /LIST result cache; rebuilt on next refresh',
  },

  chanlist_meta: {
    mode: 'skip',
    reason: 'transient /LIST result cache; rebuilt on next refresh',
  },

  messages_fts: {
    mode: 'skip',
    reason: 'FTS5 virtual table; rebuilt automatically by the AFTER INSERT trigger on messages',
  },

  app_meta: {
    mode: 'skip',
    reason: 'instance-level metadata (schema_version, etc.), not user data',
  },

  data_exports: {
    mode: 'skip',
    reason:
      'per-user export job + artifact bookkeeping (status/progress/file path/TTL); ' +
      'instance-local operational state, not portable user data',
  },

  system_messages: {
    mode: 'skip',
    reason:
      'system-buffer log (server lifecycle events + global notices); ' +
      'transient operational state rebuilt by the live instance, not portable user data',
  },

  dcc_transfers: {
    mode: 'skip',
    reason:
      'DCC download-manager state (transfer lifecycle + instance-local destination paths ' +
      'and received-byte progress); operational, not portable — the received files live on ' +
      "the cell's disk (not in the export) and an in-flight transfer can't resume elsewhere",
  },

  upload_sessions: {
    mode: 'skip',
    reason:
      'chunked uploads in progress (#650); a staging file on this instance and its ' +
      'offset, abandoned after a day — nothing to carry anywhere else',
  },

  dcc_files: {
    mode: 'skip',
    reason:
      'the DCC files an account keeps (#1133); like dcc_transfers, rows about files on ' +
      "this instance's disk, which the export does not carry",
  },

  dcc_storage_limits: {
    mode: 'skip',
    reason:
      'admin-set per-user DCC storage limit (#1125); instance/operator-owned, like the ' +
      "capability grants, and set again by the target instance's admin",
  },

  user_capabilities: {
    mode: 'skip',
    reason:
      'admin-granted per-user capability grants (e.g. DCC); instance/operator-owned account ' +
      "state reassigned by the target instance's admin, not portable user data",
  },

  // encryptedColumns is declared so the boot backfill (secretBackfill.ts)
  // re-seals plaintext left from a keyless window. mode 'skip' keeps it out of
  // the export, which decrypts what it carries.
  fish_keys: {
    mode: 'skip',
    encryptedColumns: ['key_enc'],
    reason: 'FiSH keys; cryptographic secrets, shown to their owner with /showkey',
  },
});

export const ENCRYPTED_NETWORK_COLUMNS: readonly string[] = EXPORT_TABLES.networks.encryptedColumns;

// Includes skipped tables. Drives the boot backfill (secretBackfill.ts).
export function encryptedColumnsByTable(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [table, def] of Object.entries(EXPORT_TABLES)) {
    const cols = (def as { encryptedColumns?: readonly string[] }).encryptedColumns;
    if (cols && cols.length > 0) out[table] = [...cols];
  }
  return out;
}

// Each table must come after every table it references in fkRekey. Unlisted
// tables are inserted in EXPORT_TABLES order.
export const IMPORT_ORDER = Object.freeze([
  'networks',
  'buffers',
  'highlight_rules',
  'highlight_rule_networks',
  // Before user_settings, whose uploads.uploader_id is rewritten through its id
  // map, and before upload_history, which rekeys against it.
  'uploader_config',
  // Before user_settings: look.theme.* pointers are rewritten through its id map.
  'user_themes',
  // Likewise look.avatars.set (#607).
  'avatar_sets',
  'user_settings',
  'network_settings',
  'buffer_settings',
  'ignored_masks',
  'user_nick_notes',
  'user_nick_metadata',
  'user_relay_bots',
  'user_aliases',
  'pinned_buffers',
  'favorite_buffers',
  'buffer_categories',
  'category_buffers',
  'buffer_numbers',
  'reaction_use',
  'sidebar_sections',
  'nicklist_collapsed',
  'channel_notify_settings',
  'buffer_retention',
  'user_drafts',
  'network_away_state',
  'network_metadata',
  'input_history',
  'upload_history',
  'messages',
  'user_bookmarks',
  'message_reactions',
  'buffer_reads',
]);

export function listExportedTables(): string[] {
  return Object.entries(EXPORT_TABLES)
    .filter(([, def]) => def.mode === 'export' || def.mode === 'partial')
    .map(([name]) => name);
}

export function listSkippedTables(): string[] {
  return Object.entries(EXPORT_TABLES)
    .filter(([, def]) => def.mode === 'skip')
    .map(([name]) => name);
}

// Tables that travel in their own <section>.json with message history: every
// section but data and messages.
export function historyFileTables(): [string, { section?: string; mode: string }][] {
  return Object.entries(EXPORT_TABLES as Record<string, { section?: string; mode: string }>).filter(
    ([, d]) =>
      (d.mode === 'export' || d.mode === 'partial') &&
      !!d.section &&
      d.section !== 'data' &&
      d.section !== 'messages',
  );
}
