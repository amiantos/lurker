// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';

export type IgnorePatternKind = 'substr' | 'full' | 'regex';

// irssi-style ignore rule (#301). Every dimension is optional and AND-ed by the
// matcher; isExcept turns the rule into a whitelist entry.
export interface IgnoreRuleRow {
  id: number;
  mask: string | null;
  channels: string[] | null;
  pattern: string | null;
  patternKind: IgnorePatternKind;
  levels: string[];
  isExcept: boolean;
  expiresAt: string | null;
  createdAt: string;
}

export interface IgnoreRuleRowWithNetwork extends IgnoreRuleRow {
  // null = global rule (every network).
  networkId: number | null;
}

export interface IgnoreRuleInput {
  mask: string | null;
  channels: string[] | null;
  pattern: string | null;
  patternKind: IgnorePatternKind;
  levels: string[];
  isExcept: boolean;
  expiresAt: string | null;
}

const addStmt = db.prepare(`
  INSERT INTO ignored_masks
    (user_id, network_id, mask, channels, pattern, pattern_kind, levels, is_except, expires_at)
  VALUES
    (@userId, @networkId, @mask, @channels, @pattern, @patternKind, @levels, @isExcept, @expiresAt)
`);

// Expiry is excluded so a re-add with a new -time refreshes the same rule.
// Levels compare as exact CSV: the caller must canonicalize their order.
const findIdenticalStmt = db.prepare(`
  SELECT id, expires_at AS expiresAt FROM ignored_masks
  WHERE user_id = @userId AND network_id IS @networkId
    AND IFNULL(mask, '') = IFNULL(@mask, '') COLLATE NOCASE
    AND IFNULL(channels, '') = IFNULL(@channels, '')
    AND IFNULL(pattern, '') = IFNULL(@pattern, '')
    AND pattern_kind = @patternKind
    AND levels = @levels
    AND is_except = @isExcept
  LIMIT 1
`);

const updateExpiryStmt = db.prepare(`
  UPDATE ignored_masks SET expires_at = @expiresAt WHERE id = @id
`);

// id is a globally unique PK, so user_id alone guards ownership.
const removeByIdStmt = db.prepare(`
  DELETE FROM ignored_masks
  WHERE user_id = @userId AND id = @id
`);

// Scope is the globals plus @networkId's rules; a NULL @networkId leaves the
// globals only.
const removeByMaskStmt = db.prepare(`
  DELETE FROM ignored_masks
  WHERE user_id = @userId AND mask = @mask COLLATE NOCASE
    AND (network_id IS NULL OR network_id IS @networkId)
`);

const COLS = `id, mask, channels, pattern, pattern_kind AS patternKind, levels,
              is_except AS isExcept, expires_at AS expiresAt, created_at AS createdAt`;

const listForNetworkStmt = db.prepare(`
  SELECT ${COLS}
  FROM ignored_masks
  WHERE user_id = ? AND network_id = ?
  ORDER BY id ASC
`);

const listGlobalStmt = db.prepare(`
  SELECT ${COLS}
  FROM ignored_masks
  WHERE user_id = ? AND network_id IS NULL
  ORDER BY id ASC
`);

const listForScopeStmt = db.prepare(`
  SELECT ${COLS}
  FROM ignored_masks
  WHERE user_id = ? AND (network_id IS NULL OR network_id = ?)
  ORDER BY id ASC
`);

const listAllStmt = db.prepare(`
  SELECT network_id AS networkId, ${COLS}
  FROM ignored_masks
  WHERE user_id = ?
  ORDER BY network_id ASC, id ASC
`);

// expires_at is ISO-8601 (`...THH:MM:SS.sssZ`), which does not compare
// lexicographically with datetime('now'); datetime() normalizes both sides.
const listExpiredStmt = db.prepare(`
  SELECT DISTINCT user_id AS userId, network_id AS networkId
  FROM ignored_masks
  WHERE expires_at IS NOT NULL AND datetime(expires_at) <= datetime('now')
`);

const deleteExpiredStmt = db.prepare(`
  DELETE FROM ignored_masks
  WHERE expires_at IS NOT NULL AND datetime(expires_at) <= datetime('now')
`);

