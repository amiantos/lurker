// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Frame ordering of the connect burst over a real socket (#635): a
// function-level test would still pass if `backlog-complete` were sent first.
// Own DB and user: seeded buffers would change what wsHub.upgrade.test.ts sees.

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { setupTestDb } from '../../test-utils/testApp.js';

const testDb = setupTestDb('wshub-burst');

let server: http.Server;
let userId: number;
let networkId: number;
let createSession: typeof import('../../db/sessions.js').createSession;
let url: string;

beforeAll(async () => {
  const { createUser } = await import('../../db/users.js');
  const { createNetwork } = await import('../../db/networks.js');
  const { insertMessage } = await import('../../db/messages.js');
  const buffers = await import('../../db/buffers.js');
  ({ createSession } = await import('../../db/sessions.js'));
  const { attachWsHub } = await import('./wsHub.js');

  userId = createUser('burstuser').id;
  const net = createNetwork(userId, {
    name: 'libera',
    host: 'h',
    port: 6697,
    tls: true,
    nick: 'burstuser',
  });
  networkId = net!.id;

  // No live IRC connection, so the network takes the offline path, whose
  // snapshot reports `channels` as empty.
  const seed = (target: string, text: string): void => {
    if (!target.startsWith(':')) buffers.ensureExists(userId, networkId, target);
    insertMessage({
      networkId,
      target,
      time: new Date().toISOString(),
      type: 'message',
      nick: 'bob',
      text,
      self: false,
    });
  };
  seed('#lurker', 'hello');
  seed('bob', 'a dm');
  seed(`:server:${networkId}`, 'connection notice');

  server = http.createServer();
  attachWsHub(server, 'burst-test-secret');
  server.listen(0);
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('test server did not bind synchronously to a TCP port');
  }
  server.unref();
  url = `ws://127.0.0.1:${address.port}/ws`;
});

afterAll(() => {
  server.close();
  testDb.cleanup();
});

type Frame = Record<string, unknown>;

