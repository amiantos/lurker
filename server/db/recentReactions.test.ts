// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestDb } from '../test-utils/testApp.js';
import { RECENT_REACTIONS_KEPT } from '../../shared/reactions.js';

const testDb = setupTestDb('recent-reactions');

let recent: typeof import('./recentReactions.js');
let createUser: typeof import('./users.js').createUser;

beforeAll(async () => {
  recent = await import('./recentReactions.js');
  ({ createUser } = await import('./users.js'));
});

afterAll(() => testDb.cleanup());

describe('recent reactions', () => {
  it('lists newest first, and a reused value moves to the front', () => {
    const user = createUser('recent_a').id;
    expect(recent.listRecentReactions(user)).toEqual([]);
    // Same millisecond: the order must not depend on the clock.
    for (const value of ['👍', '🦴', 'lol'])
      expect(recent.recordRecentReaction(user, value)).toBe(true);
    expect(recent.listRecentReactions(user)).toEqual(['lol', '🦴', '👍']);
    expect(recent.recordRecentReaction(user, '👍')).toBe(true);
    expect(recent.listRecentReactions(user)).toEqual(['👍', 'lol', '🦴']);
  });

  it('reports no change for the value already in front', () => {
    const user = createUser('recent_b').id;
    recent.recordRecentReaction(user, '🎉');
    expect(recent.recordRecentReaction(user, '🎉')).toBe(false);
    expect(recent.listRecentReactions(user)).toEqual(['🎉']);
  });

  it('keeps only the newest few, per user', () => {
    const user = createUser('recent_c').id;
    const other = createUser('recent_d').id;
    recent.recordRecentReaction(other, 'theirs');
    const sent = Array.from({ length: RECENT_REACTIONS_KEPT + 5 }, (_, i) => `r${i}`);
    for (const value of sent) recent.recordRecentReaction(user, value);
    expect(recent.listRecentReactions(user)).toEqual(
      sent.toReversed().slice(0, RECENT_REACTIONS_KEPT),
    );
    expect(recent.listRecentReactions(other)).toEqual(['theirs']);
  });
});
