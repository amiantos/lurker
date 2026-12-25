// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// An irc-framework transport backed by the engine (server/engine.ts) instead of
// a socket. On `attached` it feeds the new Client the engine's replay and
// swallows the registration commands sent back, up to a made-up PING marker.
// The Client's PONG for the marker ends the restore, so nothing here depends on
// irc-framework's read path being synchronous.

import { EventEmitter } from 'node:events';
import type { ConnectOptions } from 'irc-framework';
import { ircLineParser } from 'irc-framework';
import { EngineLink } from './engineLink.js';
import type { FrameHandler } from './engineLink.js';
import type { EngineToApp, Gap, SeqRange } from '../engine/protocol.js';

export const ENGINE_CLOSE = {
  // The IRC socket is probably still held.
  LINK_LOST: 'ENGINE_LINK_LOST',
  UNREACHABLE: 'ENGINE_UNREACHABLE',
  // A newer app process claimed this connection.
  TAKEN_OVER: 'ENGINE_TAKEN_OVER',
  // Bad secret or protocol major.
  REFUSED: 'ENGINE_REFUSED',
  // Shutdown; the socket stays in the engine.
  DETACHED: 'ENGINE_DETACHED',
} as const;

export class EngineCloseError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// irc-framework hands the close error through as-is ('socket close' event arg).
export function engineCloseCode(err: unknown): string | null {
  if (err instanceof EngineCloseError) return err.code;
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('ENGINE_') ? code : null;
}

export type EnginePhase = 'dialing' | 'attached' | 'restored' | 'live' | 'gap';

export interface EnginePhaseInfo {
  detachedForMs?: number;
  nick?: string | null;
  channels?: string[];
  replay?: number;
  unattended?: boolean;
  swallowed?: string[];
  gap?: Gap;
  // On `live`: the backlog lines delivered since `attached` (#1069).
  backlog?: number;
  // On `attached`: the engine's id for the IRC socket. Absent from an engine
  // below protocol minor 6.
  socket?: string;
}

export interface EngineHooks {
  onTransport?(transport: EngineTransport): void;
  onPhase?(phase: EnginePhase, info: EnginePhaseInfo): void;
}

const RESTORE_MARK = '__lurker_restore__';
// Registration lines. While restoring, the replay answers them, not the network.
const SWALLOW = /^(CAP|NICK|USER|PASS|AUTHENTICATE)(\s|$)/;

/** Whether `line`, written during a restore, would be swallowed rather than
 *  sent: the outbound queue holds such a line until the restore ends (#1149). */
export function swallowedWhileRestoring(line: string): boolean {
  return SWALLOW.test(line);
}
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
// How long the engine has to answer a CONNECT sent on a ready link.
const CONNECT_REPLY_TIMEOUT_MS = Number(process.env.LURKER_ENGINE_REPLY_TIMEOUT_MS) || 30_000;

// Cheap pre-filter, wrong only towards yes; ircLineParser decides.
const BATCH_HINT = /batch/i;
// Caps on open batches and ack ranges, so a server cannot grow an ack past
// MAX_FRAME_BYTES (protocol.ts). Past either, the oldest batch is dropped.
const MAX_OPEN_BATCHES = 100;
const MAX_KEEP_RANGES = 1024;

// Expects seqs in delivery order.
function addSeq(ranges: SeqRange[], seq: number): void {
  const last = ranges.at(-1);
  if (last && last[1] === seq - 1) last[1] = seq;
  else ranges.push([seq, seq]);
}

