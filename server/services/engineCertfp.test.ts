// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// CertFP through the engine (#459): the app holds the certificate, the engine
// process presents it, so the fingerprint is asserted as the ircd sees it.

// First import: redirects DATABASE_PATH before anything opens the db.
import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createUser } from '../db/users.js';
import { createNetwork, setNetworkClientCert } from '../db/networks.js';
import type { Network } from '../db/networks.js';
import { IrcConnection } from './irc/ircConnection.js';
import type { FakeIrcd } from '../test-utils/fakeIrcd.js';
import { startEngineHarness } from '../test-utils/engineHarness.js';
import type { EngineHarness } from '../test-utils/engineHarness.js';
import { EngineLink } from './engineLink.js';
import { generateClientCert, describeClientCert } from '../utils/clientCert.js';
import { until } from '../test-utils/until.js';

const SECRET = 'certfp-engine-secret';

let harness: EngineHarness;
let ircd: FakeIrcd;
let userId: number;
let seq = 0;

beforeAll(async () => {
  harness = await startEngineHarness({
    secret: SECRET,
    ircd: { tls: true, requestClientCert: true, sasl: true },
  });
  ircd = harness.ircd;
  userId = createUser('certfp-engine').id;
});

afterAll(async () => {
  await harness.stop();
});

function makeNetwork(nick: string): Network {
  return createNetwork(userId, {
    name: `engine-certfp-${seq++}`,
    host: '127.0.0.1',
    port: ircd.port,
    tls: true,
    // The fake ircd's server certificate is self-signed.
    trusted_certificates: false,
    nick,
    autoconnect: false,
  })!;
}

function connect(network: Network): IrcConnection {
  const conn = new IrcConnection({ network, onEvent: () => {} });
  conn.connect();
  return conn;
}

describe('CertFP through the engine', () => {
  it('presents the certificate the app holds, from the process that dials', async () => {
    const pair = await generateClientCert('engineuser');
    const network = setNetworkClientCert(makeNetwork('engineuser').id, userId, pair)!;
    ircd.certfpAccounts.set(describeClientCert(pair.cert).sha256, 'engineaccount');

    const conn = connect(network);
    try {
      await until(() => conn.state === 'connected', 5000, 'connected');
      const client = ircd.client('engineuser')!;
      expect(client.certfp).toBe(describeClientCert(pair.cert).sha256);
      // SASL EXTERNAL is spoken by the app over the socket the engine opened.
      await until(() => client.account === 'engineaccount', 5000, 'logged in');
    } finally {
      conn.dispose();
    }
  });

  // A CONNECT for an id the engine already holds is normally an attach, but the
  // held socket still presents the old certificate.
  it('re-dials rather than re-attaching when the certificate changes', async () => {
    const first = await generateClientCert('rotator');
    const network = setNetworkClientCert(makeNetwork('rotator').id, userId, first)!;

    const before = connect(network);
    await until(() => before.state === 'connected', 5000, 'first connect');
    expect(ircd.client('rotator')!.certfp).toBe(describeClientCert(first.cert).sha256);
    // Detach without ending the socket, as a redeploy does, so an attach is on offer.
    before.detach();
    await until(() => before.state === 'disconnected', 5000, 'detached');

    const second = await generateClientCert('rotator');
    const rotated = setNetworkClientCert(network.id, userId, second)!;
    const after = connect(rotated);
    try {
      await until(
        () => ircd.registrations.filter((r) => r.nick === 'rotator').length === 2,
        5000,
        'second registration',
      );
      await until(() => after.state === 'connected', 5000, 'reconnected');
      const live = ircd.clients.filter((c) => c.nick === 'rotator' && !c.socket.destroyed);
      expect(live[live.length - 1].certfp).toBe(describeClientCert(second.cert).sha256);
    } finally {
      after.dispose();
    }
  });

  // An engine below minor 2 ignores the key silently: the app would ask for
  // SASL EXTERNAL over a socket that presented no certificate.
  it('refuses to dial through an engine that predates the field', async () => {
    const pair = await generateClientCert('skewed');
    const network = setNetworkClientCert(makeNetwork('skewed').id, userId, pair)!;
    const link = EngineLink.shared();
    const real = link.engineMinor;
    link.engineMinor = 1;
    try {
      const conn = connect(network);
      try {
        await until(() => conn.state === 'disconnected', 5000, 'refused');
        expect(ircd.client('skewed')).toBeUndefined();
      } finally {
        conn.dispose();
      }
    } finally {
      link.engineMinor = real;
    }
  });
});
