// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { parseChannelList } from '../../shared/channels.js';

interface HighlightRuleRow {
  id: number;
  user_id: number;
  pattern: string | null;
  mask: string | null;
  channels: string | null;
  kind: string;
  case_sensitive: number;
  enabled: number;
  auto_managed: number;
  created_at: string;
}

/** `networkIds` is empty for a global rule. */
export interface HighlightRule {
  id: number;
  user_id: number;
  pattern: string | null;
  mask: string | null;
  channels: string[] | null;
  kind: string;
  case_sensitive: boolean;
  enabled: boolean;
  auto_managed: boolean;
  created_at: string;
  networkIds: number[];
}

export interface RuleFields {
  pattern?: string | null;
  mask?: string | null;
  channels?: string[] | null;
  kind?: string;
  case_sensitive?: boolean;
  enabled?: boolean;
  /** null = global. */
  networkId?: number | null;
}

function splitChannels(csv: string | null): string[] | null {
  if (!csv) return null;
  const parts = parseChannelList(csv);
  return parts.length ? parts : null;
}

function joinChannels(channels: string[] | null | undefined): string | null {
  if (!channels || channels.length === 0) return null;
  const parts = channels.map((c) => c.trim()).filter(Boolean);
  return parts.length ? parts.join(',') : null;
}

