// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// TLS for DCC (#1157): KVIrc's secure DCC (`SCHAT`, `SSEND`) is ordinary DCC
// wrapped in TLS, with the listener as the TLS server (DccMarshal.cpp:568).
// Nothing about the peer is verified: there is no spec and no trust model, only
// encryption against a passive listener.
//
// A cert-less KVIrc listener offers only the anonymous Diffie-Hellman suites,
// at OpenSSL's `@SECLEVEL=0` (KviSSL.cpp:419), and those exist only up to
// TLS 1.2. So a dial needs:
//   - Node's cipher list rebuilt without `!aNULL`, a permanent exclusion that
//     a later `aNULL` cannot undo;
//   - `@SECLEVEL=0`, as at level 1 OpenSSL refuses the anonymous suites;
//   - TLS 1.2 as the ceiling: offering 1.3 to a cert-less OpenSSL server fails
//     the handshake instead of falling back.
// A listener here always has a certificate (utils/bouncerCert.ts), so it keeps
// Node's defaults: KVIrc, ZNC's schat and HexDroid all dial with certificate
// suites on offer.

import fs from 'fs';
import net from 'net';
import tls from 'tls';

import { loadOrCreateSelfSignedCert } from '../../utils/bouncerCert.js';

export const DCC_TLS_HANDSHAKE_TIMEOUT_MS = 15_000;

/** The anonymous suites come last, so a listener with a certificate still gets
 *  an authenticated suite. */
export const DCC_DIAL_CIPHERS = [
  ...tls.DEFAULT_CIPHERS.split(':').filter((c) => c !== '!aNULL'),
  'aNULL',
  '!eNULL',
  '@SECLEVEL=0',
].join(':');

let contextPromise: Promise<tls.SecureContext> | null = null;

/** The context DCC listeners present: the bouncer's self-signed certificate,
 *  loaded once per process. */
export function dccSecureContext(): Promise<tls.SecureContext> {
  if (!contextPromise) {
    contextPromise = loadOrCreateSelfSignedCert().then(({ certPath, keyPath }) =>
      tls.createSecureContext({
        cert: fs.readFileSync(certPath),
        key: fs.readFileSync(keyPath),
      }),
    );
    // A failed load (an unwritable data dir) is retried next time, not cached.
    contextPromise.catch(() => {
      contextPromise = null;
    });
  }
  return contextPromise;
}

/** Tests redirect the data dir between files. */
export function resetDccSecureContext(): void {
  contextPromise = null;
}

/** The event a dialled DCC socket is ready on. A TLSSocket also emits
 *  `connect`, when the TCP leg is up and before the handshake. */
export type DccDialReady = 'connect' | 'secureConnect';

/** The caller waits on `ready` before treating the socket as connected. A
 *  failed handshake is an `error`, like a refused connection. */
export function dialDccPeer(
  host: string,
  port: number,
  secure: boolean,
): { socket: net.Socket; ready: DccDialReady } {
  if (!secure) return { socket: net.connect({ host, port }), ready: 'connect' };
  const socket = tls.connect({
    host,
    port,
    ciphers: DCC_DIAL_CIPHERS,
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.2',
    // The peer's certificate, when it has one, is self-signed.
    rejectUnauthorized: false,
  });
  return { socket, ready: 'secureConnect' };
}

/**
 * Wraps an accepted socket as the TLS server side. Rejects when the handshake
 * fails or times out; the socket is destroyed either way. The caller resolves
 * `secureContext` before the listener binds, so the wrap is synchronous with
 * the accept and no byte of the ClientHello is read before the TLS layer.
 */
export function secureAcceptedDccSocket(
  socket: net.Socket,
  secureContext: tls.SecureContext,
  timeoutMs = DCC_TLS_HANDSHAKE_TIMEOUT_MS,
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const secured = new tls.TLSSocket(socket, {
      isServer: true,
      secureContext,
      requestCert: false,
      rejectUnauthorized: false,
    });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      secured.destroy();
      reject(new Error('the peer connected but never completed the TLS handshake'));
    }, timeoutMs);
    timer.unref?.();
    secured.once('secure', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(secured);
    });
    secured.once('error', (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      secured.destroy();
      reject(new Error(`TLS handshake failed — ${err.message}`));
    });
    // The peer hanging up mid-handshake: 'close' without 'secure' or 'error'.
    secured.once('close', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error('the peer disconnected during the TLS handshake'));
    });
  });
}

/** " (TLSv1.2, ADH-AES256-GCM-SHA384)" for a TLS socket. Empty for a plain
 *  socket, or one whose handshake has not settled. */
export function describeDccTls(socket: net.Socket): string {
  if (!(socket instanceof tls.TLSSocket)) return '';
  const parts = [socket.getProtocol(), socket.getCipher()?.name].filter((p): p is string => !!p);
  return parts.length ? ` (${parts.join(', ')})` : '';
}
