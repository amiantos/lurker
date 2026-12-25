// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// One row per push attempt per user (#1272). A suppressed row names the gate that
// stopped the push; the rest are one row per device with the push service's answer.
// Never holds the message text: the admin view shows every user's rows.

import db from './index.js';
import type { Statement } from 'better-sqlite3';

export const PUSH_LOG_DAYS = 7;

// Prepared once: a write per held highlight sits on the WS fan-out path.
const stmts: Record<string, Statement> = {};
function stmt(key: string, sql: string): Statement {
  return (stmts[key] ??= db.prepare(sql));
}

export type PushLogOutcome = 'sent' | 'failed' | 'suppressed';

/**
 * The maybePush gates in the order they are checked, then deliver()'s own. The
 * client maps each to copy, so a new reason fails its typecheck until it has some.
 */
export type PushSuppressedReason =
  | 'visible_client'
  | 'kind_disabled'
  | 'not_favorite'
  | 'manual_away'
  | 'quiet_hours'
  | 'oversize'
  | 'relay_off'
  | 'unconfigured';

export interface PushLogRow {
  id: number;
  user_id: number;
  at: string;
  kind: string;
  network_id: number | null;
  network_name: string | null;
  target: string | null;
  nick: string | null;
  message_id: number | null;
  outcome: PushLogOutcome;
  /** The gate for a suppressed row; the sender's one-line diagnostic for a failed one. */
  reason: string | null;
  transport: string | null;
  /** The endpoint host for Web Push, a token prefix for native (pushService.describeSub). */
  device: string | null;
  /** The push service's HTTP status. */
  status: number | null;
}

/** The same for every row an attempt writes. */
export interface PushLogSubject {
  kind: string;
  networkId?: number | null;
  networkName?: string | null;
  target?: string | null;
  nick?: string | null;
  messageId?: number | null;
}

export interface PushLogEntry extends PushLogSubject {
  outcome: PushLogOutcome;
  reason?: string | null;
  transport?: string | null;
  device?: string | null;
  status?: number | null;
}

export function recordPushLog(userId: number, entry: PushLogEntry, at = new Date()): void {
  stmt(
    'insert',
    `INSERT INTO push_log (user_id, at, kind, network_id, network_name, target, nick, message_id,
                           outcome, reason, transport, device, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    userId,
    at.toISOString(),
    entry.kind,
    entry.networkId ?? null,
    entry.networkName ?? null,
    entry.target ?? null,
    entry.nick ?? null,
    entry.messageId ?? null,
    entry.outcome,
    entry.reason ?? null,
    entry.transport ?? null,
    entry.device ?? null,
    entry.status ?? null,
  );
}

/** `before` is a keyset cursor: the smallest id the caller has. Ids rise with time. */
export function listPushLogForUser(
  userId: number,
  limit: number,
  before: number | null = null,
): PushLogRow[] {
  return stmt(
    'forUser',
    `SELECT * FROM push_log WHERE user_id = ? AND (? IS NULL OR id < ?)
     ORDER BY id DESC LIMIT ?`,
  ).all(userId, before, before, limit) as PushLogRow[];
}

/** A null `userId` lists every user's rows (admin). */
export function listPushLog(
  limit: number,
  userId: number | null = null,
  before: number | null = null,
): (PushLogRow & { username: string | null })[] {
  return stmt(
    'all',
    `SELECT l.*, u.username FROM push_log l LEFT JOIN users u ON u.id = l.user_id
     WHERE (? IS NULL OR l.user_id = ?) AND (? IS NULL OR l.id < ?)
     ORDER BY l.id DESC LIMIT ?`,
  ).all(userId, userId, before, before, limit) as (PushLogRow & { username: string | null })[];
}

export function prunePushLog(now = new Date()): number {
  const cutoff = new Date(now.getTime() - PUSH_LOG_DAYS * 24 * 60 * 60 * 1000).toISOString();
  return stmt('prune', 'DELETE FROM push_log WHERE at < ?').run(cutoff).changes;
}
