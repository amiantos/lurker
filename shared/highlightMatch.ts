// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { buildTextTest, cleanForMatch } from './textMatch.js';
import { buildMaskMatcher, buildChannelMatcher, patternKindToTextKind } from './ignoreMatch.js';

const ELIGIBLE_TYPES = new Set(['message', 'action']);

// The structural shape the engine needs; the DB HighlightRule satisfies it.
interface HighlightRule {
  id: number;
  enabled: boolean;
  pattern: string | null;
  mask?: string | null;
  channels?: string[] | null;
  kind: string;
  case_sensitive: boolean;
  auto_managed?: boolean;
}

export interface CompiledRule {
  id: number;
  // The rule that follows the user's own nick on a network. An explicit
  // mention list (`+draft/mentions`, shared/mentions.ts) speaks for it.
  auto: boolean;
  hasMask: boolean;
  // false for a mask-only rule (no keyword) — lets matchEvent skip cleaning the
  // text entirely, since a mask+channel hit is sufficient on its own.
  hasPattern: boolean;
  matchesMask: (nick: string | null, userhost: string | null) => boolean;
  matchesChannel: (target: string) => boolean;
  // Predicate over the cleaned message text (only consulted when hasPattern).
  test: (text: string) => boolean;
}

interface MatchableEvent {
  type: string;
  self?: boolean;
  text?: string | null;
  nick?: string | null;
  userhost?: string | null;
  target?: string;
  // `+draft/mentions`: whether the sender's list names the reader. Undefined
  // when the line carried no list (a sender without support), which says
  // nothing: the nick rule reads the text, as ever.
  mentioned?: boolean;
  // The reader wants their nick in the text to highlight even when the list
  // leaves them out (notifications.highlight.nick_always).
  nickAlways?: boolean;
}

export function compileRules(rules: HighlightRule[]): CompiledRule[] {
  const compiled: CompiledRule[] = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const hasMask = !!(rule.mask && rule.mask !== '*');
    // A rule must do something — carry a sender mask or a keyword pattern.
    if (!hasMask && !rule.pattern) continue;
    let test: (text: string) => boolean;
    if (!rule.pattern) {
      test = () => true;
    } else {
      const t = buildTextTest(rule.pattern, patternKindToTextKind(rule.kind), rule.case_sensitive);
      if (!t) continue; // invalid regex → drop the rule rather than throw
      test = t;
    }
    compiled.push({
      id: rule.id,
      auto: !!rule.auto_managed,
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
  // Cheapest guard first: with no rules there is nothing to match, so skip the
  // eligibility checks and text cleaning entirely.
  if (compiled.length === 0) return { matched: false, ruleId: null };
  if (!event || !ELIGIBLE_TYPES.has(event.type)) return { matched: false, ruleId: null };
  if (event.self) return { matched: false, ruleId: null };
  const target = event.target || '';
  const nick = event.nick ?? null;
  const userhost = event.userhost ?? null;
  // Clean the text lazily and at most once — a mask-only match never needs it,
  // so the cost is skipped entirely unless a keyword rule is actually consulted.
  let cleaned: string | null = null;
  const text = () => (cleaned === null ? (cleaned = cleanForMatch(event.text || '')) : cleaned);
  for (const rule of compiled) {
    if (!rule.matchesChannel(target)) continue;
    if (rule.auto) {
      // The sender said who they meant: that is the answer, whatever the text.
      // …unless the reader asked to hear their nick regardless (nickAlways),
      // and then a list that leaves them out falls through to the text.
      if (event.mentioned !== undefined) {
        if (event.mentioned) return { matched: true, ruleId: rule.id };
        if (!event.nickAlways) continue;
      }
    }
    if (rule.hasMask && !rule.matchesMask(nick, userhost)) continue;
    // Mask-only rule: a mask + channel hit is sufficient, no text needed.
    if (!rule.hasPattern) return { matched: true, ruleId: rule.id };
    if (rule.test(text())) return { matched: true, ruleId: rule.id };
  }
  return { matched: false, ruleId: null };
}
