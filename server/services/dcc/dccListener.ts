// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// One-shot listener for active outgoing DCC (#270): binds a free port from
// LURKER_DCC_LISTEN_PORT_MIN.._MAX and resolves with the first accepted socket.
// The range doubles as the concurrency cap: no free port means no new offer.

import net from 'net';
import type tls from 'tls';

import { dccListenBindHost, dccListenPortRange } from './dccConfig.js';
import { dccSecureContext, secureAcceptedDccSocket } from './dccTls.js';

// Reserved when its server starts listening, released when the listener closes.
const inUse = new Set<number>();

export function activeDccListenerCount(): number {
  return inUse.size;
}

const live = new Set<net.Server>();

// Test-only. Closes the servers too, so a leaked listener fails its own test
// and not the next one.
export function resetDccListeners(): void {
  for (const server of live) {
    try {
      server.close();
    } catch {
      /* already closing */
    }
  }
  live.clear();
  inUse.clear();
}

/** `accepted` rejected because the owner called `close()`: nothing to report.
 *  Any other rejection is the peer's or the port's, and the owner has to
 *  report it, because the peer cannot retry a one-shot listener. */
export class DccListenerClosedError extends Error {
  constructor() {
    super('DCC listener closed');
    this.name = 'DccListenerClosedError';
  }
}

export class DccListenerTimeoutError extends Error {
  constructor() {
    super('DCC offer timed out — peer never connected');
    this.name = 'DccListenerTimeoutError';
  }
}

export interface DccListenHandle {
  port: number;
  /** Resolves with the first inbound socket. Rejects with DccListenerClosedError
   *  on close(), DccListenerTimeoutError when no peer came, or the bind error.
   *  For a `secure` listener: a TLSSocket with its handshake done, or the
   *  handshake's failure (#1157). */
  accepted: Promise<net.Socket>;
  /** Idempotent. Rejects `accepted` if still pending. */
  close(): void;
  /** Restarts the wait for the peer. With `timeoutMs: null`, called once the
   *  advertisement has gone out (#1149). */
  armTimeout(ms: number): void;
}

export interface DccListenOptions {
  /** Null: no timeout until `armTimeout`. */
  timeoutMs?: number | null;
  /** Only a connection from this remote address is accepted; any other is
   *  dropped and the wait goes on, so a third party cannot grab an advertised
   *  port. Null disables the check. */
  expectPeerHost?: string | null;
  /** Secure DCC (#1157): the TLS server side, presenting the instance's
   *  self-signed certificate. */
  secure?: boolean;
}

// A dual-stack listener reports IPv4 peers as IPv4-mapped IPv6 (::ffff:1.2.3.4).
function normalizeAddr(addr: string | undefined): string {
  if (!addr) return '';
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  return m ? m[1] : addr;
}

export function openDccListener(opts: DccListenOptions = {}): Promise<DccListenHandle> {
  // The certificate is loaded before the port binds, so the TLS wrap happens in
  // the accept and no byte from the peer is read in the clear.
  if (opts.secure) return dccSecureContext().then((ctx) => bindDccListener(opts, ctx));
  return bindDccListener(opts, null);
}

function bindDccListener(
  opts: DccListenOptions,
  secureContext: tls.SecureContext | null,
): Promise<DccListenHandle> {
  const range = dccListenPortRange();
  if (!range) {
    return Promise.reject(new Error('DCC active listening is not configured'));
  }
  const bind = dccListenBindHost();
  const timeoutMs = opts.timeoutMs === undefined ? 120_000 : opts.timeoutMs;
  const expect = opts.expectPeerHost ? normalizeAddr(opts.expectPeerHost) : null;

  const free: number[] = [];
  for (let p = range.min; p <= range.max; p++) if (!inUse.has(p)) free.push(p);
  if (free.length === 0) {
    return Promise.reject(new Error('no free DCC port (all listeners in use)'));
  }
  // Rotating start, so concurrent offers don't all probe the same port first.
  // Rotates over indices: a port-value offset breaks when the free set has a gap.
  const offset = Date.now() % free.length;
  const candidates = free.slice(offset).concat(free.slice(0, offset));

  return new Promise<DccListenHandle>((resolveHandle, rejectHandle) => {
    let idx = 0;

    const tryNext = (): void => {
      // Another listener may have taken a port during the probing.
      while (idx < candidates.length && inUse.has(candidates[idx])) idx++;
      if (idx >= candidates.length) {
        rejectHandle(new Error('no free DCC port could be bound'));
        return;
      }
      const port = candidates[idx++];
      const server = net.createServer();
      live.add(server);
      server.once('close', () => live.delete(server));
      let settled = false; // the `accepted` promise's fate
      let acceptResolve!: (s: net.Socket) => void;
      let acceptReject!: (e: Error) => void;
      const accepted = new Promise<net.Socket>((res, rej) => {
        acceptResolve = res;
        acceptReject = rej;
      });
      // close() before anyone awaits would otherwise log an unhandled rejection.
      accepted.catch(() => {});

      let timer: ReturnType<typeof setTimeout> | null = null;
      // Only this attempt's own reservation may be released: the port enters
      // `inUse` in the listen callback, so an EADDRINUSE failure never owned it
      // and deleting it would erase the concurrent winner's reservation.
      let reserved = false;
      const release = (): void => {
        if (reserved) inUse.delete(port);
        reserved = false;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };

      const arm = (ms: number): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          acceptReject(new DccListenerTimeoutError());
          release();
          try {
            server.close();
          } catch {
            /* ignore */
          }
        }, ms);
        timer.unref?.();
      };

      // The accepted socket while its TLS handshake runs (#1157). `settled` is
      // set at the TCP accept, so a close() during the handshake has to destroy
      // this, or `accepted` resolves for an owner that has let go.
      let handshaking: net.Socket | null = null;
      let closedByOwner = false;

      const handle: DccListenHandle = {
        port,
        accepted,
        close: () => {
          if (!settled) {
            settled = true;
            acceptReject(new DccListenerClosedError());
          }
          if (handshaking) {
            closedByOwner = true;
            handshaking.destroy();
            handshaking = null;
          }
          release();
          try {
            server.close();
          } catch {
            /* already closing */
          }
        },
        armTimeout: (ms) => {
          if (!settled) arm(ms);
        },
      };

      server.on('error', (err: NodeJS.ErrnoException) => {
        // EADDRINUSE: the OS holds the port (another process, TIME_WAIT) though
        // `inUse` did not.
        release();
        try {
          server.close();
        } catch {
          /* ignore */
        }
        if (err.code === 'EADDRINUSE' && idx < candidates.length) {
          tryNext();
        } else if (!settled) {
          settled = true;
          acceptReject(err);
          rejectHandle(err);
        }
      });

      server.on('connection', (sock: net.Socket) => {
        if (settled) {
          sock.destroy();
          return;
        }
        if (expect && normalizeAddr(sock.remoteAddress) !== expect) {
          sock.destroy();
          return;
        }
        settled = true;
        release();
        try {
          server.close();
        } catch {
          /* ignore */
        }
        if (secureContext) {
          handshaking = sock;
          secureAcceptedDccSocket(sock, secureContext).then(
            (secured) => {
              handshaking = null;
              acceptResolve(secured);
            },
            (err: Error) => {
              handshaking = null;
              acceptReject(closedByOwner ? new DccListenerClosedError() : err);
            },
          );
          return;
        }
        acceptResolve(sock);
      });

      server.listen(port, bind, () => {
        inUse.add(port);
        reserved = true;
        if (timeoutMs !== null) arm(timeoutMs);
        resolveHandle(handle);
      });
    };

    tryNext();
  });
}
