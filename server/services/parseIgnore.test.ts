// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { parseIgnoreArgs, durationToExpiry } from '../../shared/parseIgnore.js';

const NOW = Date.parse('2026-06-18T00:00:00.000Z');
const p = (s: string) => parseIgnoreArgs(s, NOW);

describe('parseIgnoreArgs — masks & levels', () => {
  it('bare nick defaults to ALL', () => {
    expect(p('bob')).toMatchObject({ mask: 'bob', levels: ['ALL'], channels: null, pattern: null });
  });

  it('NOHIGHLIGHT level (must-have #1), Lurker spelling + irssi aliases', () => {
    expect(p('bob NOHIGHLIGHT')).toMatchObject({ mask: 'bob', levels: ['NOHIGHLIGHT'] });
    expect(p('bob NOHIGHLIGHTS').levels).toEqual(['NOHIGHLIGHT']);
    expect(p('bob NOHILIGHT').levels).toEqual(['NOHIGHLIGHT']);
  });

  it('* mask normalizes to null (anyone)', () => {
    expect(p('* JOINS')).toMatchObject({ mask: null, levels: ['JOINS'] });
  });

  it('keeps a glob mask verbatim', () => {
    expect(p('*zzz* NICKS')).toMatchObject({ mask: '*zzz*', levels: ['NICKS'] });
  });

  it('accepts singular/plural level aliases', () => {
    expect(p('bob publics').levels).toEqual(['PUBLIC']);
    expect(p('bob join part').levels).toEqual(['JOINS', 'PARTS']);
  });

  it('NOUNREAD / NONOTIFY mute modifiers (issue #359) + irssi NO_ACT alias', () => {
    // A channel-scoped mute rule carries no mask: the whole channel is muted.
    expect(p('#idlerpg NOUNREAD')).toMatchObject({
      mask: null,
      channels: ['#idlerpg'],
      levels: ['NOUNREAD'],
    });
    expect(p('#idlerpg NONOTIFY NOUNREAD').levels).toEqual(['NOUNREAD', 'NONOTIFY']); // canonical order
    expect(p('#idlerpg no_act').levels).toEqual(['NOUNREAD']);
    expect(p('#idlerpg noact').levels).toEqual(['NOUNREAD']);
  });

  it('a bare token stays a sender mask, not a channel (that person everywhere)', () => {
    expect(p('spambot NONOTIFY')).toMatchObject({
      mask: 'spambot',
      channels: null,
      levels: ['NONOTIFY'],
    });
  });

  it('ALL does not expand to include the modifier levels', () => {
    // Modifiers are not in LEVEL_DEFS, so ALL never expands to them.
    const levels = p('bob ALL -PUBLIC').levels;
    expect(levels).not.toContain('NOUNREAD');
    expect(levels).not.toContain('NONOTIFY');
    expect(levels).not.toContain('NOHIGHLIGHT');
  });
});

describe('parseIgnoreArgs — content + channel (must-have #2)', () => {
  it('-regexp -pattern (...) #channel', () => {
    expect(p('-regexp -pattern (word1|word2) #channel')).toMatchObject({
      mask: null,
      channels: ['#channel'],
      pattern: '(word1|word2)',
      patternKind: 'regex',
      levels: ['ALL'],
    });
  });

  it('-full with a quoted multi-word pattern', () => {
    expect(p('-full -pattern "two words" PUBLIC')).toMatchObject({
      pattern: 'two words',
      patternKind: 'full',
      levels: ['PUBLIC'],
    });
  });

  it('default pattern kind is substring', () => {
    expect(p('-pattern spam').patternKind).toBe('substr');
  });
});

describe('parseIgnoreArgs — subtractive levels', () => {
  it('ALL -PUBLIC -ACTIONS expands then removes', () => {
    const r = p('#irssi ALL -PUBLIC -ACTIONS');
    expect(r.channels).toEqual(['#irssi']);
    expect(r.levels).not.toContain('PUBLIC');
    expect(r.levels).not.toContain('ACTIONS');
    expect(r.levels).toContain('JOINS');
    expect(r.levels).toContain('MSGS');
  });
});