// The replay includes the old SASL exchange. A fresh Client would answer a
// replayed `AUTHENTICATE +` from the current network row, and irc-framework
// dereferences a missing account unchecked, so the exchange is removed.
const SASL_NUMERICS = new Set(['900', '901', '902', '903', '904', '905', '906', '907', '908']);
export function sanitizeReplay(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const msg = ircLineParser(line);
    if (!msg) continue;
    const command = String(msg.command || '').toUpperCase();
    if (command === 'AUTHENTICATE' || SASL_NUMERICS.has(command)) continue;
    if (command === 'CAP' && /^(LS|ACK|NEW)$/i.test(msg.params[1] ?? '')) {
      const caps = (msg.params[msg.params.length - 1] ?? '')
        .split(' ')
        .filter((c) => c && c.split('=')[0] !== 'sasl');
      if (caps.length === 0) continue;
      const head = msg.params.slice(0, -1);
      const prefix = msg.prefix ? `:${msg.prefix} ` : '';
      out.push(`${prefix}CAP ${head.join(' ')} :${caps.join(' ')}`);
      continue;
    }
    out.push(line);
  }
  return out;
}

export interface EngineConnectOptions extends ConnectOptions {
  engineConnId: string;
  engineIdent?: string;
  engineHooks?: EngineHooks;
  // Test seams.
  engineLink?: EngineLink;
  engineConnectTimeoutMs?: number;
  engineKeepLimits?: { batches: number; ranges: number };
}

export class EngineTransport extends EventEmitter implements FrameHandler {
  readonly id: string;
  restoring = false;
  requested_disconnect = false;
  private connected = false;
  private ended = false;
  private detachedByApp = false;
  // A newer process owns the socket; nothing sent from here may touch it.
  private lostToPeer = false;
  private closeSent = false;
  private readonly link: EngineLink;
  private readonly hooks: EngineHooks | undefined;
  private pending: EngineToApp[] = [];
  private swallowed: string[] = [];
  // Lines delivered since `attached`; null outside a catch-up.
  private backlog: number | null = null;
  private replyTimer: ReturnType<typeof setTimeout> | null = null;
  // Acks are coalesced per microtask: one frame per chunk of lines.
  private ackSeq = 0;
  private ackQueued = false;
  // Open batches by reference: the seqs of each one's lines, `BATCH +` first.
  // irc-framework holds a batch's lines until it ends, so none is stored yet;
  // each ack names them for the engine to keep and redeliver on attach (#1286).
  private openBatches = new Map<string, SeqRange[]>();
  private batchesLetGo = false;
  private readonly keepLimits: { batches: number; ranges: number };
  // The engine's id for the IRC socket; null from an engine below protocol
  // minor 6. With deliveringSeq, the key of the catch-up mark (db/engineMarks.ts).
  socket: string | null = null;
  // The seq of the line being delivered. Null between lines, so deferred work
  // sees no seq rather than a stale one.
  deliveringSeq: number | null = null;
  // The line is a kept one delivered again (#1286): its raw listeners ran on
  // the last attach, its handlers did not.
  deliveringKept = false;

  constructor(readonly options: EngineConnectOptions) {
    super();
    this.id = options.engineConnId;
    this.link = options.engineLink ?? EngineLink.shared();
    this.hooks = options.engineHooks;
    this.keepLimits = options.engineKeepLimits ?? {
      batches: MAX_OPEN_BATCHES,
      ranges: MAX_KEEP_RANGES,
    };
    this.hooks?.onTransport?.(this);
  }

  isConnected(): boolean {
    return this.connected;
  }

  private debugOut(s: string): void {
    this.emit('debug', 'EngineTransport ' + s);
  }

