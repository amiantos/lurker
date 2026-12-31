// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A setting set for one network or one buffer (#1768): which value a read
// gets, what a write refuses, and what happens to the rows when the network or
// buffer goes.

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type * as SettingsServiceModule from './settingsService.js';
import { REGISTRY } from '../../shared/settingsRegistry.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-scoped-settings-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

let service: typeof SettingsServiceModule.default;
let effectiveSetting: typeof SettingsServiceModule.effectiveSetting;
let cachedSetting: typeof SettingsServiceModule.cachedSetting;
let db: typeof import('../db/index.js').default;
let buffers: typeof import('../db/buffers.js');
let networks: typeof import('../db/networks.js');
let scopedDb: typeof import('../db/scopedSettings.js');
let rename: typeof import('../db/renameBuffer.js');
let createUser: typeof import('../db/users.js').createUser;

let userId: number;
let otherId: number;
let netId: number;
let otherNetId: number;
let seq = 0;

// A buffer-scoped enum, a buffer-scoped bool and the network-only key.
const EVENTS = 'chat.events';
const TYPING = 'chat.send_typing_notifications';
const NOTICES = 'chat.notice_buffer';

function net(owner: number): number {
  return networks.createNetwork(owner, {
    name: `n${++seq}`,
    host: 'h',
    port: 6697,
    tls: true,
    nick: 'me',
  })!.id;
}

function buffer(networkId: number, target: string, owner = userId): number {
  return buffers.ensureOpen(owner, networkId, target).record.id;
}

beforeAll(async () => {
  ({ default: db } = await import('../db/index.js'));
  buffers = await import('../db/buffers.js');
  networks = await import('../db/networks.js');
  scopedDb = await import('../db/scopedSettings.js');
  rename = await import('../db/renameBuffer.js');
  ({ createUser } = await import('../db/users.js'));
  const mod = await import('./settingsService.js');
  service = mod.default;
  effectiveSetting = mod.effectiveSetting;
  cachedSetting = mod.cachedSetting;
  userId = createUser('scoped-alice').id;
  otherId = createUser('scoped-bob').id;
  otherNetId = net(otherId);
});

beforeEach(() => {
  db.prepare('DELETE FROM user_settings WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM networks WHERE user_id = ?').run(userId);
  netId = net(userId);
});

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('the registry', () => {
  it('gives no themed key a scope', () => {
    expect(REGISTRY.filter((o) => o.themed && o.scope).map((o) => o.key)).toEqual([]);
  });
});

describe('which value a read gets', () => {
  // The default is 'all'. Each layer sets a value the one below it does not
  // have, so a read that skipped a layer cannot pass.
  for (const global of [false, true]) {
    for (const network of [false, true]) {
      for (const here of [false, true]) {
        it(`global ${global}, network ${network}, buffer ${here}`, () => {
          const bufferId = buffer(netId, '#here');
          const below = network ? 'none' : global ? 'smart' : 'all';
          const bufferValue = below === 'none' ? 'smart' : 'none';
          const want = here ? bufferValue : below;
          if (global) service.update(userId, { [EVENTS]: 'smart' });
          if (network) service.updateScoped(userId, { networkId: netId }, { [EVENTS]: 'none' });
          if (here) service.updateScoped(userId, { bufferId }, { [EVENTS]: bufferValue });
          expect(effectiveSetting(userId, EVENTS, { networkId: netId, bufferId })).toBe(want);
          expect(cachedSetting(userId, EVENTS, { networkId: netId, bufferId })).toBe(want);
        });
      }
    }
  }

  it('keeps a value set elsewhere out of another buffer and another network', () => {
    const here = buffer(netId, '#here');
    const there = buffer(netId, '#there');
    const elsewhere = net(userId);
    service.updateScoped(userId, { bufferId: here }, { [TYPING]: false });
    service.updateScoped(userId, { networkId: netId }, { [EVENTS]: 'none' });
    expect(effectiveSetting(userId, TYPING, { networkId: netId, bufferId: here })).toBe(false);
    expect(effectiveSetting(userId, TYPING, { networkId: netId, bufferId: there })).toBe(true);
    expect(effectiveSetting(userId, EVENTS, { networkId: elsewhere })).toBe('all');
    expect(effectiveSetting(userId, TYPING)).toBe(true);
    expect(effectiveSetting(userId, EVENTS)).toBe('all');
  });

  it('keeps a value equal to the one it would inherit, so it holds when that changes', () => {
    const bufferId = buffer(netId, '#here');
    const res = service.updateScoped(userId, { bufferId }, { [TYPING]: true });
    expect(res.ok && res.scoped.buffers[bufferId]).toEqual({ [TYPING]: true });
    service.update(userId, { [TYPING]: false });
    expect(effectiveSetting(userId, TYPING, { networkId: netId, bufferId })).toBe(true);
  });

  it('a reset returns the key to what it inherits', () => {
    const bufferId = buffer(netId, '#here');
    service.updateScoped(userId, { networkId: netId }, { [EVENTS]: 'none' });
    service.updateScoped(userId, { bufferId }, { [EVENTS]: 'all' });
    const res = service.updateScoped(userId, { bufferId }, {}, [EVENTS]);
    expect(res.ok && res.scoped.buffers[bufferId]).toBeUndefined();
    expect(effectiveSetting(userId, EVENTS, { networkId: netId, bufferId })).toBe('none');
  });

  it('the cache follows a write', () => {
    const scope = { networkId: netId };
    expect(cachedSetting(userId, NOTICES, scope)).toBe('auto');
    service.updateScoped(userId, scope, { [NOTICES]: 'server' });
    expect(cachedSetting(userId, NOTICES, scope)).toBe('server');
    service.updateScoped(userId, scope, {}, [NOTICES]);
    expect(cachedSetting(userId, NOTICES, scope)).toBe('auto');
  });
});

