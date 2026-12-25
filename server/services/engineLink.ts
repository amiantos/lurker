// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The app's one link to the IRC engine (server/engine.ts), enabled by
// LURKER_ENGINE_URL. One TCP link per process carries every connection's frames.
// It heartbeats so a half-open link (an expired NAT entry) is noticed in
// seconds, before the IRC ping timeout misreads the silence as a disconnect.

import net from 'node:net';
import { EventEmitter } from 'node:events';
import {
  FrameReader,
  PROTOCOL_MAJOR,
  encodeFrame,
  isIdentStatus,
  parseHostPort,
} from '../engine/protocol.js';
import { instanceId } from '../db/instanceId.js';
import type { AppToEngine, EngineToApp, IdentStatus } from '../engine/protocol.js';
import { APP_VERSION } from '../utils/userAgent.js';

// Generation for the engine's newest-wins rule: start time in ms (the unit
// every app version has sent, so a rollback still orders), pid as a fractional
// tiebreak. The engine reads an equal generation as the same process, so two
// processes must not share one, as two started in the same millisecond would.
const PROCESS_GENERATION = Date.now() + (process.pid % 1000) / 1000;

// `<instance>:<userId>:<networkId>`. Rowids collide across Lurker databases
// sharing one engine, hence the instance prefix.
export function engineConnectionId(userId: number, networkId: number): string {
  return `${instanceId()}:${userId}:${networkId}`;
}

export function isOurConnectionId(id: string): boolean {
  return id.startsWith(`${instanceId()}:`);
}

let urlWarned = false;

// Accepts `tcp://host:port` or `host:port`. Returns null instead of throwing:
// read at module top level in server.ts.
export function parseEngineUrl(raw: string | undefined): { host: string; port: number } | null {
  const s = (raw || '').trim();
  if (!s) return null;
  const authority = s
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .trim();
  try {
    return parseHostPort(authority, { host: '127.0.0.1', port: 8016 });
  } catch (err) {
    if (!urlWarned) {
      urlWarned = true;
      console.error(
        `[lurker] LURKER_ENGINE_URL is not usable (${(err as Error).message}) — engine mode is off; expected tcp://host:port`,
      );
    }
    return null;
  }
}

let disabledReason: string | null = null;

// Protocol minor at which `connect` carries a proxy (#303).
const PROXY_MINOR = 5;
// Protocol minor at which `ack` names lines to keep (#1286).
const ACK_KEEP_MINOR = 7;
// Protocol minor at which the engine follows every RENAME ergo sends (#858).
const CHANNEL_RENAME_MINOR = 9;
// Protocol minor at which `connect` carries a client certificate (#459).
export const CLIENT_CERT_MINOR = 2;

export function engineConfigured(): boolean {
  return disabledReason === null && parseEngineUrl(process.env.LURKER_ENGINE_URL) !== null;
}

export function disableEngineMode(reason: string): void {
  disabledReason = reason;
}

export function engineDisabledReason(): string | null {
  return disabledReason;
}

export type LinkState = 'idle' | 'connecting' | 'ready' | 'down' | 'refused';

export interface FrameHandler {
  onFrame(frame: EngineToApp): void;
  // The link dropped, not the IRC socket. Handlers are unregistered before
  // this fires.
  onLost(): void;
}