  connect(): void {
    this.ended = false;
    this.requested_disconnect = false;
    this.detachedByApp = false;
    this.link.register(this.id, this);
    const go = () => {
      const o = this.options;
      // Checked here, where the link is ready and its protocol minor known: on a
      // cold start the first dial can outrun the engine's hello. An engine below
      // minor 5 ignores the proxy and dials direct; below minor 2, the certificate.
      if (o.proxy && !this.link.supportsProxy()) {
        this.end(
          new Error(
            'the IRC engine this deployment connects through cannot route a connection via a proxy — update the engine, or remove the proxy from this network',
          ),
        );
        return;
      }
      if (o.client_certificate && !this.link.supportsClientCert()) {
        this.end(
          new Error(
            'the IRC engine this deployment connects through cannot present a client certificate — update the engine, or remove the certificate from this network',
          ),
        );
        return;
      }
      this.link.send({
        op: 'connect',
        id: this.id,
        host: o.host,
        port: o.port,
        tls: !!o.tls,
        rejectUnauthorized: o.rejectUnauthorized !== false,
        ...(o.outgoing_addr ? { outgoingAddr: o.outgoing_addr } : {}),
        ...(o.engineIdent ? { ident: o.engineIdent } : {}),
        ...(o.client_certificate
          ? {
              clientCert: {
                cert: o.client_certificate.certificate,
                key: o.client_certificate.private_key,
              },
            }
          : {}),
        ...(o.proxy ? { proxy: o.proxy } : {}),
      });
      this.armReplyTimer();
    };
    if (this.link.state === 'ready') return go();
    void this.link
      .whenReady(this.options.engineConnectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS)
      .then((r) => {
        if (this.ended) return;
        if (r === 'ready') {
          // The link may have restarted in between and dropped the registration.
          this.link.register(this.id, this);
          return go();
        }
        if (r === 'refused') {
          this.fail(
            ENGINE_CLOSE.REFUSED,
            `the Lurker engine at ${this.link.address} refused this app (${this.link.refusedReason})`,
          );
        } else {
          this.fail(
            ENGINE_CLOSE.UNREACHABLE,
            `the Lurker engine at ${this.link.address} is unreachable`,
          );
        }
      });
  }

  private armReplyTimer(): void {
    this.clearReplyTimer();
    this.replyTimer = setTimeout(() => {
      this.replyTimer = null;
      if (this.ended || this.connected) return;
      this.fail(
        ENGINE_CLOSE.UNREACHABLE,
        `the Lurker engine at ${this.link.address} did not answer the connect request`,
      );
    }, CONNECT_REPLY_TIMEOUT_MS);
    this.replyTimer.unref();
  }

  private clearReplyTimer(): void {
    if (this.replyTimer) {
      clearTimeout(this.replyTimer);
      this.replyTimer = null;
    }
  }

  private fail(code: string, message: string): void {
    this.end(new EngineCloseError(code, message));
  }

  // No more frames in either direction. The close makes irc-framework tear the
  // Client's timers down.
  private end(err: Error | false): void {
    this.clearReplyTimer();
    this.ended = true;
    this.link.unregister(this.id, this);
    this.connected = false;
    this.restoring = false;
    this.pending = [];
    this.emit('close', err);
  }

  onLost(): void {
    if (this.ended || this.detachedByApp) return;
    const wasConnected = this.connected;
    this.connected = false;
    this.restoring = false;
    this.pending = [];
    if (wasConnected) {
      this.end(
        new EngineCloseError(
          ENGINE_CLOSE.LINK_LOST,
          `lost the link to the Lurker engine at ${this.link.address}`,
        ),
      );
    } else {
      // Mid-connect: wait for the link like a fresh connect would.
      this.clearReplyTimer();
      this.connect();
    }
  }

  onFrame(frame: EngineToApp): void {
    if (this.ended) return;
    switch (frame.op) {
      case 'dialing':
        this.clearReplyTimer();
        this.hooks?.onPhase?.('dialing', {});
        return;
      case 'open':
        this.clearReplyTimer();
        this.connected = true;
        this.socket = frame.socket || null;
        this.emit('extra', 'raw socket connected', {
          localAddress: frame.local.address,
          localPort: frame.local.port,
          remoteAddress: frame.remote.address,
          remotePort: frame.remote.port,
        });
        this.emit('open');
        return;
      case 'attached':
        this.clearReplyTimer();
        this.restore(frame);
        return;
      case 'line':
        if (this.restoring) this.pending.push(frame);
        else this.deliver(frame);
        return;
      case 'gap':
        if (this.restoring) this.pending.push(frame);
        else this.hooks?.onPhase?.('gap', { gap: frame.gap });
        return;
      case 'live':
        if (this.restoring) this.pending.push(frame);
        else {
          const backlog = this.backlog ?? 0;
          this.backlog = null;
          this.hooks?.onPhase?.('live', { backlog });
        }
        return;
      case 'detached':
        this.lostToPeer = true;
        this.fail(ENGINE_CLOSE.TAKEN_OVER, 'another Lurker process took over this connection');
        return;
      case 'closed':
        this.end(frame.error ? new Error(frame.error) : false);
        return;
      case 'error':
        // Before the socket is up, an error is the engine's answer to the CONNECT:
        // the dial failed. irc-framework has no connect timeout of its own.
        // Afterwards it is informational.
        if (!this.connected) this.end(new Error(frame.message));
        else this.debugOut(`engine error: ${frame.message}`);
        return;
      default:
        return;
    }
  }

