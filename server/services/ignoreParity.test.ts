// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// irssi ships no tests for its ignore system; these fixtures come from
// src/core/ignore.c and the examples in docs/help/in/ignore.in.

import { describe, it, expect } from 'vitest';
import type { IgnoreRuleRow } from '../db/ignoredMasks.js';
import type { IgnoreInput } from './rules/ignoreMatch.js';
import { compileIgnoreRules, evaluateIgnores } from './rules/ignoreMatch.js';
import { parseIgnoreArgs, type ParsedIgnore } from '../../shared/parseIgnore.js';

const NOW = Date.parse('2026-06-18T00:00:00.000Z');

function rule(parsed: ParsedIgnore): IgnoreRuleRow {
  return {
    id: 1,
    mask: parsed.mask,
    channels: parsed.channels,
    pattern: parsed.pattern,
    patternKind: parsed.patternKind,
    levels: parsed.levels,
    isExcept: parsed.isExcept,
    expiresAt: parsed.expiresAt,
    createdAt: '',
  };
}

function ev(o: Partial<IgnoreInput>): IgnoreInput {
  return {
    nick: 'bob',
    userhost: 'bob!u@h',
    target: '#irssi',
    text: '',
    type: 'message',
    isDm: false,
    ...o,
  };
}

function run(args: string, event: Partial<IgnoreInput>) {
  const parsed = parseIgnoreArgs(args, NOW);
  return { parsed, verdict: evaluateIgnores(compileIgnoreRules([rule(parsed)]), ev(event), NOW) };
}

describe('irssi examples that map cleanly', () => {
  it('/IGNORE * JOINS — hides joins from anyone, not messages', () => {
    expect(run('* JOINS', { type: 'join' }).verdict.hide).toBe(true);
    expect(run('* JOINS', { type: 'message', text: 'hi' }).verdict.hide).toBe(false);
  });

  it('/IGNORE * CTCPS — covers CTCP, which is no row a client shows (#430)', () => {
    const { parsed, verdict } = run('* CTCPS', { type: 'message', text: 'hi' });
    expect(parsed.levels).toEqual(['CTCPS']);
    expect(verdict.hide).toBe(false);
    // What the server asks before it answers a sender on its own.
    expect(run('* CTCPS', { type: 'ctcp-request' }).verdict.hide).toBe(true);
    expect(run('* ALL', { type: 'ctcp-request' }).verdict.hide).toBe(true);
    expect(run('* MSGS', { type: 'ctcp-request' }).verdict.hide).toBe(false);
  });

  it('/IGNORE #irssi ALL -PUBLIC -ACTIONS — subtractive levels, channel-scoped', () => {
    expect(run('#irssi ALL -PUBLIC -ACTIONS', { type: 'message', text: 'hi' }).verdict.hide).toBe(
      false,
    );
    expect(run('#irssi ALL -PUBLIC -ACTIONS', { type: 'join' }).verdict.hide).toBe(true);
    expect(
      run('#irssi ALL -PUBLIC -ACTIONS', { type: 'join', target: '#other' }).verdict.hide,
    ).toBe(false);
  });

  it('/IGNORE -regexp -pattern (away|gone|back|playing|returned) * ACTIONS', () => {
    const args = '-regexp -pattern (away|gone|back|playing|returned) * ACTIONS';
    expect(run(args, { type: 'action', text: 'is away now' }).verdict.hide).toBe(true);
    expect(run(args, { type: 'action', text: 'waves hello' }).verdict.hide).toBe(false);
    expect(run(args, { type: 'message', text: 'away' }).verdict.hide).toBe(false);
  });

  it('/IGNORE -regexp -pattern (...) #channel ACTIONS — channel-scoped content', () => {
    const args = '-regexp -pattern (away|gone) #channel ACTIONS';
    expect(
      run(args, { type: 'action', text: 'gone fishing', target: '#channel' }).verdict.hide,
    ).toBe(true);
    expect(run(args, { type: 'action', text: 'gone fishing', target: '#other' }).verdict.hide).toBe(
      false,
    );
  });

  it('/IGNORE *zzz* NICKS — globs the nick on a nick-change', () => {
    expect(run('*zzz* NICKS', { type: 'nick', nick: 'aFKzzz' }).verdict.hide).toBe(true);
    expect(run('*zzz* NICKS', { type: 'nick', nick: 'awake' }).verdict.hide).toBe(false);
  });

  it('/IGNORE -time 300 mike PUBLICS — active within the window', () => {
    expect(
      run('-time 300 mike PUBLICS', { type: 'message', nick: 'mike', text: 'hi' }).verdict.hide,
    ).toBe(true);
  });

  it('/IGNORE -except *!*@*.irssi.org CTCPS — parses the whitelist flag', () => {
    const { parsed } = run('-except *!*@*.irssi.org CTCPS', {});
    expect(parsed).toMatchObject({ mask: '*!*@*.irssi.org', isExcept: true, levels: ['CTCPS'] });
  });
});

describe('deliberate divergences (asserted, not silently dropped)', () => {
  it('-replies is rejected', () => {
    expect(parseIgnoreArgs('-replies *!*@*.irssi.org ALL', NOW).error).toMatch(/replies/);
  });

  it('HIDDEN is not a supported level (irssi divergence)', () => {
    expect(parseIgnoreArgs('mike HIDDEN PUBLIC JOINS PARTS QUITS', NOW).error).toMatch(
      /unexpected/,
    );
  });

  it('NO_ACT is now supported as NOUNREAD (issue #359 — parity, no longer a divergence)', () => {
    // irssi's NO_ACT means "don't trigger channel activity".
    const parsed = parseIgnoreArgs('mike NO_ACT', NOW);
    expect(parsed.error).toBeUndefined();
    expect(parsed).toMatchObject({ mask: 'mike', levels: ['NOUNREAD'] });
  });
});
