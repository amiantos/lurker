// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-pinned-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

let createUser: typeof import('./users.js').createUser;
let createNetwork: typeof import('./networks.js').createNetwork;
let ensureBuffer: typeof import('./buffers.js').ensureExists;
let pinned: typeof import('./pinnedBuffers.js');
let db: typeof import('./index.js').default;
let user: ReturnType<typeof import('./users.js').createUser>;
let net: ReturnType<typeof import('./networks.js').createNetwork>;
let net2: ReturnType<typeof import('./networks.js').createNetwork>;

function mkNet(userId: number, name: string) {
  return createNetwork(userId, { name, host: 'h', port: 6697, tls: true, nick: name });
}

beforeAll(async () => {
  ({ createUser } = await import('./users.js'));
  ({ createNetwork } = await import('./networks.js'));
  ({ ensureExists: ensureBuffer } = await import('./buffers.js'));
  pinned = await import('./pinnedBuffers.js');
  db = (await import('./index.js')).default;
  user = createUser('pin-alice');
  net = mkNet(user.id, 'libera');
  net2 = mkNet(user.id, 'oftc');
  // Pins are keyed by buffer_id, so every target must exist as a buffer first.
  for (const t of ['#a', '#b', '#c', '#d']) ensureBuffer(user.id, net!.id, t);
  ensureBuffer(user.id, net2!.id, '#meta');
});

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('pinBuffer / listPinnedForUserNetwork', () => {
  it('appends in pin order', () => {
    pinned.pinBuffer(user.id, net!.id, '#a');
    pinned.pinBuffer(user.id, net!.id, '#b');
    pinned.pinBuffer(user.id, net!.id, '#c');
    expect(pinned.listPinnedForUserNetwork(user.id, net!.id)).toEqual(['#a', '#b', '#c']);
  });

  it('is idempotent — pinning twice does not duplicate or move the entry', () => {
    pinned.pinBuffer(user.id, net!.id, '#a');
    expect(pinned.listPinnedForUserNetwork(user.id, net!.id)).toEqual(['#a', '#b', '#c']);
  });

  it('pinning an unknown target is a no-op', () => {
    expect(pinned.pinBuffer(user.id, net!.id, '#never-existed')).toEqual(['#a', '#b', '#c']);
  });
});

describe('unpinBuffer', () => {
  it('densely renumbers remaining rows so positions stay 0..n-1', () => {
    pinned.unpinBuffer(user.id, net!.id, '#b');
    // reorderPins relies on dense positions.
    expect(pinned.listPinnedForUserNetwork(user.id, net!.id)).toEqual(['#a', '#c']);
    // Unpinning the head forces a non-trivial renumber.
    pinned.pinBuffer(user.id, net!.id, '#d');
    pinned.unpinBuffer(user.id, net!.id, '#a');
    expect(pinned.listPinnedForUserNetwork(user.id, net!.id)).toEqual(['#c', '#d']);
  });
});

describe('reorderPins', () => {
  it('rewrites order on a matching set', () => {
    const next = pinned.reorderPins(user.id, net!.id, ['#d', '#c']);
    expect(next).toEqual(['#d', '#c']);
    expect(pinned.listPinnedForUserNetwork(user.id, net!.id)).toEqual(['#d', '#c']);
  });

  it('returns null when a requested target is not pinned', () => {
    expect(pinned.reorderPins(user.id, net!.id, ['#d', '#c', '#missing'])).toBeNull();
  });

  it('returns null on a duplicated target', () => {
    expect(pinned.reorderPins(user.id, net!.id, ['#d', '#d'])).toBeNull();
  });

  it('returns null on two casings of the same pin (they resolve to one buffer)', () => {
    expect(pinned.reorderPins(user.id, net!.id, ['#d', '#D'])).toBeNull();
  });

  // The client drops pins it can't render (closed/parted buffers, friend
  // primary DMs), so a drag reorders only a subset of the pinned set (#405).
  it('accepts a subset, reordering the supplied targets and keeping hidden pins after them', () => {
    // Fresh user/network so the suite-wide ordering above stays intact.
    const carol = createUser('pin-carol');
    const netC = mkNet(carol.id, 'c');
    for (const t of ['#visibleA', 'hiddenDM', '#visibleB']) ensureBuffer(carol.id, netC!.id, t);
    pinned.pinBuffer(carol.id, netC!.id, '#visibleA');
    pinned.pinBuffer(carol.id, netC!.id, 'hiddenDM');
    pinned.pinBuffer(carol.id, netC!.id, '#visibleB');

    const next = pinned.reorderPins(carol.id, netC!.id, ['#visibleB', '#visibleA']);
    expect(next).toEqual(['#visibleB', '#visibleA', 'hiddenDM']);
    expect(pinned.listPinnedForUserNetwork(carol.id, netC!.id)).toEqual([
      '#visibleB',
      '#visibleA',
      'hiddenDM',
    ]);
  });
});

