// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// irssi-style ignore matcher (#301), shared by server and client so the
// insert-time gate and the render-time filter cannot diverge.

import { buildTextTest, cleanForMatch, type TextKind } from './textMatch.js';
import { LEVEL_DEFS, ALL_TYPES, HIGHLIGHTABLE } from './ignoreLevels.js';

// Modifier levels hide nothing, so a modifier-only rule keeps `hides` false
// (#301, #359).
const MODIFIER_LEVELS = new Set(['NOHIGHLIGHT', 'NOUNREAD', 'NONOTIFY']);

export { KNOWN_LEVELS, canonicalLevel, canonicalizeLevels } from './ignoreLevels.js';

function splitMask(mask: string): { nick: string; user: string; host: string } {
  let nick = '*';
  let user = '*';
  let host = '*';
  const atIdx = mask.indexOf('@');
  let pre = mask;
  if (atIdx !== -1) {
    pre = mask.slice(0, atIdx);
    host = mask.slice(atIdx + 1) || '*';
  }
  const bangIdx = pre.indexOf('!');
  if (bangIdx !== -1) {
    nick = pre.slice(0, bangIdx) || '*';
    user = pre.slice(bangIdx + 1) || '*';
  } else if (atIdx !== -1) {
    user = pre || '*';
  } else {
    nick = pre || '*';
  }
  return { nick, user, host };
}

function globToRegex(pattern: string, caseInsensitive: boolean): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', caseInsensitive ? 'i' : '');
}

// null or `*` matches anyone; a bare token is a case-insensitive nick glob;
// `nick!user@host` globs each part.
export function buildMaskMatcher(
  mask: string | null,
): (nick: string | null, userhost: string | null) => boolean {
  if (!mask || mask === '*') return () => true;
  if (mask.includes('!') || mask.includes('@')) {
    const { nick, user, host } = splitMask(mask);
    const nickRe = globToRegex(nick, true);
    const userRe = globToRegex(user, false);
    const hostRe = globToRegex(host, false);
    return (n, uh) => {
      if (!n || !nickRe.test(n)) return false;
      if (!uh) return user === '*' && host === '*';
      const bang = uh.indexOf('!');
      const at = uh.indexOf('@', bang + 1);
      if (bang === -1 || at === -1) return user === '*' && host === '*';
      return userRe.test(uh.slice(bang + 1, at)) && hostRe.test(uh.slice(at + 1));
    };
  }
  const nickRe = globToRegex(mask, true);
  return (n) => !!n && nickRe.test(n);
}

// null or empty matches every buffer.
export function buildChannelMatcher(channels: string[] | null): (target: string) => boolean {
  if (!channels || channels.length === 0) return () => true;
  const res = channels.map((c) => globToRegex(c, true));
  return (t) => !!t && res.some((re) => re.test(t));
}

export interface IgnoreRule {
  id?: number;
  mask: string | null;
  channels: string[] | null;
  pattern: string | null;
  patternKind: 'substr' | 'full' | 'regex';
  levels: string[];
  isExcept: boolean;
  expiresAt: string | null;
}

export interface IgnoreInput {
  nick: string | null;
  userhost: string | null;
  target: string;
  text: string;
  type: string;
  isDm: boolean;
}

export interface IgnoreVerdict {
  hide: boolean;
  nohilight: boolean;
  // NOUNREAD has no per-message verdict: it mutes a whole buffer's badge, via
  // channelMutesUnread (#359).
  nonotify: boolean;
}

export interface CompiledIgnoreRule {
  isExcept: boolean;
  maskLen: number;
  expiresAt: number | null;
  hides: boolean;
  nohilight: boolean;
  nounread: boolean;
  nonotify: boolean;
  pattern: boolean;
  channels: boolean;
  anyNick: boolean; // mask is null or `*`
  hasAll: boolean;
  matchesNick: (nick: string | null, userhost: string | null) => boolean;
  matchesChannel: (target: string) => boolean;
  matchesText: (text: string) => boolean;
  hideLevel: (type: string, isDm: boolean) => boolean;
}

// Ignores use only substr/full/regex; highlights add 'glob' and the legacy
// 'plain' alias.
export function patternKindToTextKind(kind: string): TextKind {
  if (kind === 'regex') return 'regex';
  if (kind === 'glob') return 'glob';
  if (kind === 'full' || kind === 'plain') return 'plain';
  return 'substr';
}

