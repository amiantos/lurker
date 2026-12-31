// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import {
  splitSetArgs,
  splitScopeFlag,
  coerceSettingValue,
  formatSettingValue,
} from './settings.js';
import type { SettingOption } from '../../../../shared/settingsRegistry.js';

// Stand-in options, so the tests do not depend on the real registry's contents.
const base = { label: 'x', category: 'c', group: 'g', description: 'd' };
const boolOpt = { ...base, key: 'a.bool', type: 'bool', default: false } satisfies SettingOption;
const intOpt = {
  ...base,
  key: 'a.int',
  type: 'int',
  min: 9,
  max: 32,
  default: 14,
} satisfies SettingOption;
const enumOpt = {
  ...base,
  key: 'a.enum',
  type: 'enum',
  choices: ['left', 'right'],
  default: 'left',
} satisfies SettingOption;
const listOpt = {
  ...base,
  key: 'a.list',
  type: 'string-list',
  default: [],
} satisfies SettingOption;
const strOpt = { ...base, key: 'a.str', type: 'string', default: '' } satisfies SettingOption;
const secretOpt = { ...base, key: 'a.secret', type: 'secret', default: '' } satisfies SettingOption;

describe('splitSetArgs', () => {
  it('treats empty and `?` as a list request', () => {
    expect(splitSetArgs('')).toEqual({ kind: 'list' });
    expect(splitSetArgs('   ')).toEqual({ kind: 'list' });
    expect(splitSetArgs('?')).toEqual({ kind: 'list' });
  });

  it('returns keyonly when no value follows the key', () => {
    expect(splitSetArgs('look.font.size')).toEqual({ kind: 'keyonly', key: 'look.font.size' });
  });

  it('takes the rest of the line as the value (no quoting needed)', () => {
    expect(splitSetArgs('look.font.family Input Mono, ui-monospace')).toEqual({
      kind: 'pair',
      key: 'look.font.family',
      rawValue: 'Input Mono, ui-monospace',
    });
  });

  it('strips one layer of surrounding quotes', () => {
    expect(splitSetArgs('k "a b c"')).toEqual({ kind: 'pair', key: 'k', rawValue: 'a b c' });
    expect(splitSetArgs("k 'a b'")).toEqual({ kind: 'pair', key: 'k', rawValue: 'a b' });
    // A one-sided quote is left intact.
    expect(splitSetArgs('k "a b')).toEqual({ kind: 'pair', key: 'k', rawValue: '"a b' });
  });
});

describe('coerceSettingValue', () => {
  it('coerces booleans from many spellings', () => {
    for (const t of ['true', 'on', 'YES', '1']) {
      expect(coerceSettingValue(boolOpt, t)).toEqual({ ok: true, value: true });
    }
    for (const f of ['false', 'off', 'No', '0']) {
      expect(coerceSettingValue(boolOpt, f)).toEqual({ ok: true, value: false });
    }
    expect(coerceSettingValue(boolOpt, 'maybe')).toMatchObject({ ok: false });
  });

  it('coerces and range-checks integers', () => {
    expect(coerceSettingValue(intOpt, '16')).toEqual({ ok: true, value: 16 });
    expect(coerceSettingValue(intOpt, '8')).toMatchObject({ ok: false });
    expect(coerceSettingValue(intOpt, '40')).toMatchObject({ ok: false });
    expect(coerceSettingValue(intOpt, '1.5')).toMatchObject({ ok: false });
    expect(coerceSettingValue(intOpt, 'abc')).toMatchObject({ ok: false });
  });

  // #1131: an int whose bound the server decides at runtime carries no max.
  it('checks only the floor of an integer with no registry max', () => {
    const open = { ...intOpt, key: 'a.open', max: undefined } satisfies SettingOption;
    expect(coerceSettingValue(open, '40')).toEqual({ ok: true, value: 40 });
    expect(coerceSettingValue(open, '8')).toEqual({
      ok: false,
      error: 'a.open must be at least 9',
    });
  });

  it('validates enums against their choices', () => {
    expect(coerceSettingValue(enumOpt, 'right')).toEqual({ ok: true, value: 'right' });
    expect(coerceSettingValue(enumOpt, 'up')).toEqual({
      ok: false,
      error: 'a.enum must be one of: left, right',
    });
  });

  it('splits string-lists on commas and trims, dropping empties', () => {
    expect(coerceSettingValue(listOpt, 'a, b ,c,')).toEqual({ ok: true, value: ['a', 'b', 'c'] });
    expect(coerceSettingValue(listOpt, '   ')).toEqual({ ok: true, value: [] });
  });

  it('passes strings, colors, and secrets through verbatim', () => {
    expect(coerceSettingValue(strOpt, "'Input Mono', monospace")).toEqual({
      ok: true,
      value: "'Input Mono', monospace",
    });
    expect(coerceSettingValue(secretOpt, 'sk-123')).toEqual({ ok: true, value: 'sk-123' });
  });
});

describe('formatSettingValue', () => {
  it('masks secrets rather than revealing them', () => {
    expect(formatSettingValue(secretOpt, 'sk-123')).toBe('(set)');
    expect(formatSettingValue(secretOpt, '')).toBe('(unset)');
  });

  it('renders booleans, lists, and empties readably', () => {
    expect(formatSettingValue(boolOpt, true)).toBe('true');
    expect(formatSettingValue(listOpt, ['a', 'b'])).toBe('a, b');
    expect(formatSettingValue(listOpt, [])).toBe('(empty)');
    expect(formatSettingValue(strOpt, '')).toBe('(empty)');
    expect(formatSettingValue(intOpt, 14)).toBe('14');
  });

  // The reverse of the Settings pane: the id is what `/set` takes back, so it stays the value.
  it('shows a labelled enum as id (Label), keeping the id typeable', () => {
    const labelled = {
      ...enumOpt,
      key: 'a.labelled',
      choices: ['all', 'none'],
      choiceLabels: { all: 'No filter', none: 'Hide all' },
    } satisfies SettingOption;
    expect(formatSettingValue(labelled, 'all')).toBe('all (No filter)');
    expect(formatSettingValue(labelled, 'none')).toBe('none (Hide all)');
  });

  it('leaves an unlabelled enum choice as the bare value', () => {
    // Both no choiceLabels at all and a partial map, which the registry allows.
    expect(formatSettingValue(enumOpt, 'left')).toBe('left');
    const partial = {
      ...enumOpt,
      key: 'a.partial',
      choiceLabels: { left: 'Left' },
    } satisfies SettingOption;
    expect(formatSettingValue(partial, 'right')).toBe('right');
  });
});

// #1768: `-buffer` / `-network` ahead of the key.
describe('splitScopeFlag', () => {
  it('takes a leading flag off the line', () => {
    expect(splitScopeFlag('-buffer chat.events none')).toEqual({
      where: 'buffer',
      rest: 'chat.events none',
    });
    expect(splitScopeFlag('  -NETWORK   chat.events')).toEqual({
      where: 'network',
      rest: '  chat.events',
    });
    expect(splitScopeFlag('-net')).toEqual({ where: 'network', rest: '' });
  });

  it('leaves a line with no flag, or a flag it does not know, as it was', () => {
    expect(splitScopeFlag('chat.events none')).toEqual({ where: null, rest: 'chat.events none' });
    expect(splitScopeFlag('-channel chat.events')).toEqual({
      where: null,
      rest: '-channel chat.events',
    });
    // Only ahead of the key: a value may start with a dash.
    expect(splitScopeFlag('away.auto.message -buffer')).toEqual({
      where: null,
      rest: 'away.auto.message -buffer',
    });
  });
});