// Collects frames up to and including `backlog-complete`. `send` goes out
// once the burst is in, to drive a second burst on the same socket.
function collectBurst(send?: Frame): Promise<Frame[]> {
  return new Promise((resolve, reject) => {
    const { token } = createSession(userId);
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    const frames: Frame[] = [];
    let resent = false;
    // Under vitest's 5000ms default testTimeout, so this rejection and its
    // frame list win over a bare "Test timed out".
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`no backlog-complete; got: ${frames.map((f) => f.kind).join(', ')}`));
    }, 3000);
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      frames.push(frame);
      if (frame.kind !== 'backlog-complete') return;
      if (send && !resent) {
        // Keep collecting until the second burst's terminator.
        resent = true;
        ws.send(JSON.stringify(send));
        return;
      }
      clearTimeout(timer);
      ws.close();
      resolve(frames);
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('connect burst terminator (#635)', () => {
  it('ends the burst with backlog-complete, after every buffer frame', async () => {
    const frames = await collectBurst();

    expect(frames.at(-1)!.kind).toBe('backlog-complete');
    expect(frames.filter((f) => f.kind === 'backlog-complete')).toHaveLength(1);
    expect(frames[0].kind).toBe('snapshot');

    const targets = frames.filter((f) => f.kind === 'backlog').map((f) => f.target);
    expect(targets).toEqual(expect.arrayContaining(['#lurker', 'bob', `:server:${networkId}`]));

    // A buffer with no frame before the terminator is not open. The snapshot
    // cannot show that: it reports the channels as empty though #lurker has a frame.
    expect(targets).not.toContain('#never-joined');
    const snapshot = frames[0] as { networks: Array<{ channels: unknown[] }> };
    expect(snapshot.networks[0].channels).toEqual([]);
  });

  it('withholds a frame for a CLOSED buffer, whose history the server still holds', async () => {
    // A closed buffer gets no frame yet keeps its history server-side, so a
    // client must not purge local history on a missing frame.
    const buffers = await import('../../db/buffers.js');
    const { insertMessage, hasMessageForTarget } = await import('../../db/messages.js');
    buffers.ensureExists(userId, networkId, '#closed');
    insertMessage({
      networkId,
      target: '#closed',
      time: new Date().toISOString(),
      type: 'message',
      nick: 'bob',
      text: 'still here',
      self: false,
    });
    buffers.close(userId, networkId, '#closed');

    const frames = await collectBurst();
    expect(frames.filter((f) => f.kind === 'backlog').map((f) => f.target)).not.toContain(
      '#closed',
    );

    expect(buffers.isClosed(userId, networkId, '#closed')).toBe(true);
    expect(hasMessageForTarget(networkId, '#closed')).toBe(true);
  });

  it('terminates an in-band snapshot resync too, not just the connect burst', async () => {
    // A visibility-return resync sends a fresh burst on the live socket.
    const frames = await collectBurst({ type: 'snapshot' });
    expect(frames.filter((f) => f.kind === 'backlog-complete')).toHaveLength(2);
    expect(frames.at(-1)!.kind).toBe('backlog-complete');
  });

  // #627: the cap rides the socket so a client needs no REST call to learn it.
  it('carries the effective upload cap on the snapshot frame', async () => {
    const { setUserSetting } = await import('../../db/settings.js');
    setUserSetting(userId, 'uploads.image.max_upload_mb', 42);
    try {
      const [snapshot] = (await collectBurst()) as unknown as [
        { maxUploadBytes?: number; uploadCeilingBytes?: number },
      ];
      expect(snapshot.maxUploadBytes).toBe(42 * 1024 * 1024);
      // #1131: the bound on that setting rides beside it.
      expect(snapshot.uploadCeilingBytes).toBe(200 * 1024 * 1024);
    } finally {
      const { deleteUserSetting } = await import('../../db/settings.js');
      deleteUserSetting(userId, 'uploads.image.max_upload_mb');
    }
  });

  // #527: null when no Jitsi server is named, never absent.
  it("carries the instance's Jitsi server on the snapshot frame", async () => {
    const { setInstanceJitsiUrl } = await import('../../db/instanceSettings.js');
    try {
      expect((await collectBurst())[0]).toMatchObject({ kind: 'snapshot', jitsiUrl: null });
      setInstanceJitsiUrl('https://meet.example.org');
      expect((await collectBurst())[0]).toMatchObject({
        kind: 'snapshot',
        jitsiUrl: 'https://meet.example.org',
      });
    } finally {
      setInstanceJitsiUrl(null);
    }
  });

  // #1464: a `settings` frame never reaches a disconnected client, so every
  // connect restates the stored overrides.
  it("carries the user's stored settings on the snapshot frame", async () => {
    const { setUserSetting, deleteUserSetting } = await import('../../db/settings.js');
    try {
      const stored = async () => ((await collectBurst())[0] as { settings?: unknown }).settings;
      // toEqual, not toMatchObject: `{}` as a subset would match any map.
      expect(await stored()).toEqual({});
      setUserSetting(userId, 'look.title.buffer_names', false);
      expect(await stored()).toEqual({ 'look.title.buffer_names': false });
    } finally {
      deleteUserSetting(userId, 'look.title.buffer_names');
    }
  });

  // The saved themes ride beside the settings, so a theme pointer among them
  // never names a theme the client has not been given.
  it("carries the user's saved themes on the snapshot frame", async () => {
    const { default: themesService } = await import('../themesService.js');
    const themes = async () => ((await collectBurst())[0] as { themes?: unknown }).themes;
    expect(await themes()).toEqual([]);
    const made = themesService.create(userId, {
      name: 'Snapshot theme',
      values: { 'look.color.fg': '#eeeeee' },
    });
    if (!made.ok) throw new Error(made.error);
    try {
      expect(await themes()).toEqual(themesService.list(userId));
      expect(await themes()).toHaveLength(1);
    } finally {
      themesService.remove(userId, made.theme.id);
    }
  });

  // #872
  it('carries the effective static-image dimension on the snapshot frame', async () => {
    const { setUserSetting } = await import('../../db/settings.js');
    setUserSetting(userId, 'uploads.image.max_dimension', 1536);
    try {
      const [snapshot] = (await collectBurst()) as unknown as [
        { maxStaticImageDimension?: number },
      ];
      expect(snapshot.maxStaticImageDimension).toBe(1536);
    } finally {
      const { deleteUserSetting } = await import('../../db/settings.js');
      deleteUserSetting(userId, 'uploads.image.max_dimension');
    }
  });
});

