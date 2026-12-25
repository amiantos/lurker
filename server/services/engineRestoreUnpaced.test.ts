// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The re-attach's channel walk is paced by the server's replies alone, not the
// flood clock (#1149, #842). Runs with flood pacing on, which the suite
// otherwise turns off.

import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';
import type { Network } from '../db/networks.js';
import { IrcConnection } from './irc/ircConnection.js';
import ircManager from './irc/ircManager.js';
import { startEngineHarness } from '../test-utils/engineHarness.js';
import type { EngineHarness, WireLine } from '../test-utils/engineHarness.js';

const SECRET = 'restore-unpaced-secret';
const CHANNELS = ['#u1', '#u2', '#u3', '#u4', '#u5', '#u6'];
const STEP_LINE = /^(?:NAMES|TOPIC|MODE) #u\d$/;

let harness: EngineHarness;
let network: Network;
let userId: number;
let wire: WireLine[];

beforeAll(async () => {
  harness = await startEngineHarness({
    secret: SECRET,
    // The away-sync WHO stays on: it sits in the same lane ahead of the next
    // channel's step, so a charged one would hold the walk too.
    env: { LURKER_SEND_PACING: '1' },
  });
  wire = harness.wire;
  const user = createUser('restore-unpaced');
  userId = user.id;
  network = createNetwork(user.id, {
    name: 'restore-unpaced',
    host: '127.0.0.1',
    port: harness.ircd.port,
    tls: false,
    nick: 'unpaced',
    autoconnect: false,
  })!;
});

afterAll(async () => {
  await harness.stop();
});

describe('the re-attach walk against the flood clock', () => {
  it("asks every channel's NAMES/TOPIC/MODE as fast as the server answers, not one line per 2 s", async () => {
    const conn = new IrcConnection({ network, onEvent: () => {} });
    conn.connect();
    await harness.until(() => conn.state === 'connected', 5000, 'connected');
    for (const ch of CHANNELS) conn.join(ch);
    await harness.until(() => CHANNELS.every((ch) => conn.isChannelJoined(ch)), 10000, 'joins');
    conn.detach();
    await harness.until(() => conn.state === 'disconnected', 5000, 'detached');
    wire.length = 0;

    const conn2 = ircManager.startNetwork(userId, network.id)!;
    harness.tap(conn2, 'unpaced');
    await harness.until(() => conn2.state === 'connected', 5000, 'reattached');
    const steps = () => wire.filter((w) => w.dir === '>' && STEP_LINE.test(w.line));
    // Charged to the flood clock, the lines past the five-line burst would
    // need 38 s and the six WHOs alone 12 s; the 8 s bounds sit under both.
    // The last channel's WHO is drawn by its 366, which lands after its MODE,
    // so the wait covers the WHOs too.
    const whos = () => wire.filter((w) => w.dir === '>' && /^WHO #u\d\b/.test(w.line));
    await harness.until(
      () => steps().length === CHANNELS.length * 3 && whos().length === CHANNELS.length,
      10000,
      'the whole walk and its WHOs sent',
    );
    const sent = steps();
    expect(sent.at(-1)!.t - sent[0].t).toBeLessThan(8000);
    expect(
      whos()
        .map((w) => w.line.split(' ')[1])
        .toSorted(),
    ).toEqual([...CHANNELS].toSorted());
    expect(whos().at(-1)!.t - sent[0].t).toBeLessThan(8000);
    for (const ch of CHANNELS) {
      expect(sent.map((w) => w.line)).toEqual(
        expect.arrayContaining([`NAMES ${ch}`, `TOPIC ${ch}`, `MODE ${ch}`]),
      );
    }
    conn2.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  }, 30_000);
});
