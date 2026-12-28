// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// State that lives outside the stores has to be named in resetSession, or it
// is handed to the next account to sign in on this page.

import { describe, it, expect, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { resetSession } from './useSessionReset.js';
import { expandedRuns } from './expandedRuns.js';
import { useBufferNumbersStore } from '../stores/bufferNumbers.js';
import { useTopReactionsStore } from '../stores/topReactions.js';

describe('resetSession', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('folds the event summaries the last account had opened (#1525)', () => {
    expandedRuns.value = [new Set([101, 102])];
    resetSession();
    expect(expandedRuns.value).toEqual([]);
  });

  it("drops the last account's numbered buffers and most used reactions", () => {
    useBufferNumbersStore().apply([{ bufferId: 4, number: 1 }]);
    useTopReactionsStore().apply(['🦴']);
    resetSession();
    expect(useBufferNumbersStore().entries).toEqual([]);
    expect(useTopReactionsStore().values).toEqual([]);
  });
});
