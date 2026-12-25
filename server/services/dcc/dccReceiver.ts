// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Active-DCC receive engine (#270): one TCP socket to one file on disk.
// IRC-free and DB-free; the caller owns the dcc_transfers row.

import fs from 'fs';
import net from 'net';

import { crc32Update } from './dcc.js';
import { dialDccPeer } from './dccTls.js';

export interface DccReceiveOptions {
  /** Dotted-quad IPv4 or IPv6 literal. Unused when `socket` is set. */
  host: string;
  port: number;
  /** A connection the sender made to us for a passive offer (#1145), used
   *  instead of dialing host:port. */
  socket?: net.Socket;
  /** An `SSEND` (#1157): the dial is wrapped in TLS. */
  secure?: boolean;
  /** Bytes; 0 means unknown (finish on clean close). */
  size: number;
  /** Absolute, already de-collided by the caller. */
  destPath: string;
  /** Bytes already on disk to resume from; 0 starts fresh. */
  startOffset?: number;
  /** Also bounds the initial connect. */
  idleTimeoutMs?: number;
  /** Called per chunk with cumulative bytes. */
  onProgress?: (received: number) => void;
  /** `crc` is the CRC32 of the bytes written this session: only the appended
   *  tail on a resume. */
  onDone?: (received: number, crc: number) => void;
  onError?: (err: Error, received: number) => void;
}

export class DccReceiver {
  private socket: net.Socket | null = null;
  private out: fs.WriteStream | null = null;
  private received: number;
  private crc: number;
  private settled = false;

  constructor(private readonly opts: DccReceiveOptions) {
    this.received = opts.startOffset ?? 0;
    this.crc = 0;
  }

  get bytesReceived(): number {
    return this.received;
  }

  start(): void {
    const { host, port, idleTimeoutMs = 60_000 } = this.opts;
    const provided = this.opts.socket ?? null;
    const dial = provided ? null : dialDccPeer(host, port, this.opts.secure === true);
    const sock = provided ?? dial!.socket;
    this.socket = sock;
    sock.setTimeout(idleTimeoutMs);
    const onConnected = (): void => {
      // The file opens only once connected, so a failed connect leaves no empty
      // file. The socket stays paused until the open succeeds: data could
      // otherwise reach the advertised size before a 'wx' failure surfaces,
      // completing a transfer that never wrote to disk.
      sock.pause();
      // A resume writes at an explicit position, not at EOF, so the write
      // offset cannot drift from the byte counter if the file's length changed
      // since the caller stat'd it. 'wx' guards against a concurrent receiver.
      const startOffset = this.opts.startOffset ?? 0;
      this.out =
        startOffset > 0
          ? fs.createWriteStream(this.opts.destPath, { flags: 'r+', start: startOffset })
          : fs.createWriteStream(this.opts.destPath, { flags: 'wx' });
      this.out.on('error', (e) => this.settle(e));
      this.out.on('open', () => {
        if (!this.settled) sock.resume();
      });
    };
    if (provided) onConnected();
    else sock.on(dial!.ready, onConnected);
    // Without setEncoding the chunk is always a Buffer; the event type is wider.
    sock.on('data', (chunk) => this.onData(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    sock.on('timeout', () => this.settle(new Error('DCC transfer timed out')));
    sock.on('error', (e) => this.settle(e));
    sock.on('close', () => {
      if (this.settled) return;
      const complete = this.opts.size > 0 ? this.received >= this.opts.size : this.received > 0;
      this.settle(complete ? null : new Error('connection closed before the transfer completed'));
    });
  }

  /** Surfaces as an error to the caller. */
  cancel(): void {
    this.settle(new Error('cancelled'));
  }

  private onData(chunk: Buffer): void {
    if (this.settled || !this.out || !this.socket) return;

    // Never write past the advertised size: a sender could otherwise overshoot
    // the size the caller's disk and cap checks vetted.
    let data = chunk;
    if (this.opts.size > 0) {
      const remaining = this.opts.size - this.received;
      if (remaining <= 0) return;
      if (data.length > remaining) data = data.subarray(0, remaining);
    }
    this.received += data.length;
    this.crc = crc32Update(this.crc, data);

    // The idle timeout is off while paused for 'drain': a paused socket emits
    // no 'data', so a slow disk would trip it on a healthy transfer.
    if (!this.out.write(data)) {
      this.socket.setTimeout(0);
      this.socket.pause();
      this.out.once('drain', () => {
        if (this.settled || !this.socket) return;
        this.socket.setTimeout(this.opts.idleTimeoutMs ?? 60_000);
        this.socket.resume();
      });
    }

    // DCC ACK: cumulative bytes received, 4-byte big-endian, wrapping past 4 GiB
    // (as irssi and WeeChat). ACK-gated senders stall without it.
    const ack = Buffer.alloc(4);
    ack.writeUInt32BE(this.received % 0x1_0000_0000, 0);
    this.socket.write(ack);

    this.opts.onProgress?.(this.received);
    if (this.opts.size > 0 && this.received >= this.opts.size) this.settle(null);
  }

  private settle(err: Error | null): void {
    if (this.settled) return;
    this.settled = true;
    try {
      // end() on success so the final queued ACK flushes; destroy() discards it.
      if (err) this.socket?.destroy();
      else this.socket?.end();
    } catch {
      // socket already gone
    }
    const finish = () => {
      if (err) this.opts.onError?.(err, this.received);
      else this.opts.onDone?.(this.received, this.crc);
    };
    if (err) {
      // end(cb) on an already errored stream (ENOSPC, 'wx' EEXIST) never fires
      // 'finish', so onError would never run.
      try {
        this.out?.destroy();
      } catch {
        // already gone
      }
      finish();
    } else if (this.out) {
      // The file is flushed and closed before onDone, so the bytes are durable.
      this.out.end(finish);
    } else {
      finish();
    }
  }
}
