// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The FiSH verb (#1607): `/setkey`, `/delkey`, `/showkey` and `/keyx` over the
// socket, the names with a key in the snapshot, and the frame that follows a
// change to them.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import { setupTestDb } from '../../test-utils/testApp.js';

const testDb = setupTestDb('wshub-fish');

let server: http.Server;
let url: string;
let createSession: typeof import('../../db/sessions.js').createSession;
let fishManager: typeof import('../fish/manager.js').default;
let getFishKey: typeof import('../../db/fishKeys.js').getFishKey;
let alice: number;
let bob: number;
let networkId: number;
let bobNetworkId: number;

beforeAll(async () => {
  const { createUser } = await import('../../db/users.js');
  const { createNetwork } = await import('../../db/networks.js');
  ({ createSession } = await import('../../db/sessions.js'));
  fishManager = (await import('../fish/manager.js')).default;
  ({ getFishKey } = await import('../../db/fishKeys.js'));
  const { attachWsHub } = await import('./wsHub.js');
  alice = createUser('fish-ws-alice').id;
  bob = createUser('fish-ws-bob').id;
  networkId = createNetwork(alice, { name: 'n', host: 'h', nick: 'alice' })!.id;
  bobNetworkId = createNetwork(bob, { name: 'n', host: 'h', nick: 'bob' })!.id;
  fishManager.setKey(alice, networkId, '#keyed', 'already');

  server = http.createServer();
  attachWsHub(server, 'fish-test-secret');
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

async function attach(userId: number): Promise<{ ws: WebSocket; heard: Frame[] }> {
  const { token } = createSession(userId);
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  const heard: Frame[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no backlog-complete')), 3000);
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString()) as Frame;
      heard.push(f);
      if (f.kind === 'backlog-complete') {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  heard.length = 0;
  return { ws, heard };
}

async function until(pred: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out');
}

const status = (heard: Frame[]) => heard.filter((f) => f.kind === 'irc' && f.type === 'e2e');
const changes = (heard: Frame[]) => heard.filter((f) => f.kind === 'fish-targets-changed');
const fish = (ws: WebSocket, body: Frame) =>
  ws.send(JSON.stringify({ type: 'fish', networkId, issuingTarget: '#typed', ...body }));

describe('the FiSH verb', () => {
  it('the snapshot names what has a key, and never a key', async () => {
    const { token } = createSession(alice);
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    const snapshot = await new Promise<Frame>((resolve) => {
      ws.on('message', (raw) => {
        const f = JSON.parse(raw.toString()) as Frame;
        if (f.kind === 'snapshot') resolve(f);
      });
    });
    ws.close();
    const net = (snapshot.networks as Frame[]).find((n) => n.networkId === networkId)!;
    expect(net.fishTargets).toEqual(['#keyed']);
    expect(JSON.stringify(snapshot)).not.toContain('already');
  });

  it('setkey stores it, says so where it was typed, and tells every screen what is keyed', async () => {
    const a = await attach(alice);
    const a2 = await attach(alice);
    const b = await attach(bob);
    try {
      fish(a.ws, { action: 'setkey', target: 'carol', key: 'ecb:s3kr1t' });
      await until(() => changes(a2.heard).length === 1 && status(a.heard).length === 1);
      expect(getFishKey(alice, networkId, 'carol')).toMatchObject({ key: 's3kr1t', mode: 'ecb' });
      expect(changes(a2.heard)[0]).toEqual({
        kind: 'fish-targets-changed',
        networkId,
        targets: ['#keyed', 'carol'],
      });
      expect(status(a.heard)[0]).toMatchObject({ target: '#typed', level: 'info' });
      expect(String(status(a.heard)[0]!.text)).toContain('ECB');
      // The key itself is in no frame, and nothing reaches another account.
      expect(JSON.stringify([...a.heard, ...a2.heard])).not.toContain('s3kr1t');
      expect(b.heard).toEqual([]);
    } finally {
      for (const s of [a, a2, b]) s.ws.close();
    }
  });

  it('showkey answers the screen that asked, alone', async () => {
    const a = await attach(alice);
    const a2 = await attach(alice);
    try {
      fish(a.ws, { action: 'showkey', target: '#KEYED' });
      await until(() => status(a.heard).length === 1);
      expect(String(status(a.heard)[0]!.text)).toContain('cbc:already');
      fish(a.ws, { action: 'showkey', target: '#nokey' });
      await until(() => status(a.heard).length === 2);
      expect(String(status(a.heard)[1]!.text)).toContain('no FiSH key');
      expect(a2.heard).toEqual([]);
    } finally {
      a.ws.close();
      a2.ws.close();
    }
  });

  it('refuses a key it has no use for', async () => {
    const a = await attach(alice);
    try {
      fish(a.ws, { action: 'setkey', target: '#long', key: 'x'.repeat(57) });
      await until(() => status(a.heard).length === 1);
      expect(status(a.heard)[0]).toMatchObject({ level: 'warn' });
      expect(getFishKey(alice, networkId, '#long')).toBeNull();

      expect(changes(a.heard)).toEqual([]);
    } finally {
      a.ws.close();
    }
  });

  it('delkey removes it', async () => {
    const a = await attach(alice);
    try {
      fishManager.setKey(alice, networkId, 'dave', 'k');
      await until(() => changes(a.heard).length === 1);
      fish(a.ws, { action: 'delkey', target: 'DAVE' });
      await until(() => changes(a.heard).length === 2);
      expect(getFishKey(alice, networkId, 'dave')).toBeNull();
      expect(changes(a.heard)[0]!.targets).toContain('dave');
      expect(changes(a.heard)[1]!.targets).not.toContain('dave');
    } finally {
      a.ws.close();
    }
  });

  it('keyx needs a nick and a live network', async () => {
    const a = await attach(alice);
    try {
      fish(a.ws, { action: 'keyx', target: '#keyed' });
      fish(a.ws, { action: 'keyx', target: 'carol' });
      await until(() => status(a.heard).length === 2);
      expect(status(a.heard).map((s) => s.level)).toEqual(['warn', 'warn']);
      expect(String(status(a.heard)[1]!.text)).toContain('isn’t connected');
    } finally {
      a.ws.close();
    }
  });

  it('a raw SETKEY line, from a client that never learned the command, is run here', async () => {
    const a = await attach(alice);
    try {
      a.ws.send(
        JSON.stringify({ type: 'raw', networkId, issuingTarget: '#typed', line: 'SETKEY rawkey1' }),
      );
      a.ws.send(
        JSON.stringify({
          type: 'raw',
          networkId,
          issuingTarget: '#typed',
          line: 'setkey erin rawkey2',
        }),
      );
      await until(() => status(a.heard).length === 2);
      expect(getFishKey(alice, networkId, '#typed')!.key).toBe('rawkey1');
      expect(getFishKey(alice, networkId, 'erin')!.key).toBe('rawkey2');
      a.ws.send(JSON.stringify({ type: 'raw', networkId, line: 'DELKEY' }));
      await until(() => status(a.heard).length === 3);
      expect(status(a.heard)[2]).toMatchObject({ level: 'warn' });
    } finally {
      a.ws.close();
    }
  });

  it('is refused on a network that is someone else’s', async () => {
    const a = await attach(alice);
    try {
      a.ws.send(
        JSON.stringify({
          type: 'fish',
          action: 'setkey',
          networkId: bobNetworkId,
          target: '#x',
          key: 'k',
        }),
      );
      await until(() => a.heard.some((f) => f.kind === 'error'));
      expect(getFishKey(bob, bobNetworkId, '#x')).toBeNull();
      expect(getFishKey(alice, bobNetworkId, '#x')).toBeNull();
    } finally {
      a.ws.close();
    }
  });
});

// RPE2E was removed in 2.9.0. A client that still has it is answered, on its
// own socket, and nothing is sent to the network.
describe('the removed /e2e verbs', () => {
  it('e2e is answered with a status line, on the asking socket only', async () => {
    const a = await attach(alice);
    const other = await attach(alice);
    try {
      a.ws.send(JSON.stringify({ type: 'e2e', networkId, target: '#typed', args: 'on' }));
      await until(() => status(a.heard).length === 1);
      expect(status(a.heard)[0]).toMatchObject({ level: 'warn', target: '#typed', networkId });
      expect(String(status(a.heard)[0]!.text)).toContain('removed in Lurker 2.9.0');

      // With no network named there is nowhere to say it.
      a.ws.send(JSON.stringify({ type: 'e2e', target: '#typed', args: 'on' }));
      // Typed in the web client, which no longer has the command: a raw line.
      a.ws.send(JSON.stringify({ type: 'raw', networkId, line: 'e2e on', issuingTarget: '#raw' }));
      await until(() => status(a.heard).length === 2);
      expect(status(a.heard)[1]).toMatchObject({ target: '#raw' });
      expect(status(other.heard)).toEqual([]);
    } finally {
      a.ws.close();
      other.ws.close();
    }
  });

  it('e2e-export and e2e-import are answered as failed', async () => {
    const a = await attach(alice);
    try {
      a.ws.send(JSON.stringify({ type: 'e2e-export', networkId }));
      a.ws.send(JSON.stringify({ type: 'e2e-import', networkId, json: '{}' }));
      await until(() => a.heard.filter((f) => String(f.kind).startsWith('e2e')).length === 2);
      expect(a.heard.filter((f) => String(f.kind).startsWith('e2e'))).toEqual([
        { kind: 'e2eExport', ok: false, reason: '/e2e was removed in Lurker 2.9.0' },
        { kind: 'e2eImport', ok: false, reason: '/e2e was removed in Lurker 2.9.0' },
      ]);
    } finally {
      a.ws.close();
    }
  });
});

// Reply threads were removed in 2.9.0 too. A tab left open across the upgrade
// still asks; it is answered empty, in the shapes it knows.
describe('the removed thread verbs', () => {
  it('thread and threads are answered empty, and thread-read with nothing', async () => {
    const a = await attach(alice);
    try {
      a.ws.send(JSON.stringify({ type: 'thread', bufferId: 7, rootMsgid: 'm1', token: 3 }));
      a.ws.send(
        JSON.stringify({ type: 'thread-read', bufferId: 7, rootMsgid: 'm1', messageId: 9 }),
      );
      a.ws.send(JSON.stringify({ type: 'threads', bufferId: 7, token: 4 }));
      await until(() => a.heard.some((f) => f.kind === 'threads'));
      expect(a.heard).toEqual([
        {
          kind: 'thread',
          bufferId: 7,
          rootMsgid: 'm1',
          token: 3,
          root: null,
          replies: [],
          truncated: false,
        },
        { kind: 'threads', bufferId: 7, token: 4, threads: [] },
      ]);
    } finally {
      a.ws.close();
    }
  });
});