  private restore(frame: Extract<EngineToApp, { op: 'attached' }>): void {
    this.connected = true;
    this.restoring = true;
    this.swallowed = [];
    this.backlog = 0;
    this.socket = frame.socket || null;
    this.hooks?.onPhase?.('attached', {
      detachedForMs: frame.detachedForMs,
      nick: frame.nick,
      channels: frame.channels,
      replay: frame.replay.length,
      unattended: frame.unattended,
      ...(this.socket ? { socket: this.socket } : {}),
    });
    this.emit('extra', 'raw socket connected', {
      localAddress: frame.local.address,
      localPort: frame.local.port,
      remoteAddress: frame.remote.address,
      remotePort: frame.remote.port,
    });
    try {
      // irc-framework answers 'open' with CAP LS / NICK / USER, which are swallowed.
      this.emit('open');
      for (const line of sanitizeReplay(frame.replay)) this.emit('line', line);
      this.emit('line', `PING :${RESTORE_MARK}`);
    } catch (err) {
      // A handler threw mid-replay and attaching again would throw again: end the
      // socket so the next attempt is a fresh dial.
      this.link.requestClose(this.id);
      this.closeSent = true;
      this.end(new Error(`restore failed: ${(err as Error).message}`));
    }
  }

  private finishRestore(): void {
    this.restoring = false;
    this.hooks?.onPhase?.('restored', { swallowed: this.swallowed.slice() });
    const queued = this.pending.splice(0);
    for (const f of queued) this.onFrame(f);
  }

  private deliver(frame: Extract<EngineToApp, { op: 'line' }>): void {
    if (this.backlog !== null) this.backlog++;
    const ended = this.trackBatch(frame.seq, frame.line);
    this.deliveringSeq = frame.seq;
    this.deliveringKept = frame.kept === true;
    try {
      this.emit('line', frame.line);
    } finally {
      this.deliveringSeq = null;
      this.deliveringKept = false;
    }
    // The end of a batch ran the lines it held.
    if (ended !== null) this.openBatches.delete(ended);
    // emit() runs every handler synchronously, persistence included, so the ack
    // never gets ahead of the row. Lines of an open batch are the exception; the
    // ack names them as kept.
    this.ackSeq = frame.seq;
    if (!this.ackQueued) {
      this.ackQueued = true;
      queueMicrotask(() => {
        this.ackQueued = false;
        if (this.ended || !this.connected) return;
        const keep = this.keptSeqs();
        this.link.send({
          op: 'ack',
          id: this.id,
          seq: this.ackSeq,
          ...(keep.length > 0 ? { keep } : {}),
        });
      });
    }
  }

