// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Self-signed TLS certificate for the built-in IRC bouncer, generated on first
// boot when no LURKER_BOUNCER_TLS_CERT/KEY is set. ZNC convention: clients pin
// the fingerprint printed at startup.

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { generate as generateSelfSigned } from 'selfsigned';
import { resolveDataDir } from './dataDir.js';

const CERT_FILE = 'bouncer-cert.pem';
const KEY_FILE = 'bouncer-key.pem';

export interface BouncerCertFiles {
  certPath: string;
  keyPath: string;
  created: boolean;
}

// 10-year validity: clients pin the fingerprint, and a self-signed cert is
// never renewed.
export async function loadOrCreateSelfSignedCert({
  dataDir = resolveDataDir(),
}: { dataDir?: string } = {}): Promise<BouncerCertFiles> {
  fs.mkdirSync(dataDir, { recursive: true });
  const certPath = path.join(dataDir, CERT_FILE);
  const keyPath = path.join(dataDir, KEY_FILE);
  // A hand-edited file or concurrent first boots can leave a cert that doesn't
  // match the key; regenerate.
  if (
    fs.existsSync(certPath) &&
    fs.existsSync(keyPath) &&
    keyMatchesCert(fs.readFileSync(certPath), fs.readFileSync(keyPath))
  ) {
    return { certPath, keyPath, created: false };
  }
  const notBeforeDate = new Date();
  const notAfterDate = new Date(notBeforeDate.getTime() + 3650 * 24 * 60 * 60 * 1000);
  const pems = await generateSelfSigned([{ name: 'commonName', value: 'Lurker IRC Bouncer' }], {
    notBeforeDate,
    notAfterDate,
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: 'localhost' },
          { type: 7, ip: '127.0.0.1' },
          { type: 7, ip: '::1' },
        ],
      },
    ],
  });
  // Key first, so a half-written pair is never readable.
  fs.writeFileSync(keyPath, pems.private, { mode: 0o600 });
  fs.writeFileSync(certPath, pems.cert, { mode: 0o644 });
  return { certPath, keyPath, created: true };
}

// Uppercase colon-hex ("AB:CD:…"), the form IRC clients show for pinning.
export function certFingerprint(certPem: string | Buffer): string {
  return new crypto.X509Certificate(certPem).fingerprint256;
}

// Node's setSecureContext does not check that the key matches the cert; a
// mismatched pair installs silently and breaks every handshake.
export function keyMatchesCert(certPem: string | Buffer, keyPem: string | Buffer): boolean {
  try {
    return new crypto.X509Certificate(certPem).checkPrivateKey(crypto.createPrivateKey(keyPem));
  } catch {
    return false;
  }
}
