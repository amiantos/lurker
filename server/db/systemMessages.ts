// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';

// Durable storage for the system buffer (#355). A row with a NULL user_id is
// global, visible to every user.

const MAX_GLOBAL = 200;
const MAX_PER_USER = 500;

export interface SystemMessageRow {
  id: number;
  userId: number | null;
  ts: string;
  level: string;
  scope: string;
  source: string;
  text: string;
  fields: Record<string, unknown> | null;
}

export interface InsertParams {
  userId?: number | null;
  ts: string;
  level: string;
  scope: string;
  source: string;
  text: string;
  fields?: Record<string, unknown> | null;
}

const insertStmt = db.prepare(`
  INSERT INTO system_messages (user_id, ts, level, scope, source, text, fields)
  VALUES (@userId, @ts, @level, @scope, @source, @text, @fields)
`);

const pruneGlobalStmt = db.prepare(`
  DELETE FROM system_messages
   WHERE user_id IS NULL
     AND id NOT IN (
       SELECT id FROM system_messages WHERE user_id IS NULL ORDER BY id DESC LIMIT ?
     )
`);

const prunePerUserStmt = db.prepare(`
  DELETE FROM system_messages
   WHERE user_id = ?
     AND id NOT IN (
       SELECT id FROM system_messages WHERE user_id = ? ORDER BY id DESC LIMIT ?
     )
`);

// DESC under the LIMIT keeps the newest; the client merges by ascending id.
const recentStmt = db.prepare(`
  SELECT * FROM (
    SELECT id, user_id AS userId, ts, level, scope, source, text, fields
      FROM system_messages
     WHERE user_id IS NULL OR user_id = ?
     ORDER BY id DESC
     LIMIT ?
  ) ORDER BY id ASC
`);

// Lines that mark the system buffer unread (#355). 'warn' is excluded: a routine
// network disconnect logs at 'warn' and would light the badge on every blip.
// Must match systemLineNotifies() in wsHub.
const countNotableNewerStmt = db.prepare(`
  SELECT COUNT(*) AS n FROM system_messages
   WHERE id > ?
     AND (user_id IS NULL OR user_id = ?)
     AND (source IN ('admin', 'control-plane') OR level = 'error')
`);

const dropUserStmt = db.prepare(`DELETE FROM system_messages WHERE user_id = ?`);

interface RawRow {
  id: number;
  userId: number | null;
  ts: string;
  level: string;
  scope: string;
  source: string;
  text: string;
  fields: string | null;
}

function hydrate(row: RawRow): SystemMessageRow {
  let fields: Record<string, unknown> | null = null;
  if (row.fields) {
    try {
      const parsed = JSON.parse(row.fields);
      if (parsed && typeof parsed === 'object') fields = parsed as Record<string, unknown>;
    } catch {
      // A malformed blob must not fail the whole snapshot.
      fields = null;
    }
  }
  return { ...row, fields };
}

export function insert(params: InsertParams): SystemMessageRow {
  const userId = params.userId == null ? null : Number(params.userId);
  const info = insertStmt.run({
    userId,
    ts: params.ts,
    level: params.level,
    scope: params.scope,
    source: params.source,
    text: params.text,
    fields: params.fields ? JSON.stringify(params.fields) : null,
  });
  const id = Number(info.lastInsertRowid);
  if (userId == null) {
    pruneGlobalStmt.run(MAX_GLOBAL);
  } else {
    prunePerUserStmt.run(userId, userId, MAX_PER_USER);
  }
  return {
    id,
    userId,
    ts: params.ts,
    level: params.level,
    scope: params.scope,
    source: params.source,
    text: params.text,
    fields: params.fields ?? null,
  };
}

export function recent(userId: number): SystemMessageRow[] {
  const rows = recentStmt.all(Number(userId), MAX_GLOBAL + MAX_PER_USER) as RawRow[];
  return rows.map(hydrate);
}