describe('what a write refuses', () => {
  it('a key with no scope, at either level', () => {
    const bufferId = buffer(netId, '#here');
    for (const target of [{ networkId: netId }, { bufferId }]) {
      const res = service.updateScoped(userId, target, { 'look.font.size': 16 });
      expect(res).toMatchObject({ ok: false, key: 'look.font.size' });
      expect(service.updateScoped(userId, target, {}, ['look.font.size']).ok).toBe(false);
    }
  });

  it('a network-only key on a buffer', () => {
    const bufferId = buffer(netId, '#here');
    expect(service.updateScoped(userId, { bufferId }, { [NOTICES]: 'server' })).toMatchObject({
      ok: false,
      error: `${NOTICES} cannot be set for one buffer`,
    });
    expect(service.updateScoped(userId, { networkId: netId }, { [NOTICES]: 'server' }).ok).toBe(
      true,
    );
  });

  it('an invalid value, and writes nothing of the request', () => {
    const bufferId = buffer(netId, '#here');
    const res = service.updateScoped(userId, { bufferId }, { [TYPING]: false, [EVENTS]: 'loud' });
    expect(res).toMatchObject({ ok: false, key: EVENTS });
    expect(scopedDb.getScopedSettings(userId).buffers[bufferId]).toBeUndefined();
  });

  it("another user's network or buffer, and one that does not exist", () => {
    const theirs = buffer(otherNetId, '#theirs', otherId);
    expect(service.updateScoped(userId, { bufferId: theirs }, { [TYPING]: false })).toEqual({
      ok: false,
      error: 'unknown buffer',
    });
    expect(service.updateScoped(userId, { networkId: otherNetId }, { [EVENTS]: 'all' })).toEqual({
      ok: false,
      error: 'unknown network',
    });
    expect(service.updateScoped(userId, { bufferId: 999999 }, { [TYPING]: false }).ok).toBe(false);
    expect(scopedDb.getScopedSettings(otherId)).toEqual({ networks: {}, buffers: {} });
  });
});

describe('the frame', () => {
  it('names the scope, the changes and the keys cleared', () => {
    const bufferId = buffer(netId, '#here');
    const seen: unknown[] = [];
    const listen = (e: unknown) => seen.push(e);
    service.on('scoped-event', listen);
    service.updateScoped(userId, { bufferId }, { [TYPING]: false });
    service.updateScoped(userId, { networkId: netId }, {}, [EVENTS]);
    service.off('scoped-event', listen);
    expect(seen).toEqual([
      { userId, bufferId, changes: { [TYPING]: false }, resets: [] },
      { userId, networkId: netId, changes: {}, resets: [EVENTS] },
    ]);
  });
});

describe('when the network or buffer goes', () => {
  it('a server buffer and the system buffer take a value', () => {
    const server = buffers.ensureServerBuffer(netId)!.id;
    const system = buffers.ensureSystemBuffer(userId).id;
    expect(service.updateScoped(userId, { bufferId: server }, { [EVENTS]: 'all' }).ok).toBe(true);
    expect(service.updateScoped(userId, { bufferId: system }, { [EVENTS]: 'all' }).ok).toBe(true);
    service.updateScoped(userId, { bufferId: system }, {}, [EVENTS]);
  });

  it('closing a buffer keeps its values; deleting the network drops them all', () => {
    const bufferId = buffer(netId, '#here');
    service.updateScoped(userId, { bufferId }, { [TYPING]: false });
    service.updateScoped(userId, { networkId: netId }, { [EVENTS]: 'none' });
    buffers.close(userId, netId, '#here');
    expect(scopedDb.getScopedSettings(userId).buffers[bufferId]).toEqual({ [TYPING]: false });
    networks.deleteNetwork(netId, userId);
    expect(scopedDb.getScopedSettings(userId)).toEqual({ networks: {}, buffers: {} });
  });

  it('a merge moves a value to the survivor, which keeps its own', () => {
    const from = buffer(netId, '#old');
    const into = buffer(netId, '#new');
    service.updateScoped(userId, { bufferId: from }, { [TYPING]: false, [EVENTS]: 'all' });
    service.updateScoped(userId, { bufferId: into }, { [EVENTS]: 'none' });
    const res = rename.mergeBuffers(userId, from, into);
    expect('refused' in res).toBe(false);
    expect(scopedDb.getScopedSettings(userId).buffers).toEqual({
      [into]: { [TYPING]: false, [EVENTS]: 'none' },
    });
  });
});
