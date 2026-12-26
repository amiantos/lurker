// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import {
  bufferSortKey,
  flattenBufferOrder,
  flattenUnreadOrder,
  FRIENDS_GROUP_ID,
  FAVORITES_GROUP_ID,
  categoryGroupId,
  categoryIdOfGroup,
} from './bufferOrder.js';

// Pins are held as buffer ids; the fixtures name buffers, so each name gets one.
const bufferIds = new Map<string, number>();
function idOf(target: string): number {
  if (!bufferIds.has(target)) bufferIds.set(target, bufferIds.size + 1);
  return bufferIds.get(target)!;
}

function makeBuffers(byNetwork: Record<string, string[]>, unread: Record<string, number> = {}) {
  return {
    forNetwork: (id: string | number) =>
      (byNetwork[String(id)] || []).map((target) => ({
        key: `${id}::${target}`,
        target,
        id: idOf(target),
      })),
    // The fixtures spell a key out of the name, to read as what they list.
    findByTarget: (id: string | number, target: string) => ({ key: `${id}::${target}` }),
    byKey: (key: string) => (key in unread ? { unread: unread[key] } : null),
  };
}
function makePins(byNetwork: Record<string, string[]>) {
  return { forNetwork: (id: string | number) => byNetwork[String(id)]?.map(idOf) ?? null };
}

// Triple colon: the `::` separator, then the `:server:<id>` target.
const srvKey = (id: number) => `${id}:::server:${id}`;

describe('flattenBufferOrder', () => {
  it('orders each network: server first, pinned (stored order), then channels then DMs alphabetically', () => {
    const order = flattenBufferOrder({
      networks: [{ id: 1 }, { id: 2 }],
      buffers: makeBuffers({
        '1': ['#zeta', '#alpha', 'bob', 'amy', '#pinned', 'dm_pinned'],
        '2': ['#chan2'],
      }),
      pins: makePins({ '1': ['#pinned', 'dm_pinned'] }),
    });
    expect(order.map((e) => e.key)).toEqual([
      srvKey(1),
      '1::#pinned',
      '1::dm_pinned',
      '1::#alpha',
      '1::#zeta',
      '1::amy',
      '1::bob',
      srvKey(2),
      '2::#chan2',
    ]);
    expect(order.every((e) => e.groupId === e.networkId)).toBe(true);
  });

  it('ignores pinned targets that no longer exist as buffers', () => {
    const order = flattenBufferOrder({
      networks: [{ id: 1 }],
      buffers: makeBuffers({ '1': ['#real'] }),
      pins: makePins({ '1': ['#ghost', '#real'] }),
    });
    expect(order.map((e) => e.target)).toEqual([':server:1', '#real']);
  });

  it('injects the FRIENDS then FAVORITES sections first, under their group ids', () => {
    const order = flattenBufferOrder({
      networks: [{ id: 1 }],
      buffers: makeBuffers({ '1': ['#chan', '#fav', 'bob'] }),
      pins: makePins({}),
      favorites: {
        friends: [{ networkId: 1, target: 'bob' }],
        channels: [{ networkId: 1, target: '#fav' }],
        excludeKeys: new Set(['1::bob', '1::#fav']),
      },
    });
    expect(order.slice(0, 2)).toEqual([
      { networkId: 1, target: 'bob', key: '1::bob', groupId: FRIENDS_GROUP_ID },
      { networkId: 1, target: '#fav', key: '1::#fav', groupId: FAVORITES_GROUP_ID },
    ]);
    // Favorited buffers leave their real network, so they aren't walked twice.
    expect(order.filter((e) => e.groupId === 1).map((e) => e.target)).toEqual([
      ':server:1',
      '#chan',
    ]);
  });

  it("excludeKeys are buffer keys, in the buffer's own spelling", () => {
    const order = flattenBufferOrder({
      networks: [{ id: 1 }],
      buffers: makeBuffers({ '1': ['Bob'] }),
      pins: makePins({}),
      favorites: {
        friends: [{ networkId: 1, target: 'Bob' }],
        channels: [],
        excludeKeys: new Set(['1::Bob']),
      },
    });
    expect(order.filter((e) => e.groupId === 1).map((e) => e.target)).toEqual([':server:1']);
  });

  it('excludes favorited pins from the pinned walk too', () => {
    const order = flattenBufferOrder({
      networks: [{ id: 1 }],
      buffers: makeBuffers({ '1': ['#fav', '#pinned'] }),
      pins: makePins({ '1': ['#fav', '#pinned'] }),
      favorites: {
        friends: [],
        channels: [{ networkId: 1, target: '#fav' }],
        excludeKeys: new Set(['1::#fav']),
      },
    });
    expect(order.map((e) => e.key)).toEqual(['1::#fav', srvKey(1), '1::#pinned']);
  });

  // Custom categories (#1531).
  it('walks the categories after FAVORITES, each under its own group id', () => {
    const order = flattenBufferOrder({
      networks: [{ id: 1 }, { id: 2 }],
      buffers: makeBuffers({ '1': ['#chan', '#fav', '#work'], '2': ['#play', 'carol'] }),
      pins: makePins({ '1': ['#work'] }),
      favorites: {
        friends: [],
        channels: [{ networkId: 1, target: '#fav' }],
        categories: [
          {
            id: 4,
            buffers: [
              { networkId: 2, target: 'carol' },
              { networkId: 1, target: '#work' },
            ],
          },
          { id: 9, buffers: [{ networkId: 2, target: '#play' }] },
          { id: 12, buffers: [] },
        ],
        excludeKeys: new Set(['1::#fav', '1::#work', '2::carol', '2::#play']),
      },
    });
    expect(order.map((e) => [e.key, e.groupId])).toEqual([
      ['1::#fav', FAVORITES_GROUP_ID],
      ['2::carol', categoryGroupId(4)],
      ['1::#work', categoryGroupId(4)],
      ['2::#play', categoryGroupId(9)],
      [srvKey(1), 1],
      ['1::#chan', 1],
      [srvKey(2), 2],
    ]);
  });

  it('reads a category id back out of its group id, and only out of one', () => {
    expect(categoryIdOfGroup(categoryGroupId(42))).toBe(42);
    for (const other of [FRIENDS_GROUP_ID, FAVORITES_GROUP_ID, 7, 'group:category:x', '7']) {
      expect(categoryIdOfGroup(other)).toBeNull();
    }
  });
});