function networkIdsFor(ruleIds: number[]): Map<number, number[]> {
  const map = new Map<number, number[]>();
  if (ruleIds.length === 0) return map;
  const placeholders = ruleIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT rule_id, network_id FROM highlight_rule_networks WHERE rule_id IN (${placeholders})`,
    )
    .all(...ruleIds) as { rule_id: number; network_id: number }[];
  for (const r of rows) {
    const list = map.get(r.rule_id);
    if (list) list.push(r.network_id);
    else map.set(r.rule_id, [r.network_id]);
  }
  return map;
}

function rowsToRules(rows: HighlightRuleRow[]): HighlightRule[] {
  const nets = networkIdsFor(rows.map((r) => r.id));
  return rows.map((row) => ({
    id: row.id,
    user_id: row.user_id,
    pattern: row.pattern,
    mask: row.mask,
    channels: splitChannels(row.channels),
    kind: row.kind,
    case_sensitive: !!row.case_sensitive,
    enabled: !!row.enabled,
    auto_managed: !!row.auto_managed,
    created_at: row.created_at,
    networkIds: nets.get(row.id) ?? [],
  }));
}

function rowToRule(row: HighlightRuleRow | undefined): HighlightRule | null {
  if (!row) return null;
  return rowsToRules([row])[0];
}

export function listRules(userId: number): HighlightRule[] {
  const rows = db
    .prepare('SELECT * FROM highlight_rules WHERE user_id = ? ORDER BY id')
    .all(userId) as HighlightRuleRow[];
  return rowsToRules(rows);
}

// Global rules (no junction rows) plus rules attached to this network.
export function listScopedRules(userId: number, networkId: number): HighlightRule[] {
  const rows = db
    .prepare(
      `SELECT r.* FROM highlight_rules r
       WHERE r.user_id = ?
         AND (
           NOT EXISTS (SELECT 1 FROM highlight_rule_networks j WHERE j.rule_id = r.id)
           OR EXISTS (SELECT 1 FROM highlight_rule_networks j WHERE j.rule_id = r.id AND j.network_id = ?)
         )
       ORDER BY r.id`,
    )
    .all(userId, networkId) as HighlightRuleRow[];
  return rowsToRules(rows);
}

export function getRule(id: number | bigint, userId: number): HighlightRule | null {
  const row = db
    .prepare('SELECT * FROM highlight_rules WHERE id = ? AND user_id = ?')
    .get(id, userId) as HighlightRuleRow | undefined;
  return rowToRule(row);
}

const insertRuleStmt = db.prepare(`
  INSERT INTO highlight_rules (user_id, pattern, mask, channels, kind, case_sensitive, enabled)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const attachNetworkStmt = db.prepare(`
  INSERT OR IGNORE INTO highlight_rule_networks (rule_id, network_id) VALUES (?, ?)
`);
const clearRuleNetworksStmt = db.prepare(`
  DELETE FROM highlight_rule_networks WHERE rule_id = ?
`);

export function createRule(userId: number, fields: RuleFields): HighlightRule | null {
  const {
    pattern = null,
    mask = null,
    channels = null,
    kind = 'full',
    case_sensitive = false,
    enabled = true,
    networkId = null,
  } = fields;
  const create = db.transaction((): number | bigint => {
    const result = insertRuleStmt.run(
      userId,
      pattern,
      mask,
      joinChannels(channels),
      kind,
      case_sensitive ? 1 : 0,
      enabled ? 1 : 0,
    );
    if (networkId != null) attachNetworkStmt.run(result.lastInsertRowid, networkId);
    return result.lastInsertRowid;
  });
  return getRule(create(), userId);
}

export function updateRule(id: number, userId: number, fields: RuleFields): HighlightRule | null {
  const setClauses: string[] = [];
  const params: (string | number | null)[] = [];
  if ('pattern' in fields) {
    setClauses.push('pattern = ?');
    params.push(fields.pattern ?? null);
  }
  if ('mask' in fields) {
    setClauses.push('mask = ?');
    params.push(fields.mask ?? null);
  }
  if ('channels' in fields) {
    setClauses.push('channels = ?');
    params.push(joinChannels(fields.channels));
  }
  if ('kind' in fields) {
    setClauses.push('kind = ?');
    params.push(fields.kind as string);
  }
  if ('case_sensitive' in fields) {
    setClauses.push('case_sensitive = ?');
    params.push(fields.case_sensitive ? 1 : 0);
  }
  if ('enabled' in fields) {
    setClauses.push('enabled = ?');
    params.push(fields.enabled ? 1 : 0);
  }
  // A user rule is global (no junction rows) or scoped to exactly one network.
  const reScope = 'networkId' in fields;
  if (!setClauses.length && !reScope) return getRule(id, userId);
  const apply = db.transaction(() => {
    if (setClauses.length) {
      db.prepare(
        `UPDATE highlight_rules SET ${setClauses.join(', ')} WHERE id = ? AND user_id = ?`,
      ).run(...params, id, userId);
    }
    if (reScope) {
      // The junction has no user_id, so ownership is checked here.
      const owned = db
        .prepare('SELECT 1 FROM highlight_rules WHERE id = ? AND user_id = ?')
        .get(id, userId);
      if (owned) {
        clearRuleNetworksStmt.run(id);
        if (fields.networkId != null) attachNetworkStmt.run(id, fields.networkId);
      }
    }
  });
  apply();
  return getRule(id, userId);
}

export function deleteRule(id: number, userId: number): void {
  db.prepare('DELETE FROM highlight_rules WHERE id = ? AND user_id = ?').run(id, userId);
}

// Auto-nick rules are shared across every network using the same nick.
// A manual case-insensitive, no-mask rule whose pattern is exactly the nick
// suppresses the auto rule for any kind but regex: a wildcard-free glob
// matches like a literal.
const manualCoveringStmt = db.prepare(`
  SELECT id FROM highlight_rules
  WHERE user_id = ? AND pattern = ? AND mask IS NULL AND auto_managed = 0
    AND kind IN ('full', 'substr', 'plain', 'glob') AND case_sensitive = 0
  LIMIT 1
`);
const autoForNickStmt = db.prepare(`
  SELECT id FROM highlight_rules
  WHERE user_id = ? AND pattern = ? AND auto_managed = 1
  LIMIT 1
`);
const currentAutoAttachmentStmt = db.prepare(`
  SELECT r.id AS id, r.pattern AS pattern
  FROM highlight_rule_networks j
  JOIN highlight_rules r ON r.id = j.rule_id
  WHERE j.network_id = ? AND r.user_id = ? AND r.auto_managed = 1
  LIMIT 1
`);
const detachNetworkStmt = db.prepare(`
  DELETE FROM highlight_rule_networks
  WHERE network_id = ?
    AND rule_id IN (SELECT id FROM highlight_rules
                    WHERE user_id = ? AND auto_managed = 1)
`);
const insertAutoRuleStmt = db.prepare(`
  INSERT INTO highlight_rules (user_id, pattern, kind, case_sensitive, enabled, auto_managed)
  VALUES (?, ?, 'full', 0, 1, 1)
`);
const sweepOrphanedAutoStmt = db.prepare(`
  DELETE FROM highlight_rules
  WHERE user_id = ? AND auto_managed = 1
    AND id NOT IN (SELECT rule_id FROM highlight_rule_networks)
`);
// Auto rules are not user-togglable and must stay enabled. `.changes` is 0
// when the rule was already enabled.
const enableAutoRuleStmt = db.prepare(`
  UPDATE highlight_rules SET enabled = 1 WHERE id = ? AND auto_managed = 1 AND enabled = 0
`);

const upsertAutoNickRuleTx = db.transaction(
  (
    userId: number,
    networkId: number,
    nick: string,
  ): { ruleId: number | bigint | null; changed: boolean } => {
    const manual = manualCoveringStmt.get(userId, nick) as { id: number } | undefined;
    const currentAuto = currentAutoAttachmentStmt.get(networkId, userId) as
      | { id: number; pattern: string }
      | undefined;

    if (manual) {
      if (!currentAuto) return { ruleId: null, changed: false };
      detachNetworkStmt.run(networkId, userId);
      sweepOrphanedAutoStmt.run(userId);
      return { ruleId: null, changed: true };
    }

    if (currentAuto && currentAuto.pattern === nick) {
      const reEnabled = enableAutoRuleStmt.run(currentAuto.id).changes > 0;
      return { ruleId: currentAuto.id, changed: reEnabled };
    }
    if (currentAuto) detachNetworkStmt.run(networkId, userId);
    const auto = autoForNickStmt.get(userId, nick) as { id: number } | undefined;
    const ruleId: number | bigint = auto
      ? auto.id
      : insertAutoRuleStmt.run(userId, nick).lastInsertRowid;
    if (auto) enableAutoRuleStmt.run(auto.id);
    attachNetworkStmt.run(ruleId, networkId);
    sweepOrphanedAutoStmt.run(userId);
    return { ruleId, changed: true };
  },
);

export function upsertAutoNickRule(
  userId: number,
  networkId: number,
  nick: string,
): { rule: HighlightRule | null; changed: boolean } {
  if (!nick) return { rule: null, changed: false };
  const { ruleId, changed } = upsertAutoNickRuleTx(userId, networkId, nick);
  return { rule: ruleId ? getRule(ruleId, userId) : null, changed };
}
