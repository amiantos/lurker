// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { LurkerTestAgent } from '../test-utils/testApp.js';
import type { Express } from 'express';
import {
  setupTestDb,
  createTestApp,
  createAuthedAgent,
  createAnonAgent,
} from '../test-utils/testApp.js';
import type { User } from '../db/users.js';

const ctx = setupTestDb('routes-settings');

let app: Express;
let agent: LurkerTestAgent;
let user: User;

beforeAll(async () => {
  const { createUser } = await import('../db/users.js');
  const router = (await import('./settings.js')).default;

  user = createUser('settings-alice');
  app = createTestApp({ '/api/settings': router });
  agent = await createAuthedAgent(app, user.id);
});

afterAll(() => ctx.cleanup());

describe('GET /api/settings/bootstrap', () => {
  it('rejects unauthenticated requests', async () => {
    const res = await createAnonAgent(app).get('/api/settings/bootstrap');
    expect(res.status).toBe(401);
  });

  it("returns the registry + the user's current values + saved themes", async () => {
    const res = await agent.get('/api/settings/bootstrap');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.registry)).toBe(true);
    expect(res.body.registry.length).toBeGreaterThan(0);
    expect(typeof res.body.values).toBe('object');
    expect(Array.isArray(res.body.themes)).toBe(true);
  });
});

