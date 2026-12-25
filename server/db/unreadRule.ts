// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What counts as unread. The counter (db/unreadCounts.ts), its triggers
// (db/index.ts) and the capped walk (db/messages.ts) all build their SQL here.
// No db import: index.ts reads this while it is still building the schema.

// Types that bump the unread badge in a channel or DM. Membership churn, MOTD
// and away markers are stored but do not.
export const COUNTABLE_TYPES = new Set(['message', 'action', 'notice']);

// The `:server:` buffer also counts `error`: a kill, ban or unrequested
// disconnect should badge the server tab.
export const SERVER_COUNTABLE_TYPES = new Set([...COUNTABLE_TYPES, 'error']);

const sqlList = (types: Set<string>) => `('${[...types].join("','")}')`;
export const COUNTABLE_TYPES_SQL = sqlList(COUNTABLE_TYPES);
export const SERVER_COUNTABLE_TYPES_SQL = sqlList(SERVER_COUNTABLE_TYPES);

export const SERVER_TARGET_PREFIX = ':server:';
export function isServerTarget(target: string): boolean {
  return target.startsWith(SERVER_TARGET_PREFIX);
}

/**
 * `row` is how the statement names the message (`new`, `old`, an alias, or ''
 * for bare columns); `serverBuffer` is an SQL expression true for a `:server:`
 * buffer, which also requires notable = 1: Lurker's own connection-status
 * notices are notable = 0 (#470).
 */
export function countableSql(row: string, serverBuffer: string): string {
  const c = row ? `${row}.` : '';
  return `(${c}from_ignored = 0 AND CASE WHEN ${serverBuffer}
      THEN ${c}type IN ${SERVER_COUNTABLE_TYPES_SQL} AND ${c}notable = 1
      ELSE ${c}type IN ${COUNTABLE_TYPES_SQL} END)`;
}

export const serverBufferSql = (alias: string) =>
  `(substr(${alias ? `${alias}.` : ''}target, 1, ${SERVER_TARGET_PREFIX.length}) = '${SERVER_TARGET_PREFIX}')`;

/** A change to any column the rule reads can move a count. */
export const UNREAD_RULE_COLUMNS = ['buffer_id', 'type', 'from_ignored', 'notable'] as const;
