// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Per-(user, network) compiled ignore-rule cache and write path (#301).

import type { IgnoreRuleRow, IgnoreRuleInput } from '../../db/ignoredMasks.js';
import {
  addRule,
  removeRuleById,
  removeRuleByMask,
  listRules,
  listGlobalRules,
  listScopedRules,
  sweepExpired as sweepExpiredRows,
} from '../../db/ignoredMasks.js';
import { compileIgnoreRules, canonicalizeLevels } from './ignoreMatch.js';

type Compiled = ReturnType<typeof compileIgnoreRules>;

const ALLOWED_KINDS = new Set(['substr', 'full', 'regex']);
const MAX_PATTERN_LENGTH = 512;

class IgnoreRulesService {
  private cache = new Map<string, Compiled>();

  private key(userId: number, networkId: number): string {
    return `${userId}:${networkId}`;
  }

  /** The network's own rules, excluding globals. */
  list(userId: number, networkId: number): IgnoreRuleRow[] {
    return listRules({ userId, networkId });
  }

  listGlobal(userId: number): IgnoreRuleRow[] {
    return listGlobalRules(userId);
  }

  add(
    userId: number,
    networkId: number | null,
    input: IgnoreRuleInput,
  ): { ok: false; error: string } | { ok: true; id: number; created: boolean } {
    if (!ALLOWED_KINDS.has(input.patternKind)) {
      return { ok: false, error: 'pattern kind must be substr, full, or regex' };
    }
    if (input.pattern && input.pattern.length > MAX_PATTERN_LENGTH) {
      return { ok: false, error: `pattern exceeds ${MAX_PATTERN_LENGTH} chars` };
    }
    if (input.pattern && input.patternKind === 'regex') {
      try {
        void new RegExp(input.pattern);
      } catch (e) {
        return { ok: false, error: `invalid regex: ${(e as Error).message}` };
      }
    }
    const levels = canonicalizeLevels(input.levels);
    if (levels.length === 0) {
      return { ok: false, error: 'at least one valid level is required' };
    }
    // Untrusted input: a NaN expiry would never expire and never sweep. Stored as ISO.
    let expiresAt = input.expiresAt;
    if (expiresAt != null) {
      const t = Date.parse(expiresAt);
      if (Number.isNaN(t)) return { ok: false, error: 'invalid expiry timestamp' };
      expiresAt = new Date(t).toISOString();
    }
    // A rule with no mask, channels or pattern is allowed, as in irssi: with ALL it
    // hides the whole network.
    const { id, created } = addRule({ userId, networkId, rule: { ...input, levels, expiresAt } });
    this.invalidate(userId, networkId);
    return { ok: true, id, created };
  }

  removeById(userId: number, networkId: number | null, id: number): boolean {
    const ok = removeRuleById({ userId, id });
    if (ok) this.invalidate(userId, networkId);
    return ok;
  }

  removeByMask(userId: number, networkId: number | null, mask: string): number {
    const n = removeRuleByMask({ userId, networkId, mask });
    // A by-mask delete can touch both globals and the network's own rules.
    if (n) this.invalidate(userId, null);
    return n;
  }

  getCompiled(userId: number, networkId: number): Compiled {
    const k = this.key(userId, networkId);
    const cached = this.cache.get(k);
    if (cached) return cached;
    const compiled = compileIgnoreRules(listScopedRules({ userId, networkId }));
    this.cache.set(k, compiled);
    return compiled;
  }

  // A global rule (networkId null) feeds every network's compiled set.
  invalidate(userId: number, networkId: number | null): void {
    if (networkId == null) {
      const prefix = `${userId}:`;
      for (const k of this.cache.keys()) if (k.startsWith(prefix)) this.cache.delete(k);
    } else {
      this.cache.delete(this.key(userId, networkId));
    }
  }

  // Returns the affected (user, network) pairs so the caller can fan out updated lists.
  sweepExpired(): { userId: number; networkId: number | null }[] {
    const affected = sweepExpiredRows();
    for (const { userId, networkId } of affected) this.invalidate(userId, networkId);
    return affected;
  }
}

const ignoreRulesService = new IgnoreRulesService();
export default ignoreRulesService;
