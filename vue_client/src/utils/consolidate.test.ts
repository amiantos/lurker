// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from 'vitest';
import type { ConsolidationGroup } from '../../../shared/consolidate.js';
import { limitPhrase, modePhrase } from './consolidate.js';

function group(kind: ConsolidationGroup['kind'], letter: string, names = 1): ConsolidationGroup {
  return {
    kind,
    letter,
    visible: Array.from({ length: names }, (_, i) => ({ nick: `n${i}` })),
    hidden: 0,
  };
}

describe('modePhrase', () => {
  it('has words for each of the four kinds', () => {
    expect(modePhrase(group('modeGranted', 'o'))).toBe(' was opped');
    expect(modePhrase(group('modeRevoked', 'o'))).toBe(' was deopped');
    expect(modePhrase(group('modeBriefly', 'v'))).toBe(' was briefly voiced');
    expect(modePhrase(group('modeRegranted', 'o'))).toBe(' was opped again');
  });

  it('agrees with the number of names, counting the hidden ones', () => {
    expect(modePhrase(group('modeGranted', 'v', 2))).toBe(' were voiced');
    expect(modePhrase({ ...group('modeRegranted', 'o'), hidden: 3 })).toBe(' were opped again');
  });

  it('falls back to the token for a letter it has no verb for', () => {
    expect(modePhrase(group('modeGranted', 'a'))).toBe(' was given +a');
    expect(modePhrase(group('modeRevoked', 'a', 2))).toBe(' lost +a');
    expect(modePhrase(group('modeBriefly', 'a'))).toBe(' was briefly given +a');
    expect(modePhrase(group('modeRegranted', 'a', 2))).toBe(' were given +a again');
  });
});

describe('limitPhrase', () => {
  it('says where the limit ended up', () => {
    expect(limitPhrase({ kind: 'limitSet', visible: [], hidden: 0, value: '407' })).toBe(
      'user limit set to 407',
    );
    expect(limitPhrase({ kind: 'limitSet', visible: [], hidden: 0 })).toBe('user limit set');
    expect(limitPhrase({ kind: 'limitRemoved', visible: [], hidden: 0 })).toBe(
      'user limit removed',
    );
  });
});

describe('with the words turned off (#1656)', () => {
  it('writes a folded change as its mode, first and last', () => {
    expect(modePhrase(group('modeGranted', 'o'), false)).toBe(' +o');
    expect(modePhrase(group('modeRevoked', 'v', 2), false)).toBe(' -v');
    expect(modePhrase(group('modeBriefly', 'v'), false)).toBe(' +v-v');
    expect(modePhrase(group('modeRegranted', 'a'), false)).toBe(' -a+a');
  });

  it('writes the user limit as its mode', () => {
    expect(limitPhrase({ kind: 'limitSet', visible: [], hidden: 0, value: '407' }, false)).toBe(
      '+l 407',
    );
    expect(limitPhrase({ kind: 'limitSet', visible: [], hidden: 0 }, false)).toBe('+l');
    expect(limitPhrase({ kind: 'limitRemoved', visible: [], hidden: 0 }, false)).toBe('-l');
  });
});
