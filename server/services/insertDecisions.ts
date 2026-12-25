// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The per-message stamps decided at insert time: the highlight match and the
// ignore verdict.

import { matchEvent, type CompiledRule } from './rules/highlightEngine.js';
import { evaluateIgnores, type CompiledIgnoreRule } from './rules/ignoreMatch.js';
import { COUNTABLE_TYPES } from '../db/messages.js';

type CompiledIgnore = CompiledIgnoreRule[];

export interface StampEvent {
  type: string;
  nick?: string | null;
  userhost?: string | null;
  target: string;
  text?: string | null;
  self?: boolean;
  // IRCv3 reply to one of the owner's own lines: a highlight with no rule (#993).
  replyToSelf?: boolean;
}

// A NOHIGHLIGHT rule clears the highlight and reply_to_self but leaves
// from_ignored false: the message stays visible and counted.
export function decideStamp(
  event: StampEvent,
  highlightCompiled: CompiledRule[],
  ignoreCompiled: CompiledIgnore,
  isDm: boolean,
  now?: number,
): { matchedRuleId: number | null; replyToSelf: boolean; fromIgnored: boolean } {
  let matchedRuleId: number | null = null;
  let replyToSelf = !!event.replyToSelf && !event.self;
  const { matched, ruleId } = matchEvent(event, highlightCompiled);
  if (matched) matchedRuleId = ruleId;

  let fromIgnored = false;
  // Only the countable-type queries read from_ignored; the client hides an ignored
  // sender's other types itself, so high-churn JOIN/PART/QUIT/NICK skip evaluation.
  if (ignoreCompiled.length && event.nick && !event.self && COUNTABLE_TYPES.has(event.type)) {
    const verdict = evaluateIgnores(
      ignoreCompiled,
      {
        nick: event.nick,
        userhost: event.userhost ?? null,
        target: event.target,
        text: event.text || '',
        type: event.type,
        isDm,
      },
      now,
    );
    if (verdict.nohilight) {
      matchedRuleId = null;
      replyToSelf = false;
    }
    fromIgnored = verdict.hide;
  }

  return { matchedRuleId, replyToSelf, fromIgnored };
}
