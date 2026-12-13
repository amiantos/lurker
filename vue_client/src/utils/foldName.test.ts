// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../stores/networks.js';
import { sameNameLoose } from './foldName.js';

describe('sameNameLoose', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('joins what the network folds, and what differs only by letter case', () => {
    useNetworksStore().applyCasemapping({ networkId: 1, casemapping: 'rfc1459' });
    expect(sameNameLoose(1, 'foo[m]', 'FOO{M}')).toBe(true);
    useNetworksStore().applyCasemapping({ networkId: 2, casemapping: 'ascii' });
    expect(sameNameLoose(2, 'Élan', 'élan')).toBe(true);
    expect(sameNameLoose(2, 'foo[m]', 'foo{m}')).toBe(false);
    expect(sameNameLoose(2, '', 'x')).toBe(false);
  });
});
