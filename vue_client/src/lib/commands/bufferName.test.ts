// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { parseNameCommand } from './bufferName.js';

describe('/name (#1698)', () => {
  it('takes the rest of the line as the name, inner spacing kept', () => {
    expect(parseNameCommand('  Side  room ')).toEqual({ op: 'set', value: 'Side  room' });
    expect(parseNameCommand('#other')).toEqual({ op: 'set', value: '#other' });
  });

  it('alone takes the name away', () => {
    expect(parseNameCommand('')).toEqual({ op: 'reset' });
    expect(parseNameCommand('   ')).toEqual({ op: 'reset' });
  });

  it('refuses what the server would drop without a word', () => {
    expect(parseNameCommand('x'.repeat(65))).toEqual({
      error: '/name: a name is at most 64 characters',
    });
    for (const blank of ['\x02\x0f', '\u200b\u2060', '\x02\ufeff']) {
      expect(parseNameCommand(blank)).toEqual({ error: '/name: that name would print nothing' });
    }
    expect(parseNameCommand('x'.repeat(64))).toMatchObject({ op: 'set' });
  });
});
