// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestDb } from '../test-utils/testApp.js';
import { TOP_REACTIONS_SENT } from '../../shared/reactions.js';

const testDb = setupTestDb('reaction-use');

let use: typeof import('./reactionUse.js');
let db: typeof import('./index.js').default;
let createUser: typeof import('./users.js').createUser;
let createNetwork: typeof import('./networks.js').createNetwork;

beforeAll(async () => {
  use = await import('./reactionUse.js');
  db = (await import('./index.js')).default;
  ({ createUser } = await import('./users.js'));
  ({ createNetwork } = await import('./networks.js'));
});

afterAll(() => testDb.cleanup());

// Each a second after the last, so the order never rests on the clock.
let clock = Date.parse('2026-06-01T00:00:00.000Z');
const at = () => new Date((clock += 1000)).toISOString();
const send = (user: number, ...values: string[]) =>
  values.map((v) => use.countReactionUse(user, v, false, at()));

describe('reaction use', () => {
  it('lists the most used first, the later-used of two equals leading', () => {
    const user = createUser('use_a').id;
    expect(use.listTopReactions(user)).toEqual([]);
    expect(send(user, '👍', '🦴', 'lol')).toEqual([true, true, true]);
    expect(use.listTopReactions(user)).toEqual(['lol', '🦴', '👍']);
    send(user, '🦴', '🦴', '👍');
    expect(use.listTopReactions(user)).toEqual(['🦴', '👍', 'lol']);
  });

  it('says whether the list changed', () => {
    const user = createUser('use_b').id;
    expect(send(user, '🎉', '🎉', '🦴')).toEqual([true, false, true]);
    // Still behind 🎉, and still second.
    expect(use.countReactionUse(user, '🎉')).toBe(false);
    expect(use.listTopReactions(user)).toEqual(['🎉', '🦴']);
  });

  it('uncounts a take-back, and forgets a value at none', () => {
    const user = createUser('use_c').id;
    send(user, '🎉', '🎉', '🦴', '🦴', '🦴');
    expect(use.countReactionUse(user, '🦴', true)).toBe(false);
    expect(use.countReactionUse(user, '🦴', true)).toBe(true);
    expect(use.listTopReactions(user)).toEqual(['🎉', '🦴']);
    expect(use.countReactionUse(user, '🦴', true)).toBe(true);
    expect(use.listTopReactions(user)).toEqual(['🎉']);
    // One never counted, made before counting began or from another client.
    expect(use.countReactionUse(user, '🌮', true)).toBe(false);
    expect(use.listTopReactions(user)).toEqual(['🎉']);
  });

  it('does not let a reaction replayed from history pass for a newer use', () => {
    const user = createUser('use_replay').id;
    use.countReactionUse(user, '🎉', false, '2026-03-02T00:00:00.000Z');
    use.countReactionUse(user, '🦴', false, '2026-03-01T00:00:00.000Z');
    expect(use.listTopReactions(user)).toEqual(['🎉', '🦴']);
    // An older use of 🎉 arriving late does not move its time back either.
    use.countReactionUse(user, '🦴', false, '2026-03-03T00:00:00.000Z');
    use.countReactionUse(user, '🎉', false, '2026-02-01T00:00:00.000Z');
    expect(use.listTopReactions(user)).toEqual(['🦴', '🎉']);
  });

  it('sends only the top few and keeps every count, per user', () => {
    const user = createUser('use_d').id;
    const other = createUser('use_e').id;
    send(other, 'theirs');
    const sent = Array.from({ length: TOP_REACTIONS_SENT + 5 }, (_, i) => `r${i}`);
    send(user, ...sent);
    expect(use.listTopReactions(user)).toEqual(sent.toReversed().slice(0, TOP_REACTIONS_SENT));
    // An old one still climbs: its count was kept.
    send(user, 'r0', 'r0');
    expect(use.listTopReactions(user)[0]).toBe('r0');
    expect(use.listTopReactions(other)).toEqual(['theirs']);
  });
});

describe('seedReactionUse', () => {
  it("counts each user's own standing reactions from stored history", async () => {
    const { seedReactionUse } = await import('./seedReactionUse.js');
    const { ensureExists } = await import('./buffers.js');
    const { resolveBuffer } = await import('./bufferResolve.js');
    const net = (uid: number, name: string) =>
      createNetwork(uid, { name, host: 'h', port: 6697, tls: true, nick: 'me' })!.id;
    const alice = createUser('seed_alice').id;
    const bob = createUser('seed_bob').id;
    const nets = { a1: net(alice, 'one'), a2: net(alice, 'two'), b: net(bob, 'theirs') };
    let line = 0;
    const react = (
      networkId: number,
      userId: number,
      value: string,
      time: string,
      opts: { self?: boolean; removed?: boolean } = {},
    ) => {
      ensureExists(userId, networkId, '#room');
      const bufferId = resolveBuffer(userId, networkId, '#room')!.id;
      const messageId = db
        .prepare(
          `INSERT INTO messages (buffer_id, network_id, target, time, type, text)
           VALUES (?, ?, '#room', ?, 'message', ?)`,
        )
        .run(bufferId, networkId, time, `line ${line++}`).lastInsertRowid;
      db.prepare(
        `INSERT INTO message_reactions
           (message_id, network_id, nick, nick_folded, value, self, to_self, time, removed_at)
         VALUES (?, ?, 'n', 'n', ?, ?, 0, ?, ?)`,
      ).run(
        messageId,
        networkId,
        value,
        opts.self === false ? 0 : 1,
        time,
        opts.removed ? time : null,
      );
    };
    react(nets.a1, alice, '🦴', '2026-01-01T00:00:00.000Z');
    react(nets.a2, alice, '🦴', '2026-01-03T00:00:00.123Z');
    react(nets.a1, alice, '🎉', '2026-01-02T00:00:00.000Z');
    react(nets.a1, alice, '👍', '2026-01-04T00:00:00.000Z');
    // Not counted: somebody else's, and one taken back.
    react(nets.a1, alice, '🌮', '2026-01-05T00:00:00.000Z', { self: false });
    react(nets.a1, alice, '🔥', '2026-01-05T00:00:00.000Z', { removed: true });
    react(nets.b, bob, '🚀', '2026-01-01T00:00:00.000Z');
    // A count made since is kept, not replaced.
    use.countReactionUse(bob, '🎸');

    seedReactionUse(db);
    expect(use.listTopReactions(alice)).toEqual(['🦴', '👍', '🎉']);
    expect(use.listTopReactions(bob)).toEqual(['🎸', '🚀']);
    const row = db
      .prepare(`SELECT uses, used_at AS usedAt FROM reaction_use WHERE user_id = ? AND value = ?`)
      .get(alice, '🦴');
    expect(row).toEqual({ uses: 2, usedAt: Date.parse('2026-01-03T00:00:00.123Z') });
  });
});
