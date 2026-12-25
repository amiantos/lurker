// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { buildTextTest, cleanForMatch } from './textMatch.js';
import { buildMaskMatcher, buildChannelMatcher, patternKindToTextKind } from './ignoreMatch.js';

const ELIGIBLE_TYPES = new Set(['message', 'action']);

interface HighlightRule {
  id: number;
  enabled: boolean;
  pattern: string | null;
  mask?: string | null;
  channels?: string[] | null;
  kind: string;
  case_sensitive: boolean;
}

export interface CompiledRule {
  id: number;
  hasMask: boolean;
  // False for a mask-only rule, which matches on mask and channel alone.
  hasPattern: boolean;
  matchesMask: (nick: string | null, userhost: string | null) => boolean;
  matchesChannel: (target: string) => boolean;
  // Takes the cleaned message text.
  test: (text: string) => boolean;
}

interface MatchableEvent {
  type: string;
  self?: boolean;
  text?: string | null;
  nick?: string | null;
  userhost?: string | null;
  target?: string;
}

export function compileRules(rules: HighlightRule[]): CompiledRule[] {
  const compiled: CompiledRule[] = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const hasMask = !!(rule.mask && rule.mask !== '*');
    if (!hasMask && !rule.pattern) continue;
    let test: (text: string) => boolean;
    if (!rule.pattern) {
      test = () => true;
    } else {
      const t = buildTextTest(rule.pattern, patternKindToTextKind(rule.kind), rule.case_sensitive);
      if (!t) continue; // invalid regex
      test = t;
    }
    compiled.push({
      id: rule.id,
      hasMask,
      hasPattern: !!rule.pattern,
      matchesMask: buildMaskMatcher(rule.mask ?? null),
      matchesChannel: buildChannelMatcher(rule.channels ?? null),
      test,
    });
  }
  return compiled;
}

export function matchEvent(
  event: MatchableEvent | null | undefined,
  compiled: CompiledRule[],
): { matched: boolean; ruleId: number | null } {
  if (compiled.length === 0) return { matched: false, ruleId: null };
  if (!event || !ELIGIBLE_TYPES.has(event.type)) return { matched: false, ruleId: null };
  if (event.self) return { matched: false, ruleId: null };
  const target = event.target || '';
  const nick = event.nick ?? null;
  const userhost = event.userhost ?? null;
  let cleaned: string | null = null;
  const text = () => (cleaned === null ? (cleaned = cleanForMatch(event.text || '')) : cleaned);
  for (const rule of compiled) {
    if (!rule.matchesChannel(target)) continue;
    if (rule.hasMask && !rule.matchesMask(nick, userhost)) continue;
    if (!rule.hasPattern) return { matched: true, ruleId: rule.id };
    if (rule.test(text())) return { matched: true, ruleId: rule.id };
  }
  return { matched: false, ruleId: null };
}
