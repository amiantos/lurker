// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Engine-mode test rig: a fake ircd, an engine dialled into it, this process in
// engine mode against that engine, and a log of the wire between them.
// Importers must load '../test-utils/isolateDb.js' first.

import { EngineServer } from '../engine/server.js';
import { EngineLink, engineConfigured } from '../services/engineLink.js';
import ircManager from '../services/irc/ircManager.js';
import type { IrcConnection } from '../services/irc/ircConnection.js';
import { FakeIrcd } from './fakeIrcd.js';
import type { FakeIrcdOptions } from './fakeIrcd.js';
import { setEnvAll } from './env.js';
import { until } from './until.js';

// '<' is stamped as the fake ircd sends, '>' as the Client writes, in the same
// synchronous chain that arms a restore step's deadline. Stamping both at the
// Client would log a reply after the request it releases: Lurker's own 'raw'
// handler runs first and writes the next request inside it.
export interface WireLine {
  t: number;
  dir: '>' | '<';
  nick: string;
  line: string;
}

export interface EngineHarness {
  ircd: FakeIrcd;
  engine: EngineServer;
  // Every line the ircd wrote, plus every line a tapped connection's Client wrote.
  wire: WireLine[];
  // Records what this connection's Client writes, as `nick`.
  tap(conn: IrcConnection, nick: string): void;
  wireTail(): string;
  // until() with the wire tail as the timeout's detail.
  until(pred: () => boolean, ms: number, what: string): Promise<void>;
  // Restores every env var start set, so one test file's knob cannot leak
  // into the next file of a full-suite run.
  stop(): Promise<void>;
}

export async function startEngineHarness(opts: {
  secret: string;
  env?: Record<string, string>;
  // Defaults to a plaintext ircd.
  ircd?: FakeIrcdOptions;
  // The engine's per-connection backlog cap.
  bufferBytes?: number;
}): Promise<EngineHarness> {
  const ircd = await FakeIrcd.start(opts.ircd);
  const wire: WireLine[] = [];
  ircd.on('sent', (line: string, c: { nick: string | null }) =>
    wire.push({ t: Date.now(), dir: '<', nick: c.nick ?? '?', line }),
  );
  const engine = new EngineServer({
    secret: opts.secret,
    bufferBytes: opts.bufferBytes ?? 64 * 1024,
    bufferTotalBytes: 1024 * 1024,
    version: 'test',
    log: () => {},
  });
  const { port } = await engine.listen(0, '127.0.0.1');
  const restoreEnv = setEnvAll({
    LURKER_ENGINE_URL: `tcp://127.0.0.1:${port}`,
    LURKER_ENGINE_SECRET: opts.secret,
    LURKER_ENGINE_RETRY_BASE_MS: '100',
    // A full-suite CI run starves the event loop; a short heartbeat would drop
    // a healthy idle link mid-test.
    LURKER_ENGINE_HEARTBEAT_MS: '600000',
    ...opts.env,
  });
  EngineLink.resetForTests();
  if (!engineConfigured()) throw new Error('engine mode did not switch on');
  const wireTail = () =>
    'last wire lines:\n' +
    wire
      .slice(-60)
      .map((w) => `${w.dir} [${w.nick}] ${w.line}`)
      .join('\n');
  return {
    ircd,
    engine,
    wire,
    tap(conn, nick) {
      conn.client.on('raw', (ev: { line: string; from_server: boolean }) => {
        if (!ev.from_server) wire.push({ t: Date.now(), dir: '>', nick, line: ev.line });
      });
    },
    wireTail,
    until: (pred, ms, what) => until(pred, ms, what, wireTail),
    async stop() {
      ircManager.shutdown();
      await EngineLink.resetForTests();
      await engine.shutdown('tests done', 500);
      await ircd.close();
      restoreEnv();
    },
  };
}
