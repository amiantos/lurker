// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import tls from 'tls';
import fs from 'fs';
import path from 'path';
import { setupTestDb } from '../../test-utils/testApp.js';

const ctx = setupTestDb('services-bouncer-tls');

let harnessMod: typeof import('../../test-utils/bouncerHarness.js');
let bouncerMod: typeof import('./bouncer.js');
let certMod: typeof import('../../utils/bouncerCert.js');
let harness: import('../../test-utils/bouncerHarness.js').Harness;

beforeAll(async () => {
  process.env.LURKER_BOUNCER_ENABLED = 'true';
  harnessMod = await import('../../test-utils/bouncerHarness.js');
  bouncerMod = await import('./bouncer.js');
  certMod = await import('../../utils/bouncerCert.js');
  harness = await harnessMod.startHarness({ tls: true });
});

afterAll(() => {
  harness.stop(); // also clears LURKER_BOUNCER_TLS
  ctx.cleanup();
});

describe('self-signed TLS default', () => {
  it('accepts a PASS login over a TLS handshake', async () => {
    const acct = harnessMod.seedAccount({ nick: 'tlsuser' });
    const c = await harness.connect();
    // harness.connect awaits secureConnect; a peer cert proves TLS is live.
    const cert = (c.socket as tls.TLSSocket).getPeerCertificate();
    expect(cert.fingerprint256).toBeTruthy();
    c.send(`PASS ${acct.user.username}:${acct.password}`);
    c.send('NICK client');
    c.send('USER client 0 * :client');
    await c.waitForCommand('001');
    expect(harnessMod.attachedFor(acct)).toBe(1);
  });

  it('publishes the certificate it serves, as it starts', async () => {
    const c = await harness.connect();
    const served = (c.socket as tls.TLSSocket).getPeerCertificate().fingerprint256;
    c.close();
    const shown = (await import('../../utils/bouncerConfig.js')).bouncerTlsInfo();
    expect(shown?.selfSigned).toBe(true);
    expect(shown?.fingerprint.replaceAll(':', '').toUpperCase()).toBe(
      served.replaceAll(':', '').toUpperCase(),
    );
  });
});

describe('reloadBouncerTls', () => {
  it('is a no-op when the cert file is unchanged', () => {
    expect(bouncerMod.reloadBouncerTls()).toBe('unchanged');
  });

  it('hot-swaps a renewed cert so new connections get it', async () => {
    const before = (await handshakeFingerprint(harness.port)).toString();

    // An LE renewal or wildcard rotation looks the same on disk.
    const fresh = await certMod.loadOrCreateSelfSignedCert({
      dataDir: path.join(ctx.tmpDir, 'renewed'),
    });
    const dataDir = path.dirname(ctx.dbPath);
    fs.copyFileSync(fresh.certPath, path.join(dataDir, 'bouncer-cert.pem'));
    fs.copyFileSync(fresh.keyPath, path.join(dataDir, 'bouncer-key.pem'));

    expect(bouncerMod.reloadBouncerTls()).toBe('reloaded');

    const after = (await handshakeFingerprint(harness.port)).toString();
    expect(after).not.toBe(before);
    // A stale fingerprint in Settings → Bouncer has members pinning a certificate that is gone.
    const shown = (await import('../../utils/bouncerConfig.js')).bouncerTlsInfo();
    expect(shown?.selfSigned).toBe(true);
    expect(shown?.fingerprint.replaceAll(':', '').toUpperCase()).toBe(
      after.replaceAll(':', '').toUpperCase(),
    );
  });

  it('does NOT install a cert whose key has not landed yet (partial renewal)', async () => {
    const before = await handshakeFingerprint(harness.port);
    const dataDir = path.dirname(ctx.dbPath);
    const fresh = await certMod.loadOrCreateSelfSignedCert({
      dataDir: path.join(ctx.tmpDir, 'partial'),
    });
    fs.copyFileSync(fresh.certPath, path.join(dataDir, 'bouncer-cert.pem'));
    expect(bouncerMod.reloadBouncerTls()).toBe('error');
    expect(await handshakeFingerprint(harness.port)).toBe(before);

    fs.copyFileSync(fresh.keyPath, path.join(dataDir, 'bouncer-key.pem'));
    expect(bouncerMod.reloadBouncerTls()).toBe('reloaded');
  });
});

function handshakeFingerprint(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
      const fp = socket.getPeerCertificate().fingerprint256;
      socket.destroy();
      resolve(fp);
    });
    socket.on('error', reject);
  });
}

// Last, because it stops the listener the tests above share.
describe('stopBouncer', () => {
  it('retires the certificate Settings was showing', async () => {
    const config = await import('../../utils/bouncerConfig.js');
    expect(config.bouncerTlsInfo()).not.toBeNull();
    harness.stop();
    expect(config.bouncerTlsInfo()).toBeNull();
  });
});