function envInt(name: string, fallback: number): number {
  const n = Number((process.env[name] || '').trim());
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export interface EngineLinkOptions {
  host: string;
  port: number;
  secret: string;
  retryBaseMs?: number;
  retryMaxMs?: number;
  heartbeatMs?: number;
  log?: (line: string, level?: 'info' | 'warn' | 'error') => void;
}

const DEFAULT_HEARTBEAT_MS = 15_000;

export class EngineLink extends EventEmitter {
  state: LinkState = 'idle';
  engineVersion: string | null = null;
  // The engine's protocol minor from its last hello; null until one arrives.
  // Minors are additive, so only ever compare with >=.
  engineMinor: number | null = null;
  // From the hello or a later `ident` (minor 8); null for an engine too old
  // to say.
  private engineIdent: IdentStatus | null = null;
  refusedReason: string | null = null;

  private socket: net.Socket | null = null;
  private reader = new FrameReader();
  private readonly handlers = new Map<string, FrameHandler>();
  // Ids the engine holds for this app: seeded by hello, updated by frames.
  private readonly heldSet = new Set<string>();
  // Closes requested while the link was down, sent on reconnect before 'ready'.
  private readonly pendingCloses = new Set<string>();
  // Ids this link sent a `close` for; a later `held` offer for one is stale:
  // the close is ahead of it on the link, which the engine reads in order.
  // Cleared by a `connect` for the id and at the next hello.
  private readonly closedHere = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastFrameAt = 0;
  private attempt = 0;
  private stopped = false;
  private everReady = false;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly heartbeatMs: number;
  private readonly log: (line: string, level?: 'info' | 'warn' | 'error') => void;

  constructor(readonly opts: EngineLinkOptions) {
    super();
    // One waiter per network on whenReady()/awaitSettled(); the default cap
    // is 10.
    this.setMaxListeners(0);
    this.retryBaseMs = opts.retryBaseMs ?? envInt('LURKER_ENGINE_RETRY_BASE_MS', 1000);
    this.retryMaxMs = opts.retryMaxMs ?? 15_000;
    this.heartbeatMs =
      opts.heartbeatMs ?? envInt('LURKER_ENGINE_HEARTBEAT_MS', DEFAULT_HEARTBEAT_MS);
    this.log =
      opts.log ??
      ((line, level = 'info') => {
        const fn =
          level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
        fn(`[lurker] engine: ${line}`);
      });
  }

  private static instance: EngineLink | null = null;

  static shared(): EngineLink {
    if (!EngineLink.instance) {
      const url = parseEngineUrl(process.env.LURKER_ENGINE_URL);
      EngineLink.instance = new EngineLink({
        host: url?.host ?? '127.0.0.1',
        port: url?.port ?? 8016,
        secret: (process.env.LURKER_ENGINE_SECRET || '').trim(),
      });
    }
    return EngineLink.instance;
  }

  // Resolves once the old link's socket is closed.
  static resetForTests(): Promise<void> {
    const stopping = EngineLink.instance?.stop() ?? Promise.resolve();
    EngineLink.instance = null;
    disabledReason = null;
    return stopping;
  }

  get address(): string {
    return `${this.opts.host}:${this.opts.port}`;
  }

  get held(): string[] {
    return [...this.heldSet];
  }

  holds(id: string): boolean {
    return this.heldSet.has(id);
  }

  /** False until a hello has been seen: an unknown engine may drop the
   *  certificate (#459). */
  supportsClientCert(): boolean {
    return this.engineMinor !== null && this.engineMinor >= CLIENT_CERT_MINOR;
  }

  /** An engine below this minor ignores the proxy field and dials direct,
   *  reporting success and exposing the user's address (#303). */
  supportsProxy(): boolean {
    return this.engineMinor !== null && this.engineMinor >= PROXY_MINOR;
  }

  // null when the engine predates the report or the link is not up (#1139):
  // a status from before a drop does not describe the engine that answers next.
  identStatus(): IdentStatus | null {
    return this.state === 'ready' ? this.engineIdent : null;
  }

  /** An engine below this minor keeps the old name for a RENAME sent without
   *  a reason, as ergo sends it (#858). */
  followsChannelRename(): boolean {
    return this.engineMinor !== null && this.engineMinor >= CHANNEL_RENAME_MINOR;
  }

  /** An engine below this minor ignores the keep field and forgets the lines
   *  (#1286). */
  supportsAckKeep(): boolean {
    return this.engineMinor !== null && this.engineMinor >= ACK_KEEP_MINOR;
  }

  start(): void {
    if (this.stopped || this.state !== 'idle') return;
    this.connectOnce();
  }

  // Resolves once the first attempt is ready, refused or down, or the timeout
  // passes while still connecting.
  awaitSettled(timeoutMs: number): Promise<LinkState> {
    if (this.state !== 'idle' && this.state !== 'connecting') return Promise.resolve(this.state);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.off('ready', done);
        this.off('refused', done);
        this.off('down', done);
        resolve(this.state);
      };
      const timer = setTimeout(done, timeoutMs);
      this.on('ready', done);
      this.on('refused', done);
      this.on('down', done);
    });
  }

  // 'refused' is terminal; 'timeout' means the engine stayed unreachable for
  // the whole window.
  whenReady(timeoutMs: number): Promise<'ready' | 'refused' | 'timeout'> {
    if (this.state === 'ready') return Promise.resolve('ready');
    if (this.state === 'refused') return Promise.resolve('refused');
    this.start();
    return new Promise((resolve) => {
      const finish = (r: 'ready' | 'refused' | 'timeout') => {
        clearTimeout(timer);
        this.off('ready', onReady);
        this.off('refused', onRefused);
        resolve(r);
      };
      const onReady = () => finish('ready');
      const onRefused = () => finish('refused');
      const timer = setTimeout(() => finish('timeout'), timeoutMs);
      this.on('ready', onReady);
      this.on('refused', onRefused);
    });
  }

  register(id: string, handler: FrameHandler): void {
    this.handlers.set(id, handler);
  }

  unregister(id: string, handler?: FrameHandler): void {
    if (!handler || this.handlers.get(id) === handler) this.handlers.delete(id);
  }

  send(frame: AppToEngine): boolean {
    if (this.state !== 'ready' || !this.socket || this.socket.destroyed) return false;
    if (frame.op === 'close') this.closedHere.add(frame.id);
    else if (frame.op === 'connect') this.closedHere.delete(frame.id);
    this.socket.write(encodeFrame(frame));
    return true;
  }

  // Sent now if the link is up, otherwise on reconnect.
  requestClose(id: string): void {
    this.heldSet.delete(id);
    if (!this.send({ op: 'close', id })) this.pendingCloses.add(id);
  }

  noteDetached(id: string): void {
    this.heldSet.delete(id);
  }

  simulateLoss(): void {
    this.socket?.destroy();
  }

  // Half-closes instead of destroying: destroy() can discard queued writes
  // (the last `detach`/`close` frames) with a RST (#894, Linux). Resolves once
  // the socket is closed.
  stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.stopHeartbeat();
    const socket = this.socket;
    this.socket = null;
    // Frames the engine writes before it reads the FIN must not be routed.
    if (this.state !== 'refused') this.state = 'down';
    if (!socket || socket.destroyed) return Promise.resolve();
    socket.end();
    return new Promise((resolve) => {
      // Bounds the wait on a peer that never answers the FIN.
      const timer = setTimeout(() => socket.destroy(), 2000);
      socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private startHeartbeat(socket: net.Socket): void {
    this.stopHeartbeat();
    this.lastFrameAt = Date.now();
    let lastBeat = Date.now();
    this.heartbeatTimer = setInterval(() => {
      if (this.socket !== socket) return this.stopHeartbeat();
      const now = Date.now();
      const overran = now - lastBeat > this.heartbeatMs * 2;
      lastBeat = now;
      // A late beat means the event loop was starved, not the link: ping again
      // instead of dropping.
      if (!overran && now - this.lastFrameAt > this.heartbeatMs * 3) {
        this.log(
          `no answer from ${this.address} for ${now - this.lastFrameAt}ms — dropping the link`,
          'warn',
        );
        socket.destroy();
        return;
      }
      this.send({ op: 'ping' });
    }, this.heartbeatMs);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private connectOnce(): void {
    this.state = 'connecting';
    this.reader = new FrameReader();
    const socket = net.connect(this.opts.port, this.opts.host);
    this.socket = socket;
    let sawHello = false;
    socket.setEncoding('utf8');
    socket.setKeepAlive(true, 10_000);
    // Frames are small; Nagle would hold each behind the previous one's ack.
    socket.setNoDelay(true);
    socket.on('connect', () => {
      socket.write(
        encodeFrame({
          op: 'hello',
          protocol: PROTOCOL_MAJOR,
          secret: this.opts.secret,
          instance: instanceId(),
          app: { version: APP_VERSION, startedAt: PROCESS_GENERATION },
        }),
      );
    });
    socket.on('data', (chunk: string) => {
      // A stopped link still reads to EOF; those frames are dropped.
      if (this.socket !== socket) return;
      this.lastFrameAt = Date.now();
      let frames: EngineToApp[];
      try {
        frames = this.reader.push(chunk) as EngineToApp[];
      } catch (err) {
        this.log(`dropping link: ${(err as Error).message}`, 'warn');
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (!sawHello) {
          if (frame.op === 'hello') {
            sawHello = true;
            this.state = 'ready';
            this.heldSet.clear();
            this.closedHere.clear();
            for (const id of frame.held) this.heldSet.add(id);
            this.engineVersion = frame.engine.version;
            // Engines that predate the field are minor 1.
            this.engineMinor = typeof frame.minor === 'number' ? frame.minor : 1;
            const ident = frame.engine.ident;
            this.engineIdent = isIdentStatus(ident) ? ident : null;
            if (this.everReady) {
              this.log(`link restored to ${this.address} after ${this.attempt} attempt(s)`);
            }
            this.everReady = true;
            this.attempt = 0;
            this.startHeartbeat(socket);
            // Pending closes go out before 'ready', so nobody adopts those
            // sockets.
            for (const id of this.pendingCloses) {
              this.heldSet.delete(id);
              this.send({ op: 'close', id });
            }
            this.pendingCloses.clear();
            this.emit('ready');
            continue;
          }
          if (frame.op === 'error') {
            // Not retryable: engine mode ends for this process and
            // connections dial IRC directly.
            this.refusedReason = frame.message;
            this.state = 'refused';
            this.stopped = true;
            disableEngineMode(frame.message);
            this.log(
              `refused by ${this.address}: ${frame.message} — falling back to dialing IRC directly`,
              'error',
            );
            this.emit('refused', frame.message);
            socket.destroy();
            return;
          }
          continue;
        }
        this.route(frame);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopHeartbeat();
      const wasReady = this.state === 'ready';
      if (this.state !== 'refused') this.state = 'down';
      if (wasReady) {
        this.log(
          `link to ${this.address} lost — holding IRC connections in the engine, re-attaching`,
          'warn',
        );
        const lost = [...this.handlers.values()];
        this.handlers.clear();
        this.emit('lost');
        for (const h of lost) h.onLost();
      } else if (this.attempt === 0 && this.state === 'down') {
        this.log(`unreachable at ${this.address} — retrying`, 'warn');
        this.emit('down');
      }
      this.scheduleRetry();
    });
  }

  private route(frame: EngineToApp): void {
    switch (frame.op) {
      case 'ping':
        this.send({ op: 'pong' });
        return;
      case 'pong':
        return;
      case 'ident':
        if (isIdentStatus(frame.status)) this.engineIdent = frame.status;
        return;
      case 'attached':
      case 'open':
        this.heldSet.add(frame.id);
        break;
      case 'closed':
      case 'detached':
        this.heldSet.delete(frame.id);
        break;
      case 'held':
        // An unclaimed session the hello could not list; goes to whoever
        // reconciles. Stale if this link already sent a close for it.
        if (this.closedHere.has(frame.id)) return;
        this.heldSet.add(frame.id);
        this.emit('held', frame.id);
        return;
      default:
        break;
    }
    if ('id' in frame && typeof frame.id === 'string') {
      const h = this.handlers.get(frame.id);
      if (h) h.onFrame(frame);
      else if (frame.op !== 'closed' && frame.op !== 'detached') {
        // A connection this process never claimed or has released,
        // typically the answer to an orphan close.
        this.emit('unrouted', frame);
      }
      return;
    }
    this.emit('frame', frame);
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return;
    const delay = Math.min(this.retryBaseMs * 2 ** this.attempt, this.retryMaxMs);
    this.attempt++;
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = null;
        if (!this.stopped) this.connectOnce();
      },
      delay + Math.floor(Math.random() * 250),
    );
  }
}

// Not awaited by server.ts: a down engine must not hold up the HTTP listener.
export function startEngineLink(timeoutMs = 5000): Promise<LinkState> {
  const link = EngineLink.shared();
  link.start();
  return link.awaitSettled(timeoutMs).then((state) => {
    if (state === 'ready') {
      console.log(
        `[lurker] engine mode: attached to ${link.address} (engine ${link.engineVersion}, holding ${link.held.length} connection(s))`,
      );
    } else if (state === 'refused') {
      console.error(
        `[lurker] engine at ${link.address} refused this app (${link.refusedReason}) — falling back to dialing IRC directly for this run. Fix LURKER_ENGINE_SECRET or update the engine, then restart.`,
      );
    } else {
      console.warn(
        `[lurker] engine at ${link.address} did not answer within ${timeoutMs}ms — staying in engine mode; IRC connections will open once it is reachable`,
      );
    }
    return state;
  });
}

export function stopEngineLink(): Promise<void> {
  return EngineLink.shared().stop();
}