export function compileIgnoreRules(rules: IgnoreRule[]): CompiledIgnoreRule[] {
  const out: CompiledIgnoreRule[] = [];
  for (const rule of rules) {
    const hasNohilight = rule.levels.includes('NOHIGHLIGHT');
    const hasNounread = rule.levels.includes('NOUNREAD');
    const hasNonotify = rule.levels.includes('NONOTIFY');
    const hideLevels = rule.levels.filter((l) => !MODIFIER_LEVELS.has(l));
    const hasAll = hideLevels.includes('ALL');
    const hides = hideLevels.length > 0;

    const matchesNick = buildMaskMatcher(rule.mask);
    const matchesChannel = buildChannelMatcher(rule.channels);

    let matchesText: (text: string) => boolean;
    if (!rule.pattern) {
      matchesText = () => true;
    } else {
      const test = buildTextTest(rule.pattern, patternKindToTextKind(rule.patternKind), false);
      matchesText = test ?? (() => false);
    }

    const hideLevel = (type: string, isDm: boolean): boolean => {
      if (hasAll) return ALL_TYPES.has(type);
      for (const lvl of hideLevels) {
        const def = LEVEL_DEFS[lvl];
        if (!def) continue;
        if (def.types.includes(type) && (def.dm === undefined || def.dm === isDm)) return true;
      }
      return false;
    };

    out.push({
      isExcept: rule.isExcept,
      maskLen: rule.mask ? rule.mask.length : 0,
      expiresAt: rule.expiresAt ? Date.parse(rule.expiresAt) : null,
      hides,
      nohilight: hasNohilight,
      nounread: hasNounread,
      nonotify: hasNonotify,
      pattern: !!rule.pattern,
      channels: !!(rule.channels && rule.channels.length),
      anyNick: !rule.mask || rule.mask === '*',
      hasAll,
      matchesNick,
      matchesChannel,
      matchesText,
      hideLevel,
    });
  }
  return out;
}

function anyHasPattern(compiled: CompiledIgnoreRule[]): boolean {
  for (const r of compiled) if (r.pattern) return true;
  return false;
}

export function evaluateIgnores(
  compiled: CompiledIgnoreRule[],
  input: IgnoreInput,
  now: number = Date.now(),
): IgnoreVerdict {
  if (compiled.length === 0) return { hide: false, nohilight: false, nonotify: false };
  const { nick, userhost, target, type, isDm } = input;
  const text = input.text && anyHasPattern(compiled) ? cleanForMatch(input.text) : '';

  let bestHide = -1;
  let bestHideExcept = -1;
  let bestNo = -1;
  let bestNoExcept = -1;
  let bestNotify = -1;
  let bestNotifyExcept = -1;

  for (const r of compiled) {
    if (r.expiresAt !== null && r.expiresAt <= now) continue;
    const hideApplies = r.hides && r.hideLevel(type, isDm);
    // A rule that also carries hide levels is bounded to them.
    const noApplies =
      r.nohilight && HIGHLIGHTABLE.has(type) && (r.hides ? r.hideLevel(type, isDm) : true);
    // Not bounded to highlightable types: a channel's notify_always can notify
    // for any event type, and a mute has to veto those too (#359).
    const notifyApplies = r.nonotify && (r.hides ? r.hideLevel(type, isDm) : true);
    if (!hideApplies && !noApplies && !notifyApplies) continue;
    if (!r.matchesNick(nick, userhost)) continue;
    if (!r.matchesChannel(target)) continue;
    if (!r.matchesText(text)) continue;

    if (hideApplies) {
      if (r.isExcept) {
        if (r.maskLen > bestHideExcept) bestHideExcept = r.maskLen;
      } else if (r.maskLen > bestHide) {
        bestHide = r.maskLen;
      }
    }
    if (noApplies) {
      if (r.isExcept) {
        if (r.maskLen > bestNoExcept) bestNoExcept = r.maskLen;
      } else if (r.maskLen > bestNo) {
        bestNo = r.maskLen;
      }
    }
    if (notifyApplies) {
      if (r.isExcept) {
        if (r.maskLen > bestNotifyExcept) bestNotifyExcept = r.maskLen;
      } else if (r.maskLen > bestNotify) {
        bestNotify = r.maskLen;
      }
    }
  }

  return {
    hide: bestHide >= 0 && bestHideExcept < bestHide,
    nohilight: bestNo >= 0 && bestNoExcept < bestNo,
    nonotify: bestNotify >= 0 && bestNotifyExcept < bestNotify,
  };
}

// Only a non-except, no-pattern, ALL-level rule hides a member: under any
// narrower rule some of their lines still show.
export function isMemberHidden(
  compiled: CompiledIgnoreRule[],
  nick: string,
  userhost: string | null,
  channel: string,
  now: number = Date.now(),
): boolean {
  for (const r of compiled) {
    if (r.isExcept || r.pattern || !r.hasAll) continue;
    if (r.expiresAt !== null && r.expiresAt <= now) continue;
    if (!r.matchesChannel(channel)) continue;
    if (r.matchesNick(nick, userhost)) return true;
  }
  return false;
}

// Whether the buffer's unread badge is muted (#359). A masked (per-sender)
// NOUNREAD rule does not count: that would need insert-time unread accounting.
export function channelMutesUnread(
  compiled: CompiledIgnoreRule[],
  channel: string,
  now: number = Date.now(),
): boolean {
  for (const r of compiled) {
    if (r.isExcept || r.pattern || !r.nounread || !r.anyNick) continue;
    if (r.expiresAt !== null && r.expiresAt <= now) continue;
    if (r.matchesChannel(channel)) return true;
  }
  return false;
}