describe('parseIgnoreArgs — flags & errors', () => {
  it('-except sets the whitelist flag', () => {
    expect(p('-except *!*@*.irssi.org CTCPS')).toMatchObject({
      mask: '*!*@*.irssi.org',
      isExcept: true,
      levels: ['CTCPS'],
    });
  });

  it('-time computes expiresAt from now', () => {
    expect(p('-time 5days christmas PUBLICS')).toMatchObject({
      mask: 'christmas',
      levels: ['PUBLIC'],
      expiresAt: '2026-06-23T00:00:00.000Z',
    });
    expect(p('-time 300 mike').expiresAt).toBe('2026-06-18T00:05:00.000Z');
  });

  it('-time joins a count and a unit typed as two tokens', () => {
    // Reading only the first token makes `-time 7 days` a seven-second rule
    // whose mask is the word "days".
    expect(p('-time 7 days bob')).toMatchObject({
      mask: 'bob',
      expiresAt: '2026-06-25T00:00:00.000Z',
    });
    expect(p('-time "7 days" bob').expiresAt).toBe('2026-06-25T00:00:00.000Z');
    // Only a bare count followed by a unit word joins; a mask stays a mask.
    expect(p('-time 30 bob').mask).toBe('bob');
  });

  it('rejects a zero duration rather than creating a rule born expired', () => {
    // Such a rule reports as added but never matches and never appears in the
    // listing.
    for (const line of ['-time 0 bob', '-time 0m bob', '-time 000 bob']) {
      expect(p(line).error).toMatch(/time/);
    }
  });

  it('rejects an absurd -time instead of overflowing Date (no RangeError)', () => {
    expect(p('-time 99999999999999999999 bob').error).toMatch(/time/);
  });

  it('rejects -replies as unsupported', () => {
    expect(p('-replies *!*@*.irssi.org ALL').error).toMatch(/replies/);
  });

  it('rejects an unknown flag and a missing -pattern value', () => {
    expect(p('-bogus bob').error).toMatch(/unknown flag/);
    expect(p('bob -pattern').error).toMatch(/pattern/);
  });

  it('-pattern refuses to swallow a flag as its value', () => {
    // Taking the next token regardless stores a rule matching the literal text
    // "-network" and drops the scope, making the rule global.
    expect(p('bob -pattern -network').error).toMatch(/got the flag/);
    expect(p('-pattern -regexp foo').error).toMatch(/got the flag/);
    // Only the known flags are refused; a pattern may start with a dash.
    expect(p('bob -pattern -_-').pattern).toBe('-_-');
  });

  it('refuses -ALL rather than resolving it to the maximal hide set', () => {
    // Expanding ALL before the removal leaves no ALL to take off, so `-ALL`
    // yields every concrete level instead of none.
    expect(p('bob -ALL').error).toMatch(/-ALL/);
    expect(p('bob -all').error).toMatch(/-ALL/);
  });

  it('refuses a rule that names nobody unless * is explicit', () => {
    // Each of these would otherwise parse as "hide every message from everyone".
    for (const line of ['-network', '-global', '-time 1d', '', '   ', 'Quit', 'all']) {
      expect(p(line).error, `expected a refusal from: ${line}`).toMatch(/names nobody/);
    }
    // An explicit * works, and so does any other dimension.
    expect(p('* JOINS')).toMatchObject({ mask: null, levels: ['JOINS'] });
    expect(p('#idlerpg NOUNREAD').channels).toEqual(['#idlerpg']);
    expect(p('-pattern spam').pattern).toBe('spam');
  });

  it('normalizes a blank mask and a blank pattern to absent', () => {
    // strOrNull nulls both server-side; a null mask is "anyone" and a null
    // pattern widens the rule from "what they say about X" to "everything".
    expect(p('"" JOINS').mask).toBeNull();
    expect(p('" " JOINS').mask).toBeNull();
    expect(p('bob -pattern " "').pattern).toBeNull();
  });

  it('compiles a -regexp pattern rather than letting the server refuse it silently', () => {
    // wsHub's add-ignore drops a failed validation without a reply, so an
    // unclosed bracket would appear to succeed while no rule is created.
    expect(p('-regexp -pattern [ bob').error).toMatch(/invalid regex/);
    // A non-regex pattern is not compiled: `[` is a valid substring.
    expect(p('-pattern [ bob').pattern).toBe('[');
  });
});

describe('parseIgnoreArgs — scope (#350)', () => {
  it('defaults to global (scopeNetwork false)', () => {
    expect(p('bob').scopeNetwork).toBe(false);
  });

  it('-network / -net scope to the current network', () => {
    expect(p('-network bob').scopeNetwork).toBe(true);
    expect(p('-net bob NOHIGHLIGHT').scopeNetwork).toBe(true);
  });

  it('-global is the explicit default', () => {
    expect(p('-global bob').scopeNetwork).toBe(false);
  });

  it('scope flags do not leak into the other dimensions', () => {
    expect(p('-network bob JOINS')).toMatchObject({
      mask: 'bob',
      levels: ['JOINS'],
      scopeNetwork: true,
    });
  });
});

describe('durationToExpiry (#350) — shared by the settings pane', () => {
  it('computes an ISO expiry from a duration string', () => {
    expect(durationToExpiry('7 days', NOW)).toBe('2026-06-25T00:00:00.000Z');
    expect(durationToExpiry('300', NOW)).toBe('2026-06-18T00:05:00.000Z');
  });

  it('returns null for an unparseable or empty duration', () => {
    expect(durationToExpiry('soon', NOW)).toBeNull();
    expect(durationToExpiry('', NOW)).toBeNull();
  });
});