describe('unpinBufferCaseInsensitive', () => {
  it('removes a pin whose stored casing differs from the requested target', () => {
    const dave = createUser('pin-dave');
    const netD = mkNet(dave.id, 'd');
    ensureBuffer(dave.id, netD!.id, '#Channel');
    ensureBuffer(dave.id, netD!.id, '#other');
    pinned.pinBuffer(dave.id, netD!.id, '#Channel');
    pinned.pinBuffer(dave.id, netD!.id, '#other');

    // close-buffer arrives with the server's lowercased casing.
    const next = pinned.unpinBufferCaseInsensitive(dave.id, netD!.id, '#channel');
    expect(next).toEqual(['#other']);
    expect(pinned.listPinnedForUserNetwork(dave.id, netD!.id)).toEqual(['#other']);
  });

  it('case variants resolve to ONE pin — a twin row is unrepresentable', () => {
    const frank = createUser('pin-frank');
    const netF = mkNet(frank.id, 'f');
    ensureBuffer(frank.id, netF!.id, '#Channel');
    ensureBuffer(frank.id, netF!.id, '#kept');
    pinned.pinBuffer(frank.id, netF!.id, '#Channel');
    pinned.pinBuffer(frank.id, netF!.id, '#channel');
    pinned.pinBuffer(frank.id, netF!.id, '#kept');
    expect(pinned.listPinnedForUserNetwork(frank.id, netF!.id)).toEqual(['#Channel', '#kept']);

    const next = pinned.unpinBufferCaseInsensitive(frank.id, netF!.id, '#CHANNEL');
    expect(next).toEqual(['#kept']);
    const rows = db
      .prepare(
        `SELECT b.target AS target, p.position AS position
         FROM pinned_buffers p JOIN buffers b ON b.id = p.buffer_id
         WHERE p.user_id = ? AND p.network_id = ?`,
      )
      .all(frank.id, netF!.id) as Array<{ target: string; position: number }>;
    expect(rows).toEqual([{ target: '#kept', position: 0 }]);
  });

  it('returns null when nothing matches so the caller can skip the broadcast', () => {
    const erin = createUser('pin-erin');
    const netE = mkNet(erin.id, 'e');
    ensureBuffer(erin.id, netE!.id, '#kept');
    ensureBuffer(erin.id, netE!.id, '#nope'); // exists but isn't pinned
    pinned.pinBuffer(erin.id, netE!.id, '#kept');
    expect(pinned.unpinBufferCaseInsensitive(erin.id, netE!.id, '#nope')).toBeNull();
    expect(pinned.unpinBufferCaseInsensitive(erin.id, netE!.id, '#gone')).toBeNull();
    expect(pinned.listPinnedForUserNetwork(erin.id, netE!.id)).toEqual(['#kept']);
  });
});

describe('listPinnedForUser', () => {
  it('groups by network id', () => {
    pinned.pinBuffer(user.id, net2!.id, '#meta');
    const grouped = pinned.listPinnedForUser(user.id);
    expect(grouped.get(net!.id)).toEqual(['#d', '#c']);
    expect(grouped.get(net2!.id)).toEqual(['#meta']);
  });
});

describe('listPinnedWithIds — the pins-changed dual payload', () => {
  it('stays parallel-indexed with the name list across pin/unpin/reorder', async () => {
    const grace = createUser('pin-grace');
    const netG = mkNet(grace.id, 'g');
    for (const t of ['#one', '#two', '#three']) ensureBuffer(grace.id, netG!.id, t);
    pinned.pinBuffer(grace.id, netG!.id, '#one');
    pinned.pinBuffer(grace.id, netG!.id, '#two');
    pinned.pinBuffer(grace.id, netG!.id, '#three');

    const buffers = await import('./buffers.js');
    const check = () => {
      const rows = pinned.listPinnedWithIds(grace.id, netG!.id);
      expect(rows.map((r) => r.target)).toEqual(
        pinned.listPinnedForUserNetwork(grace.id, netG!.id),
      );
      for (const row of rows) {
        expect(buffers.getBuffer(grace.id, netG!.id, row.target)!.id).toBe(row.bufferId);
      }
    };

    check();
    pinned.reorderPins(grace.id, netG!.id, ['#three', '#one', '#two']);
    check();
    pinned.unpinBuffer(grace.id, netG!.id, '#one');
    check();
    expect(pinned.listPinnedForUserNetwork(grace.id, netG!.id)).toEqual(['#three', '#two']);
  });
});

describe('pinsChangedFrame (wsHub)', () => {
  it('ships pinned[] and pinnedIds[] parallel-indexed from one read', async () => {
    const henry = createUser('pin-henry');
    const netH = mkNet(henry.id, 'h');
    for (const t of ['#a', '#b']) ensureBuffer(henry.id, netH!.id, t);
    pinned.pinBuffer(henry.id, netH!.id, '#a');
    pinned.pinBuffer(henry.id, netH!.id, '#b');

    const { pinsChangedFrame } = await import('../services/ws/wsHub.js');
    const buffers = await import('./buffers.js');
    const frame = pinsChangedFrame(henry.id, netH!.id);
    expect(frame.kind).toBe('pins-changed');
    expect(frame.pinned).toEqual(['#a', '#b']);
    expect(frame.pinnedIds).toEqual([
      buffers.getBuffer(henry.id, netH!.id, '#a')!.id,
      buffers.getBuffer(henry.id, netH!.id, '#b')!.id,
    ]);
  });
});
