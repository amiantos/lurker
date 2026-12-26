// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { NUMBER_USAGE, parseGoCommand, parseNumberCommand } from './number.js';

describe('/number', () => {
  it('takes a whole number of up to nine digits', () => {
    expect(parseNumberCommand('3')).toEqual({ kind: 'set', number: 3 });
    expect(parseNumberCommand('  0 ')).toEqual({ kind: 'set', number: 0 });
    expect(parseNumberCommand('007')).toEqual({ kind: 'set', number: 7 });
    expect(parseNumberCommand('999999999')).toEqual({ kind: 'set', number: 999_999_999 });
  });

  it('with no argument takes the number away', () => {
    expect(parseNumberCommand('')).toEqual({ kind: 'clear' });
    expect(parseNumberCommand('   ')).toEqual({ kind: 'clear' });
  });

  it('lists', () => {
    expect(parseNumberCommand('list')).toEqual({ kind: 'list' });
    expect(parseNumberCommand('LS')).toEqual({ kind: 'list' });
  });

  it('refuses anything else', () => {
    for (const line of ['-1', '1.5', '1e3', 'three', '1 2', '1000000000', '#chan']) {
      expect(parseNumberCommand(line)).toEqual({ kind: 'error', message: NUMBER_USAGE });
    }
  });
});

describe('/go', () => {
  it('reads one number', () => {
    expect(parseGoCommand(' 12 ')).toBe(12);
    expect(parseGoCommand('0')).toBe(0);
  });

  it('reads nothing else', () => {
    for (const line of ['', 'twelve', '1 2', '-1', '#chan'])
      expect(parseGoCommand(line)).toBeNull();
  });
});