// #627, #872: a user's own edit fans out a `settings` frame carrying the
// recomputed limits. `changes` apply only after the burst, so the awaited frame
// cannot be confused with a burst frame.
async function settingsFrameAfter(
  changes: Record<string, unknown> | (() => void),
): Promise<Record<string, unknown>> {
  const settingsService = (await import('../settingsService.js')).default;
  const apply =
    typeof changes === 'function' ? changes : () => settingsService.update(userId, changes);
  const { token } = createSession(userId);
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('no settings frame arrived'));
    }, 3000);
    let applied = false;
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (f.kind === 'backlog-complete' && !applied) {
        applied = true;
        apply();
        return;
      }
      if (f.kind !== 'settings') return;
      clearTimeout(timer);
      ws.close();
      resolve(f);
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('upload limits on the settings frame (#627, #872)', () => {
  afterEach(async () => {
    const { deleteUserSetting } = await import('../../db/settings.js');
    deleteUserSetting(userId, 'uploads.image.max_upload_mb');
    deleteUserSetting(userId, 'uploads.image.max_dimension');
    deleteUserSetting(userId, 'uploads.image.quality');
  });

  it('re-sends the effective cap when the user changes their own cap', async () => {
    const frame = await settingsFrameAfter({ 'uploads.image.max_upload_mb': 7 });
    expect(frame.maxUploadBytes).toBe(7 * 1024 * 1024);
  });

  it('re-sends the image dimension when the user changes it', async () => {
    const frame = await settingsFrameAfter({ 'uploads.image.max_dimension': 1024 });
    expect(frame.maxStaticImageDimension).toBe(1024);
    // Both limits are resolved together, so the cap comes along.
    expect(frame.maxUploadBytes).toEqual(expect.any(Number));
  });

  // #1131: an admin ceiling change moves every account's cap, so it goes to
  // every connected user as a `settings` frame with empty `changes`.
  it('re-sends every limit to connected users when the admin moves the ceiling', async () => {
    const { setUploadCeilingMb } = await import('../../db/instanceSettings.js');
    const { fanOutUploadLimitsToAll } = await import('./wsHub.js');
    const testDbModule = (await import('../../db/index.js')).default;
    try {
      const frame = await settingsFrameAfter(() => {
        setUploadCeilingMb(300);
        fanOutUploadLimitsToAll();
      });
      expect(frame.changes).toEqual({});
      expect(frame.uploadCeilingBytes).toBe(300 * 1024 * 1024);
      expect(frame.maxChunkedUploadBytes).toBe(300 * 1024 * 1024);
    } finally {
      testDbModule
        .prepare(`DELETE FROM instance_settings WHERE key = 'uploads.max_upload_mb'`)
        .run();
    }
  });

  // Absent on the settings frame means unchanged: a client patches only what arrives.
  it('omits both on an unrelated settings change', async () => {
    const frame = await settingsFrameAfter({ 'uploads.image.quality': 70 });
    expect(frame).not.toHaveProperty('maxUploadBytes');
    expect(frame).not.toHaveProperty('maxStaticImageDimension');
  });
});

// #1768: what is set for one network or one buffer rides the snapshot, and a
// change goes out as its own frame kind.
describe('scoped settings on the snapshot and their own frame (#1768)', () => {
  it('restates them at connect, then sends a change as scoped-settings', async () => {
    const settingsService = (await import('../settingsService.js')).default;
    const buffers = await import('../../db/buffers.js');
    const bufferId = buffers.ensureServerBuffer(networkId)!.id;
    settingsService.updateScoped(userId, { networkId }, { 'chat.notice_buffer': 'server' });
    const { token } = createSession(userId);
    const seen: Array<Record<string, unknown>> = [];
    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error('no scoped-settings frame arrived'));
        }, 3000);
        let applied = false;
        ws.on('message', (raw) => {
          const f = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (f.kind === 'snapshot') seen.push(f);
          if (f.kind === 'backlog-complete' && !applied) {
            applied = true;
            settingsService.updateScoped(userId, { bufferId }, { 'chat.events': 'none' });
            return;
          }
          if (f.kind !== 'scoped-settings' && f.kind !== 'settings') return;
          seen.push(f);
          clearTimeout(timer);
          ws.close();
          resolve();
        });
        ws.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      expect(seen[0].scopedSettings).toEqual({
        networks: { [networkId]: { 'chat.notice_buffer': 'server' } },
        buffers: {},
      });
      // Not a `settings` frame: an older client would apply that everywhere.
      expect(seen[1]).toEqual({
        kind: 'scoped-settings',
        bufferId,
        changes: { 'chat.events': 'none' },
      });
    } finally {
      settingsService.updateScoped(userId, { networkId }, {}, ['chat.notice_buffer']);
      settingsService.updateScoped(userId, { bufferId }, {}, ['chat.events']);
    }
  });
});
