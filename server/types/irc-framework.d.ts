// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// irc-framework ships no types. Declares only the surface in use.

declare module 'irc-framework' {
  import { EventEmitter } from 'events';

  export interface ConnectOptions {
    host: string;
    port: number;
    tls?: boolean;
    rejectUnauthorized?: boolean;
    nick?: string;
    username?: string;
    gecos?: string;
    password?: string;
    account?: { account: string; password: string };
    /** Defaults to PLAIN when `account` is set; EXTERNAL authenticates with the
     *  TLS client certificate. Two of the library's three reads compare it
     *  case-sensitively, so it must be spelled exactly. */
    sasl_mechanism?: 'PLAIN' | 'EXTERNAL';
    /** TLS client certificate (CertFP, #459). Only the net transport forwards
     *  it; the engine transport cannot carry it, so ircConnection refuses an
     *  engine dial with one attached rather than presenting nothing. */
    client_certificate?: { certificate: string; private_key: string };
    auto_reconnect?: boolean;
    auto_reconnect_max_retries?: number;
    /** Seconds between PINGs (default 30). */
    ping_interval?: number;
    /** Seconds without a line from the server before giving up (default 120). */
    ping_timeout?: number;
    enable_chghost?: boolean;
    enable_setname?: boolean;
    enable_echomessage?: boolean;
    /** CTCP VERSION reply, or `false` to disable the built-in reply. connect()
     *  overwrites client.options, so this is the one that governs. */
    version?: string | false;
    /** Local address the outgoing socket binds to; it selects the local IP, and
     *  so the identd, the connection appears to come from. */
    outgoing_addr?: string;
    /** Transport class the Connection instantiates; unset means the built-in
     *  TCP/TLS transport. */
    transport?: new (options: never) => object;
    /** Engine mode: the connection id the engine knows this socket by. */
    engineConnId?: string;
    /** Engine mode: the RFC 1413 ident the engine answers for this socket. */
    engineIdent?: string;
    engineHooks?: {
      onTransport?(transport: unknown): void;
      onPhase?(phase: string, info: Record<string, unknown>): void;
    };
    /**
     * Read by services/irc/proxyTransport.ts (#303), not by irc-framework: its
     * built-in `socks` option has no HTTP CONNECT and drops `outgoing_addr`.
     */
    proxy?: import('../../shared/proxy.js').ProxyConfig;
  }

  export interface ClientOptions {
    version?: string;
    nick?: string;
    username?: string;
    gecos?: string;
    encoding?: string;
    enable_chghost?: boolean;
    enable_setname?: boolean;
    enable_echomessage?: boolean;
    ping_interval?: number;
    ping_timeout?: number;
  }

  export interface CapState {
    negotiating: boolean;
    requested: string[];
    enabled: string[];
    available: Map<string, unknown>;
  }

  export interface NetworkInfo {
    name: string;
    server: string;
    ircd: string;
    options: Record<string, string | undefined>;
    cap: CapState;
    /** Whether ISUPPORT offers a token (`whox`, `monitor`, …). */
    supports(feature: string): boolean;
    extractTargetGroup?(target: string): { target: string; target_group: string } | null;
  }

  export interface UserInfo {
    nick: string;
    username: string;
    gecos: string;
    host: string;
    away: boolean;
  }

  export type IrcEventPayload = Record<string, unknown>;

  export class Client extends EventEmitter {
    constructor(options?: ClientOptions);

    /**
     * who() takes its WHOX tokens from here. A 354 is parsed only if its token
     * came from next() and is not yet validated.
     */
    whox_token: { next(): number; validate(token: number): boolean };

    network: NetworkInfo;

    user: UserInfo;

    /** Socket state. cap.enabled survives a drop until the next 'connecting' event. */
    readonly connected: boolean;

    connection: {
      end(): void;
      connected: boolean;
      /** Set in the QUIT write's callback; write() then silently drops every
       *  line until the next connect(). */
      requested_disconnect: boolean;
      /** Date.now() at registration, false before it and after a close. */
      registered: number | false;
      /** Sets `registered`; called by the framework's own 'registered' listener. */
      registeredSuccessfully(): void;
      /** Every outbound line passes through here. The callback is QUIT's. */
      write(data: string, callback?: () => void): unknown;
      /** Feeds one raw inbound line through the parser and handlers. */
      addReadBuffer(line: string): void;
    };

    requestCap(cap: string): void;

    /** Caps the host added through requestCap(); irc-framework's own want list
     *  is not exposed. */
    readonly request_extra_caps: string[];

    connect(options: ConnectOptions): void;

    raw(...args: string[]): void;

    quit(message?: string): void;

    ping(message?: string): void;

    changeNick(nick: string): void;

    say(target: string, message: string, tags?: Record<string, string>): void;

    action(target: string, message: string): void;

    /** Type is uppercased. */
    ctcpRequest(target: string, type: string, ...params: string[]): void;

    /** Type is uppercased. */
    ctcpResponse(target: string, type: string, ...params: string[]): void;

    notice(target: string, message: string, tags?: Record<string, string>): void;

    tagmsg(target: string, tags?: Record<string, string>): void;

    /** Accepts a comma-separated list of channels. */
    join(channel: string, key?: string): void;

    part(channel: string, message?: string): void;

    who(target: string, cb?: (event: IrcEventPayload) => void): void;

    whois(target: string, ...args: unknown[]): void;

    addMonitor(target: string): void;

    removeMonitor(target: string): void;

    on(event: string, listener: (event: IrcEventPayload) => void): this;
    on(event: 'raw', listener: (event: { from_server: boolean; line: string }) => void): this;
  }

  export const MessageTags: { encode(tags: Record<string, string>): string };

  export function ircLineParser(line: string): {
    command: string;
    params: string[];
    tags?: Record<string, string>;
    prefix?: string;
    nick?: string;
    ident?: string;
    hostname?: string;
  };

  const defaultExport: {
    Client: typeof Client;
    ircLineParser: typeof ircLineParser;
    MessageTags: typeof MessageTags;
  };
  export default defaultExport;
}

declare module 'irc-framework/src/linebreak.js' {
  export interface LineBreakOptions {
    bytes: number;
    allowBreakingWords?: boolean;
    allowBreakingGraphemes?: boolean;
  }

  export function lineBreak(str: string, opts: LineBreakOptions): IterableIterator<string>;
}

// Internal path with no published types: the shape is hand-written from
// irc-framework/src/transports/net.js for the version in package.json.
// proxyTransport.test.ts pins the members that matter.
declare module 'irc-framework/src/transports/net.js' {
  import type { EventEmitter } from 'node:events';
  import type { Socket } from 'node:net';

  export default class NetTransport extends EventEmitter {
    constructor(options: Record<string, unknown>);
    options: Record<string, unknown>;
    socket: Socket | null;
    /** 0 disconnected, 1 connecting, 2 connected. The source's constants are
     *  module-private, so the numbers are the contract. */
    state: number;
    requested_disconnect: boolean;
    incoming_buffer: Buffer;
    connect(): void;
    close(force?: boolean): void;
    disposeSocket(): void;
    isConnected(): boolean;
    setEncoding(encoding: string): boolean;
    writeLine(line: string, cb?: () => void): void;
    debugOut(out: string): void;
    /** Also handles a socket that is already open, which a proxied dial hands back. */
    _onSocketCreate(options: Record<string, unknown>, socket: Socket): void;
    onSocketError(err: Error): void;
  }
}