interface RawRuleRow {
  id: number;
  networkId?: number | null;
  mask: string | null;
  channels: string | null;
  pattern: string | null;
  patternKind: string;
  levels: string;
  isExcept: number;
  expiresAt: string | null;
  createdAt: string;
}

function parseList(csv: string | null): string[] {
  if (!csv) return [];
  return csv.split(',').filter(Boolean);
}

function serializeList(list: string[] | null | undefined): string | null {
  if (!list || list.length === 0) return null;
  return list.join(',');
}

function rowToRule(row: RawRuleRow): IgnoreRuleRow {
  return {
    id: row.id,
    mask: row.mask,
    channels: row.channels ? parseList(row.channels) : null,
    pattern: row.pattern,
    patternKind: row.patternKind as IgnorePatternKind,
    levels: parseList(row.levels),
    isExcept: !!row.isExcept,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

function toParams(userId: number, networkId: number | null, rule: IgnoreRuleInput) {
  return {
    userId,
    networkId,
    mask: rule.mask,
    channels: serializeList(rule.channels),
    pattern: rule.pattern,
    patternKind: rule.patternKind,
    levels: rule.levels.join(','),
    isExcept: rule.isExcept ? 1 : 0,
    expiresAt: rule.expiresAt,
  };
}

// An identical rule (ignoring expiry) is not duplicated: its expiry is replaced
// and created is false.
export function addRule({
  userId,
  networkId,
  rule,
}: {
  userId: number;
  networkId: number | null;
  rule: IgnoreRuleInput;
}): { id: number; created: boolean } {
  const params = toParams(userId, networkId, rule);
  const existing = findIdenticalStmt.get(params) as
    | { id: number; expiresAt: string | null }
    | undefined;
  if (existing) {
    if (existing.expiresAt !== params.expiresAt) {
      updateExpiryStmt.run({ id: existing.id, expiresAt: params.expiresAt });
    }
    return { id: existing.id, created: false };
  }
  const result = addStmt.run(params);
  return { id: Number(result.lastInsertRowid), created: true };
}

export function removeRuleById({ userId, id }: { userId: number; id: number }): boolean {
  return removeByIdStmt.run({ userId, id }).changes > 0;
}

export function removeRuleByMask({
  userId,
  networkId,
  mask,
}: {
  userId: number;
  networkId: number | null;
  mask: string;
}): number {
  return removeByMaskStmt.run({ userId, networkId, mask }).changes;
}

/** Network-scoped rules only; excludes globals. */
export function listRules({
  userId,
  networkId,
}: {
  userId: number;
  networkId: number;
}): IgnoreRuleRow[] {
  return (listForNetworkStmt.all(userId, networkId) as RawRuleRow[]).map(rowToRule);
}

export function listGlobalRules(userId: number): IgnoreRuleRow[] {
  return (listGlobalStmt.all(userId) as RawRuleRow[]).map(rowToRule);
}

/** Globals plus the network's rules: the matcher's input. */
export function listScopedRules({
  userId,
  networkId,
}: {
  userId: number;
  networkId: number;
}): IgnoreRuleRow[] {
  return (listForScopeStmt.all(userId, networkId) as RawRuleRow[]).map(rowToRule);
}

export function listAllRulesForUser(userId: number): IgnoreRuleRowWithNetwork[] {
  return (listAllStmt.all(userId) as RawRuleRow[]).map((r) => ({
    ...rowToRule(r),
    networkId: r.networkId ?? null,
  }));
}

// Returns the (user, network) pairs touched, for cache invalidation and fan-out.
const sweep = db.transaction((): { userId: number; networkId: number | null }[] => {
  const affected = listExpiredStmt.all() as { userId: number; networkId: number | null }[];
  if (affected.length) deleteExpiredStmt.run();
  return affected;
});

export function sweepExpired(): { userId: number; networkId: number | null }[] {
  // Nothing expired is the usual tick, and a read should not wait on the write
  // lock a transaction takes.
  if (listExpiredStmt.all().length === 0) return [];
  return sweep();
}