// #724: a bare `#` test files an `&`/`+`/`!` channel among the DMs and sorts it on its sigil.
describe('non-# channels sort as channels', () => {
  it('puts &, + and ! channels in the channel block, before DMs', () => {
    const order = flattenBufferOrder({
      networks: [{ id: 1 }],
      buffers: makeBuffers({ '1': ['bob', '&local', '#zeta', '+nomodes', 'amy', '!ABCDEsafe'] }),
      pins: makePins({}),
    });
    expect(order.map((e) => e.key)).toEqual([
      srvKey(1),
      // By name with the sigil stripped: ABCDEsafe, local, nomodes, zeta.
      '1::!ABCDEsafe',
      '1::&local',
      '1::+nomodes',
      '1::#zeta',
      '1::amy',
      '1::bob',
    ]);
  });

  it('sorts &local by its name, adjacent to #local', () => {
    const order = flattenBufferOrder({
      networks: [{ id: 1 }],
      buffers: makeBuffers({ '1': ['#apple', '&banana', '#cherry'] }),
      pins: makePins({}),
    });
    // A `#`-only strip sorts `&banana` on the literal `&`, ahead of `#apple`.
    expect(order.map((e) => e.key)).toEqual([srvKey(1), '1::#apple', '1::&banana', '1::#cherry']);
  });
});

describe('flattenUnreadOrder', () => {
  it('keeps only entries whose buffer has unread > 0, server pseudo-buffers included', () => {
    const args = {
      networks: [{ id: 1 }],
      buffers: makeBuffers(
        { '1': ['#busy', '#quiet'] },
        { '1::#busy': 3, '1::#quiet': 0, [srvKey(1)]: 1 },
      ),
      pins: makePins({}),
    };
    expect(flattenUnreadOrder(args).map((e) => e.key)).toEqual([srvKey(1), '1::#busy']);
  });
});

describe('bufferSortKey — DCC chats', () => {
  it('sorts a DCC chat under its peer nick', () => {
    expect(bufferSortKey('=Bob')).toBe('bob');
    expect(bufferSortKey('=alice')).toBe(bufferSortKey('alice'));
  });
});
