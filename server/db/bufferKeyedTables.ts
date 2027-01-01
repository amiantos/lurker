// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Registry of buffer-scoped tables and where each stands in the name→buffer_id
// normalization (#695). The companion test checks it against the live schema.
//
// status:
//   - 'buffer_id'    — keyed by a buffer_id FK to buffers(id).
//   - 'pending'      — still name-keyed.
//   - 'glob-list'    — a CSV of channel globs that may span networks; a pattern
//                      cannot reference a buffer_id. A literal entry is
//                      rewritten on rename or merge (#719, ruleScopeRename.ts).
//   - 'wire-context' — keyed by a name on the wire that needs no buffer row
//                      (fish_keys). Never grows a buffer_id; follows a rename
//                      through fishManager.rename.

export type BufferTableStatus = 'buffer_id' | 'pending' | 'glob-list' | 'wire-context';

export interface BufferScopedTable {
  table: string;
  status: BufferTableStatus;
  /**
   * The target-shaped text column: the key for 'pending', the pattern for
   * 'glob-list', and on 'buffer_id' tables present only as a `tombstone`.
   */
  targetColumn?: string;
  /**
   * `targetColumn` is a write-only log of the target at insert time, never a
   * key. messages.target: dropping it would rewrite the whole table.
   */
  tombstone?: boolean;
  /** Values of targetColumn that are sentinels, not buffer names. */
  excludeValues?: readonly string[];
  /** targetColumn is declared COLLATE NOCASE (cross-checked against DDL). */
  caseInsensitive?: boolean;
  /** Immutable scope columns that stay denormalized alongside the key. */
  scope: readonly string[];
  note: string;
}

export const BUFFER_SCOPED_TABLES: readonly BufferScopedTable[] = [
  {
    table: 'messages',
    status: 'buffer_id',
    targetColumn: 'target',
    tombstone: true,
    scope: ['network_id'],
    note: 'chat history — by far the largest; buffer_id backfilled at v17',
  },
  {
    table: 'buffer_reads',
    status: 'buffer_id',
    scope: ['user_id'],
    note: 'read pointer + /clear marker; PK (user_id, buffer_id) since v18',
  },
  {
    table: 'input_history',
    status: 'buffer_id',
    scope: ['user_id'],
    note: 'up-arrow input recall; buffer_id-keyed since v18',
  },
  {
    table: 'pinned_buffers',
    status: 'buffer_id',
    scope: ['user_id', 'network_id'],
    note: 'sidebar pins; network_id kept — position density is per (user, network)',
  },
  {
    table: 'favorite_buffers',
    status: 'buffer_id',
    scope: ['user_id'],
    note: 'buffer favorites (Friends/Contacts replacement); one global per-user order, born id-keyed at v19',
  },
  {
    table: 'category_buffers',
    status: 'buffer_id',
    scope: ['user_id'],
    note: 'which custom category a buffer is in (#1531); one per buffer, born id-keyed',
  },
  {
    table: 'buffer_numbers',
    status: 'buffer_id',
    scope: ['user_id'],
    note: 'the number a user gave a buffer (#1734); born id-keyed',
  },
  {
    table: 'nicklist_collapsed',
    status: 'buffer_id',
    scope: ['user_id'],
    note: 'per-channel nicklist toggle; buffer_id-keyed since v18',
  },
  {
    table: 'channel_notify_settings',
    status: 'buffer_id',
    scope: ['user_id'],
    note: "notify_always; the dead 'muted' column died in the v18 rebuild",
  },
  {
    table: 'buffer_settings',
    status: 'buffer_id',
    scope: ['user_id'],
    note: 'a setting set for one buffer (#1768); born id-keyed',
  },
  {
    table: 'user_drafts',
    status: 'buffer_id',
    scope: ['user_id'],
    note: 'half-typed composer input; buffer_id-keyed since v18',
  },
  {
    table: 'buffer_retention',
    status: 'buffer_id',
    scope: ['user_id'],
    note: 'per-buffer retention line-cap override; born buffer_id-keyed',
  },
  {
    table: 'fish_keys',
    status: 'wire-context',
    targetColumn: 'target',
    scope: ['user_id', 'network_id'],
    note: 'FiSH keys, by the name on the wire: a nick needs no buffer to have one',
  },
  {
    table: 'highlight_rules',
    status: 'glob-list',
    targetColumn: 'channels',
    scope: ['user_id'],
    note: 'CSV of channel globs, may span networks — never id-keyed; literal entries follow a rename (#719)',
  },
  {
    table: 'ignored_masks',
    status: 'glob-list',
    targetColumn: 'channels',
    scope: ['user_id', 'network_id'],
    note: 'CSV of channel globs — never id-keyed; literal entries follow a rename (#719)',
  },
];

export const PENDING_BUFFER_TABLES: readonly BufferScopedTable[] = BUFFER_SCOPED_TABLES.filter(
  (t) => t.status === 'pending',
);

/**
 * Column names that mean "a buffer target" for drift detection. A heuristic:
 * a buffer-scoped table that must carry a name calls the column `target` so
 * the drift test sees it.
 */
export const BUFFER_TARGET_COLUMN_NAMES: readonly string[] = [
  'target',
  'channel',
  'channels',
  'scope',
];

/** Tables with a column named like a buffer target that isn't one. */
export const NON_BUFFER_TARGET_TABLES: readonly string[] = [
  'api_tokens', // scope = permission scope
  'system_messages', // scope = message origin ('lurker')
  'uploader_config', // scope = 'instance' | 'user'
  'buffers', // target/target_folded are the name itself
  'push_log', // diagnostics (#1272): target is what a push was about, never resolved back
];

/**
 * Nick-keyed per-user state. For a DM the nick and the buffer coincide, so a
 * peer's nick change moves the buffer and leaves these under the old nick.
 * Not in the registry: whether they follow a nick change is a product decision.
 */
export const NICK_KEYED_TABLES: readonly string[] = [
  'user_nick_notes',
  'user_nick_metadata', // stays with the nick, as a note does (#1449); a channel's name moves (#1698)
  'user_relay_bots',
  'peer_presence_state',
  'dcc_transfers',
  'user_metadata_cache', // a rename copies the record (#1246): the old nick's lines keep theirs
];

export function bufferScopedTable(table: string): BufferScopedTable | undefined {
  return BUFFER_SCOPED_TABLES.find((t) => t.table === table);
}