describe('PATCH /api/settings', () => {
  it('rejects a non-object body with 400', async () => {
    const res = await agent.patch('/api/settings').send({ changes: 'not an object' });
    expect(res.status).toBe(400);
  });

  it('persists a valid change and returns the merged values', async () => {
    const res = await agent.patch('/api/settings').send({
      changes: { 'look.font.size': 18 },
    });
    expect(res.status).toBe(200);
    expect(res.body.values['look.font.size']).toBe(18);
  });

  it('rejects an out-of-range int and reports the offending key', async () => {
    const res = await agent.patch('/api/settings').send({
      changes: { 'look.font.size': 5 },
    });
    expect(res.status).toBe(400);
    expect(res.body.key).toBe('look.font.size');
    expect(res.body.error).toMatch(/>= 9/);
  });

  it('rejects unknown keys', async () => {
    const res = await agent.patch('/api/settings').send({
      changes: { 'does.not.exist': true },
    });
    expect(res.status).toBe(400);
    expect(res.body.key).toBe('does.not.exist');
  });

  it('writing the default value drops the override (non-themed key)', async () => {
    await agent
      .patch('/api/settings')
      .send({ changes: { 'look.message.collapse_authors_window': 10 } });
    const before = await agent.get('/api/settings/bootstrap');
    expect(before.body.values['look.message.collapse_authors_window']).toBe(10);
    // 5 is the registry default.
    await agent
      .patch('/api/settings')
      .send({ changes: { 'look.message.collapse_authors_window': 5 } });
    const after = await agent.get('/api/settings/bootstrap');
    expect(after.body.values['look.message.collapse_authors_window']).toBeUndefined();
  });

  it('KEEPS a themed key written at its registry default (an override of the active theme)', async () => {
    await agent.patch('/api/settings').send({ changes: { 'look.color.bg': '#212022' } });
    const res = await agent.get('/api/settings/bootstrap');
    expect(res.body.values['look.color.bg']).toBe('#212022');
    await agent.delete('/api/settings/look.color.bg');
  });

  it('applies resets alongside changes in one call', async () => {
    await agent.patch('/api/settings').send({ changes: { 'look.color.accent': '#ff00ff' } });
    const res = await agent.patch('/api/settings').send({
      changes: { 'look.theme.active': 'light' },
      resets: ['look.color.accent'],
    });
    expect(res.status).toBe(200);
    expect(res.body.values['look.color.accent']).toBeUndefined();
    expect(res.body.values['look.theme.active']).toBe('light');
    await agent.delete('/api/settings/look.theme.active');
  });

  // Clients older than 2.8.1 apply a theme by resetting every key they think is themed, font keys included.
  it('keeps font size, weight and smoothing when an older client applies a theme', async () => {
    await agent.patch('/api/settings').send({
      changes: { 'look.font.size': 18, 'look.font.weight': 500, 'look.color.accent': '#ff00ff' },
    });
    const res = await agent.patch('/api/settings').send({
      changes: { 'look.theme.active': 'light' },
      resets: [
        'look.color.accent',
        'look.font.size',
        'look.font.size.mobile',
        'look.font.weight',
        'look.font.smoothing_macos',
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.values['look.color.accent']).toBeUndefined();
    expect(res.body.values['look.font.size']).toBe(18);
    expect(res.body.values['look.font.weight']).toBe(500);
    // A reset sent without a theme change still resets the key.
    const own = await agent.patch('/api/settings').send({ resets: ['look.font.size'] });
    expect(own.body.values['look.font.size']).toBeUndefined();
    await agent.delete('/api/settings/look.font.weight');
    await agent.delete('/api/settings/look.theme.active');
  });

  it('rejects a body with neither changes nor resets', async () => {
    const res = await agent.patch('/api/settings').send({});
    expect(res.status).toBe(400);
  });

  it('rejects non-array resets and unknown reset keys', async () => {
    const bad = await agent.patch('/api/settings').send({ resets: 'look.font.size' });
    expect(bad.status).toBe(400);
    const unknown = await agent.patch('/api/settings').send({ resets: ['no.such.key'] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.key).toBe('no.such.key');
  });
});

describe('DELETE /api/settings/:key', () => {
  it('rejects unknown keys with 400', async () => {
    const res = await agent.delete('/api/settings/no.such.key');
    expect(res.status).toBe(400);
  });

  it('resets a known key', async () => {
    await agent.patch('/api/settings').send({ changes: { 'look.font.size': 22 } });
    const res = await agent.delete('/api/settings/look.font.size');
    expect(res.status).toBe(200);
    expect(res.body.values['look.font.size']).toBeUndefined();
  });
});

// A value for one network or one buffer (#1768).
describe('PATCH /api/settings/scoped', () => {
  let networkId: number;
  let bufferId: number;

  beforeAll(async () => {
    const { createNetwork } = await import('../db/networks.js');
    const { ensureOpen } = await import('../db/buffers.js');
    networkId = createNetwork(user.id, {
      name: 'n',
      host: 'h',
      port: 6697,
      tls: true,
      nick: 'me',
    })!.id;
    bufferId = ensureOpen(user.id, networkId, '#here').record.id;
  });

  it('sets and clears a value, and the bootstrap carries it', async () => {
    const set = await agent
      .patch('/api/settings/scoped')
      .send({ bufferId, changes: { 'chat.send_typing_notifications': false } });
    expect(set.status).toBe(200);
    expect(set.body.scoped.buffers[bufferId]).toEqual({ 'chat.send_typing_notifications': false });
    await agent
      .patch('/api/settings/scoped')
      .send({ networkId, changes: { 'chat.events': 'none' } });

    const boot = await agent.get('/api/settings/bootstrap');
    expect(boot.body.scoped).toEqual({
      networks: { [networkId]: { 'chat.events': 'none' } },
      buffers: { [bufferId]: { 'chat.send_typing_notifications': false } },
    });
    // The user's own values are untouched.
    expect(boot.body.values['chat.events']).toBeUndefined();

    const cleared = await agent
      .patch('/api/settings/scoped')
      .send({ bufferId, resets: ['chat.send_typing_notifications'] });
    expect(cleared.body.scoped.buffers).toEqual({});
  });

  it('needs exactly one of networkId and bufferId, as an integer', async () => {
    const changes = { 'chat.events': 'none' };
    for (const body of [
      { changes },
      { networkId, bufferId, changes },
      { bufferId: 'x', changes },
      { networkId: 1.5, changes },
    ]) {
      const res = await agent.patch('/api/settings/scoped').send(body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
    }
  });

  it('refuses an empty request, a key with no scope and a buffer that is not theirs', async () => {
    expect((await agent.patch('/api/settings/scoped').send({ bufferId })).status).toBe(400);
    const unscoped = await agent
      .patch('/api/settings/scoped')
      .send({ bufferId, changes: { 'look.font.size': 16 } });
    expect(unscoped.status).toBe(400);
    expect(unscoped.body.key).toBe('look.font.size');
    const missing = await agent
      .patch('/api/settings/scoped')
      .send({ bufferId: 999999, changes: { 'chat.events': 'none' } });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('unknown buffer');
  });
});