export function countNotableNewer(userId: number, afterId: number): number {
  const row = countNotableNewerStmt.get(Number(afterId) || 0, Number(userId)) as { n: number };
  return row.n;
}

// Keyset pagination mirroring db/messages.ts, so the system buffer uses the
// same backlog/history delivery as network buffers (#355).
const SYS_COLS = `id, user_id AS userId, ts, level, scope, source, text, fields`;
const listAfterStmt = db.prepare(
  `SELECT ${SYS_COLS} FROM system_messages
    WHERE (user_id IS NULL OR user_id = ?) AND id > ? ORDER BY id ASC LIMIT ?`,
);
const listBeforeStmt = db.prepare(
  `SELECT ${SYS_COLS} FROM system_messages
    WHERE (user_id IS NULL OR user_id = ?) AND id < ? ORDER BY id DESC LIMIT ?`,
);
const listLatestStmt = db.prepare(
  `SELECT ${SYS_COLS} FROM system_messages
    WHERE (user_id IS NULL OR user_id = ?) ORDER BY id DESC LIMIT ?`,
);
const anchorStmt = db.prepare(
  `SELECT ${SYS_COLS} FROM system_messages WHERE id = ? AND (user_id IS NULL OR user_id = ?)`,
);
const hasOlderStmt = db.prepare(
  `SELECT 1 FROM system_messages WHERE (user_id IS NULL OR user_id = ?) AND id < ? LIMIT 1`,
);
const hasNewerStmt = db.prepare(
  `SELECT 1 FROM system_messages WHERE (user_id IS NULL OR user_id = ?) AND id > ? LIMIT 1`,
);

export function listSystemMessages(
  userId: number,
  { before, afterId, limit = 50 }: { before?: number; afterId?: number; limit?: number } = {},
): SystemMessageRow[] {
  const uid = Number(userId);
  // Not a truthy check: afterId 0 is a valid "from the start" cursor.
  if (afterId != null) {
    return (listAfterStmt.all(uid, afterId, limit) as RawRow[]).map(hydrate);
  }
  const rows = (
    before ? listBeforeStmt.all(uid, before, limit) : listLatestStmt.all(uid, limit)
  ) as RawRow[];
  return rows.map(hydrate).reverse();
}

export function hasOlderSystem(userId: number, id: number): boolean {
  return !!hasOlderStmt.get(Number(userId), id);
}
export function hasNewerSystem(userId: number, id: number): boolean {
  return !!hasNewerStmt.get(Number(userId), id);
}

// The anchor lookup re-checks visibility, so a caller cannot read another
// user's private line by id.
export function listSystemMessagesAround(
  userId: number,
  anchorId: number,
  halfLimit = 100,
):
  | { events: SystemMessageRow[]; hasMoreOlder: boolean; hasMoreNewer: boolean }
  | { events: []; hasMoreOlder: false; hasMoreNewer: false; anchorMissing: true } {
  const uid = Number(userId);
  const anchor = anchorStmt.get(anchorId, uid) as RawRow | undefined;
  if (!anchor) return { events: [], hasMoreOlder: false, hasMoreNewer: false, anchorMissing: true };
  const older = listSystemMessages(uid, { before: anchorId, limit: halfLimit });
  const newer = listSystemMessages(uid, { afterId: anchorId, limit: halfLimit });
  const events = [...older, hydrate(anchor), ...newer];
  return {
    events,
    hasMoreOlder: hasOlderSystem(uid, events[0].id),
    hasMoreNewer: hasNewerSystem(uid, events[events.length - 1].id),
  };
}

// Explicit path besides the users FK cascade, so a re-signup under a recycled
// id never inherits stale history.
export function dropUser(userId: number): void {
  dropUserStmt.run(Number(userId));
}

export default {
  insert,
  recent,
  countNotableNewer,
  dropUser,
  listSystemMessages,
  listSystemMessagesAround,
  hasOlderSystem,
  hasNewerSystem,
};