  // Mirrors irc-framework's dispatch (commands/handler.js): a line tagged with
  // an open batch is held under it, nested BATCH lines included, so a nested
  // batch never opens. Returns the reference an untagged `BATCH -ref` ends.
  private trackBatch(seq: number, line: string): string | null {
    if (!BATCH_HINT.test(line) || !this.link.supportsAckKeep()) return null;
    let msg;
    try {
      msg = ircLineParser(line);
    } catch {
      return null;
    }
    if (!msg) return null;
    const tagged = msg.tags?.batch;
    if (tagged) {
      const open = this.openBatches.get(tagged);
      if (open) addSeq(open, seq);
      return null;
    }
    if (String(msg.command).toUpperCase() !== 'BATCH') return null;
    const param = msg.params[0] ?? '';
    const ref = param.slice(1);
    if (!ref) return null;
    if (param[0] === '-') return this.openBatches.has(ref) ? ref : null;
    if (param[0] !== '+') return null;
    // A reference started again starts over, as irc-framework's cache does.
    this.openBatches.delete(ref);
    this.openBatches.set(ref, [[seq, seq]]);
    if (this.openBatches.size > this.keepLimits.batches) this.letGoOfOldestBatch();
    return null;
  }

  private letGoOfOldestBatch(): void {
    const oldest = this.openBatches.keys().next().value;
    if (oldest === undefined) return;
    this.openBatches.delete(oldest);
    if (this.batchesLetGo) return;
    this.batchesLetGo = true;
    console.warn(
      `[engine] ${this.id}: the server has too many batches open, or one too broken up, to keep them all for a restart; the oldest (${oldest}) is no longer kept`,
    );
  }

  // Every open batch's lines as ascending ranges, for the ack.
  private keptSeqs(): SeqRange[] {
    if (!this.link.supportsAckKeep()) this.openBatches.clear();
    for (;;) {
      if (this.openBatches.size === 0) return [];
      const all = [...this.openBatches.values()].flat().toSorted((a, b) => a[0] - b[0]);
      const out: SeqRange[] = [];
      for (const [from, to] of all) {
        const last = out.at(-1);
        if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
        else out.push([from, to]);
      }
      if (out.length <= this.keepLimits.ranges) return out;
      this.letGoOfOldestBatch();
    }
  }

  // irc-framework passes a callback only from Connection.end(), after the QUIT.
  // It is called synchronously so the `close` frame follows the QUIT on the link,
  // ahead of a fresh CONNECT for the same id, which must not attach to the old socket.
  writeLine(line: string, cb?: () => void): void {
    if (this.restoring) {
      if (line === `PONG ${RESTORE_MARK}` || line === `PONG :${RESTORE_MARK}`) {
        this.finishRestore();
        cb?.();
        return;
      }
      if (SWALLOW.test(line)) {
        this.swallowed.push(line);
        cb?.();
        return;
      }
    }
    if (this.connected) this.link.send({ op: 'write', id: this.id, line });
    else this.debugOut('writeLine() called when not connected');
    cb?.();
  }

  // A no-op after detach() (the socket outlives this process) and after a
  // takeover (it is someone else's). During a link outage the close is sent
  // when the link is back.
  close(): void {
    this.requested_disconnect = true;
    if (this.detachedByApp || this.lostToPeer || this.closeSent) return;
    this.closeSent = true;
    this.link.requestClose(this.id);
    // Ended here rather than on the engine's `closed`: the Client's timers must be
    // torn down before a successor claims the same id, or a stale PING or
    // ping-timeout QUIT lands on the successor's socket.
    if (!this.ended) this.end(false);
  }

  // Leaves the IRC socket alive in the engine for the next app process. The
  // DETACHED code tells ircConnection the network did not change: no presence
  // sweep, no "Disconnected" row.
  detach(): void {
    if (this.detachedByApp || this.ended) return;
    this.detachedByApp = true;
    this.requested_disconnect = true;
    this.link.send({ op: 'detach', id: this.id });
    this.link.noteDetached(this.id);
    this.end(new EngineCloseError(ENGINE_CLOSE.DETACHED, 'detached; the engine keeps the socket'));
  }

  disposeSocket(): void {
    this.clearReplyTimer();
    this.ended = true;
    this.link.unregister(this.id, this);
  }

  setEncoding(encoding: string): boolean {
    return encoding === 'utf8';
  }
}
