// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The app's own socket dialled through a proxy (#303): irc-framework's net
// transport with `connect()` overridden.
// irc-framework's `socks` option is unused: it is SOCKS5-only, has no HTTP
// CONNECT, and drops `outgoing_addr` on its proxied branch.
// proxyTransport.test.ts pins the base-class internals this relies on.

import net from 'node:net';
import tls from 'node:tls';
import NetTransport from 'irc-framework/src/transports/net.js';
import { dialThroughProxy, ProxyDialError } from '../../utils/proxyDial.js';
import type { ProxyConfig } from '../../../shared/proxy.js';

// A proxied dial's budget: what irc-framework gives a direct dial at its
// default ping settings (30 + 120 s).
const DEFAULT_DIAL_TIMEOUT_MS = 150_000;

// The base transport's module-private state enum. `_onSocketCreate` sets
// CONNECTED itself.
const SOCK_CONNECTING = 1;

export class ProxyTransport extends NetTransport {
  /** Set when close()/disposeSocket() arrives mid-dial. The base `close()`
   *  returns early with no socket, so the dial would resolve into an orphan. */
  private dialAbandoned = false;

  override connect(): void {
    const options = this.options as {
      host: string;
      port: number;
      tls?: boolean;
      ssl?: boolean;
      encoding?: string;
      rejectUnauthorized?: boolean;
      outgoing_addr?: string;
      proxy?: ProxyConfig;
      client_certificate?: { certificate: string; private_key: string };
    };
    const proxy = options.proxy;
    if (!proxy) {
      // Reachable if a network's proxy is cleared without the Client being rebuilt.
      super.connect();
      return;
    }

    this.debugOut('connect() through a proxy');
    // The reset the base class opens with. Skipping it leaves the previous
    // socket's bytes at the head of the new line buffer.
    this.disposeSocket();
    this.requested_disconnect = false;
    this.dialAbandoned = false;
    this.incoming_buffer = Buffer.from('');
    if (!options.encoding || !this.setEncoding(options.encoding)) this.setEncoding('utf8');
    this.state = SOCK_CONNECTING;

    const useTls = !!(options.tls || options.ssl);
    void dialThroughProxy(
      proxy,
      { host: options.host, port: options.port || 6667 },
      {
        localAddress: options.outgoing_addr,
        deadlineMs: DEFAULT_DIAL_TIMEOUT_MS,
      },
    )
      .then((tunnel) => {
        if (this.dialAbandoned) {
          tunnel.destroy();
          return;
        }
        // An IP literal is not a valid SNI server name.
        const servername = net.isIP(options.host) ? undefined : options.host;
        const socket: net.Socket = useTls
          ? tls.connect({
              socket: tunnel,
              servername,
              rejectUnauthorized: options.rejectUnauthorized,
              key: options.client_certificate?.private_key,
              cert: options.client_certificate?.certificate,
            })
          : tunnel;
        this.socket = socket;
        // Must run synchronously here: the tunnelled socket resumes on a
        // setImmediate (proxyDial), and the listeners have to be bound by then.
        this._onSocketCreate(this.options, socket);
      })
      .catch((err: unknown) => {
        if (this.dialAbandoned) return;
        // The base class's error path, as for a refused TCP connect. Otherwise
        // the Client waits for a socket that never opens.
        const wrapped =
          err instanceof ProxyDialError ? err : new Error(`proxy dial failed: ${String(err)}`);
        this.onSocketError(wrapped);
        this.state = 0;
        this.emit('close', wrapped);
      });
  }

  override close(force?: boolean): void {
    this.dialAbandoned = true;
    super.close(force);
  }

  override disposeSocket(): void {
    this.dialAbandoned = true;
    super.disposeSocket();
  }
}

export default ProxyTransport;
