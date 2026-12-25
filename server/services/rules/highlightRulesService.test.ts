// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { User } from '../../db/users.js';
import type { Network } from '../../db/networks.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-test-hl-rules-service-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');

let highlightRulesService: typeof import('./highlightRulesService.js').default;
let createUser: typeof import('../../db/users.js').createUser;
let createNetwork: typeof import('../../db/networks.js').createNetwork;
let user: User;
let net: Network;

beforeAll(async () => {
  ({ createUser } = await import('../../db/users.js'));
  ({ createNetwork } = await import('../../db/networks.js'));
  highlightRulesService = (await import('./highlightRulesService.js')).default;
  user = createUser('hrs-alice');
  net = createNetwork(user.id, {
    name: 'libera',
    host: 'h',
    port: 6697,
    tls: true,
    nick: 'a',
  }) as Network;
});

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('create', () => {
  it('validates pattern presence + length', () => {
    expect(highlightRulesService.create(user.id, { pattern: '' }).ok).toBe(false);
    expect(highlightRulesService.create(user.id, { pattern: 'x'.repeat(300) }).ok).toBe(false);
    expect(highlightRulesService.create(user.id, { pattern: 'review' }).ok).toBe(true);
  });

  it('validates kind', () => {
    const res = highlightRulesService.create(user.id, { pattern: 'x', kind: 'fuzzy' });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/substr, full, glob, or regex/);
  });

  it('rejects an invalid regex up front', () => {
    const res = highlightRulesService.create(user.id, { pattern: '[bad', kind: 'regex' });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/invalid regex/);
  });

  it('accepts channels as an array or a CSV/space string', () => {
    const arr = highlightRulesService.create(user.id, { pattern: 'a', channels: ['#Ops', '#dev'] });
    expect(arr.ok && arr.rule!.channels).toEqual(['#ops', '#dev']);
    const csv = highlightRulesService.create(user.id, { pattern: 'b', channels: '#ops, #dev' });
    expect(csv.ok && csv.rule!.channels).toEqual(['#ops', '#dev']);
  });

  it('scopes to an owned network but rejects an unknown/foreign one', () => {
    const ok = highlightRulesService.create(user.id, { pattern: 'c', networkId: net.id });
    expect(ok.ok && ok.rule!.networkIds).toEqual([net.id]);
    // nonexistent id
    expect(highlightRulesService.create(user.id, { pattern: 'd', networkId: 999999 }).ok).toBe(
      false,
    );
    // another user's network
    const bob = createUser('hrs-bob');
    const bobNet = createNetwork(bob.id, {
      name: 'oftc',
      host: 'h',
      port: 6697,
      tls: true,
      nick: 'b',
    }) as Network;
    expect(highlightRulesService.create(user.id, { pattern: 'e', networkId: bobNet.id }).ok).toBe(
      false,
    );
  });
});

describe('update', () => {
  it('404s on unknown rules', () => {
    const res = highlightRulesService.update(999999, user.id, { enabled: false });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.status).toBe(404);
  });

  it('refuses to edit any field (incl. enabled) on an auto-managed rule', () => {
    const auto = highlightRulesService.upsertAutoNickRule(user.id, net.id, 'alice')!;
    expect(highlightRulesService.update(auto.id, user.id, { pattern: 'new' }).ok).toBe(false);
    expect(highlightRulesService.update(auto.id, user.id, { kind: 'regex' }).ok).toBe(false);
    expect(highlightRulesService.update(auto.id, user.id, { case_sensitive: true }).ok).toBe(false);
    // Auto rules are fully system-managed: enable/disable and re-scope are locked too.
    expect(highlightRulesService.update(auto.id, user.id, { enabled: false }).ok).toBe(false);
    expect(highlightRulesService.update(auto.id, user.id, { networkId: null }).ok).toBe(false);
  });

  it('re-scopes a user rule global↔network in one update', () => {
    const created = highlightRulesService.create(user.id, { pattern: 'movable' });
    const id = created.ok ? created.rule!.id : 0;
    const toNet = highlightRulesService.update(id, user.id, { networkId: net.id });
    expect(toNet.ok && toNet.rule!.networkIds).toEqual([net.id]);
    const toGlobal = highlightRulesService.update(id, user.id, { networkId: null });
    expect(toGlobal.ok && toGlobal.rule!.networkIds).toEqual([]);
    // re-scope to an unknown network is rejected (not an FK 500)
    const bad = highlightRulesService.update(id, user.id, { networkId: 999999 });
    expect(bad.ok).toBe(false);
  });

  it('validates regex on update when kind changes to regex', () => {
    const created = highlightRulesService.create(user.id, { pattern: 'plain', kind: 'plain' });
    const ruleId = created.ok ? created.rule!.id : 0;
    const res = highlightRulesService.update(ruleId, user.id, { kind: 'regex', pattern: '[bad' });
    expect(res.ok).toBe(false);
  });
});

describe('remove', () => {
  it('404 on unknown', () => {
    expect(highlightRulesService.remove(999999, user.id).ok).toBe(false);
  });

  it('refuses to remove an auto-managed rule directly', () => {
    const auto = highlightRulesService.upsertAutoNickRule(user.id, net.id, 'auto-only')!;
    const res = highlightRulesService.remove(auto.id, user.id);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/auto-managed/);
  });
});

describe('getCompiled (caching)', () => {
  it('returns a compiled engine and caches across calls until invalidated', () => {
    const before = highlightRulesService.getCompiled(user.id, net.id);
    const cached = highlightRulesService.getCompiled(user.id, net.id);
    expect(cached).toBe(before);
    // Create a new rule → cache invalidated.
    highlightRulesService.create(user.id, { pattern: 'fresh' });
    const after = highlightRulesService.getCompiled(user.id, net.id);
    expect(after).not.toBe(before);
  });
});

describe('upsertAutoNickRule', () => {
  it('returns null for empty nick', () => {
    expect(highlightRulesService.upsertAutoNickRule(user.id, net.id, '')).toBeNull();
  });
});
