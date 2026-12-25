// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Dial path A (#303): the app's own socket through a proxy. Also pins the
// irc-framework internals ProxyTransport subclasses, so a version bump that
// moves them fails here.

import net from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';
import NetTransport from 'irc-framework/src/transports/net.js';
import { FakeProxy } from '../../utils/fakeProxy.js';
import { ProxyTransport } from './proxyTransport.js';
import type { ProxyConfig } from '../../../shared/proxy.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn();
});

/** A plaintext ircd that greets first and records the lines it is sent. */
async function fakeIrcServer(): Promise<{ host: string; port: number; lines: string[] }> {
  const lines: string[] = [];
  const live = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    live.add(sock);
    sock.on('close', () => live.delete(sock));
    sock.on('error', () => {});
    sock.setEncoding('utf8');
    sock.write(':fake 020 * :Please wait\r\n');
    sock.on('data', (chunk: string) => {
      for (const line of String(chunk).split('\r\n')) if (line) lines.push(line);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const s of live) s.destroy();
        server.close(() => resolve());
      }),
  );
  const addr = server.address() as net.AddressInfo;
  return { host: '127.0.0.1', port: addr.port, lines };
}

async function proxyTo(
  protocol: 'socks5' | 'http',
  ircd: { host: string; port: number },
): Promise<{ proxy: FakeProxy; config: ProxyConfig }> {
  const proxy = await FakeProxy.start({ protocol, forwardTo: ircd });
  cleanups.push(() => proxy.stop());
  return { proxy, config: { type: protocol, host: '127.0.0.1', port: proxy.port } };
}

// ProxyTransport calls or assigns each of these on the unpublished base class.
describe('irc-framework net transport internals', () => {
  it('still has the members ProxyTransport builds on', () => {
    const t = new NetTransport({ host: 'h', port: 1 });
    const members = [
      '_onSocketCreate',
      'disposeSocket',
      'onSocketError',
      'setEncoding',
      'writeLine',
      'close',
      'debugOut',
    ];
    // One assertion, so a failure lists every missing member.
    const missing = members.filter(
      (m) => typeof (t as unknown as Record<string, unknown>)[m] !== 'function',
    );
    expect(missing).toEqual([]);
  });

  it('still accepts an ALREADY-CONNECTED socket', async () => {
    // A proxied dial hands back an open socket, so `_onSocketCreate` has to
    // fire the connect callbacks itself when readyState is not 'opening'.
    const ircd = await fakeIrcServer();
    const t = new NetTransport({ host: ircd.host, port: ircd.port });
    const sock = net.connect(ircd);
    await new Promise<void>((resolve) => sock.once('connect', () => resolve()));
    const opened = new Promise<boolean>((resolve) => t.once('open', () => resolve(true)));
    t.socket = sock;
    t._onSocketCreate(t.options, sock);
    expect(await opened).toBe(true);
    expect(t.isConnected()).toBe(true);
    t.close(true);
  });
});

describe.each(['socks5', 'http'] as const)('ProxyTransport over %s', (protocol) => {
  it('reaches the ircd and passes lines both ways', async () => {
    const ircd = await fakeIrcServer();
    const { proxy, config } = await proxyTo(protocol, ircd);
    const transport = new ProxyTransport({
      host: 'irc.example.org',
      port: 6667,
      proxy: config,
    } as unknown as Record<string, unknown>);

    const first = new Promise<string>((resolve) => transport.once('line', resolve));
    transport.connect();
    // The ircd speaks first, so this line arrives only if the tunnelled
    // socket's buffered bytes survived the hand-off from proxyDial.
    expect(await first).toContain('020');

    // The proxy gets the hostname, not a locally resolved address.
    expect(proxy.lastRequest).toMatchObject({ addressType: 'domain', host: 'irc.example.org' });

    transport.writeLine('NICK someone');
    await new Promise((r) => setTimeout(r, 50));
    expect(ircd.lines).toContain('NICK someone');
    transport.close(true);
  });

  it('closes with the proxy error when the proxy refuses', async () => {
    // Otherwise the Client waits for an 'open' that never comes.
    const proxy = await FakeProxy.start({ protocol, reject: protocol === 'socks5' ? 0x02 : 403 });
    cleanups.push(() => proxy.stop());
    const transport = new ProxyTransport({
      host: 'irc.example.org',
      port: 6667,
      proxy: { type: protocol, host: '127.0.0.1', port: proxy.port },
    } as unknown as Record<string, unknown>);

    const closed = new Promise<unknown>((resolve) => transport.once('close', resolve));
    transport.connect();
    const err = (await closed) as { code?: string; message?: string };
    expect(err.code).toMatch(/^PROXY_/);
    // The message names the proxy, not the ircd.
    expect(err.message).toContain('127.0.0.1');
  });

  it('abandons a dial that is closed while still in flight', async () => {
    // The base close() returns early when there is no socket, as during a
    // proxy dial; without the abandon flag the dial resolves into an orphan.
    const ircd = await fakeIrcServer();
    const { config } = await proxyTo(protocol, ircd);
    const transport = new ProxyTransport({
      host: 'irc.example.org',
      port: 6667,
      proxy: config,
    } as unknown as Record<string, unknown>);
    let opened = false;
    transport.on('open', () => {
      opened = true;
    });
    transport.connect();
    transport.close(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(opened).toBe(false);
    expect(transport.socket).toBeNull();
  });

  it('dials directly when no proxy is configured', async () => {
    // Reachable when a network's proxy is cleared without rebuilding the Client.
    const ircd = await fakeIrcServer();
    const transport = new ProxyTransport({
      host: ircd.host,
      port: ircd.port,
    } as unknown as Record<string, unknown>);
    const first = new Promise<string>((resolve) => transport.once('line', resolve));
    transport.connect();
    expect(await first).toContain('020');
    transport.close(true);
  });
});
