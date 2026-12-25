// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// DCC SEND engine (#1086): one file on disk to one already-connected socket.
// IRC-free and DB-free; the caller owns the dcc_transfers row and the CTCP
// handshake.
//
// A send is done when the receiver's ACK equals the size mod 2^32, as irssi
// (dcc-send.c:303-310). A receiver that closes having ACKed something must have
// ACKed all of it; one that never ACKs is done on a clean close once everything
// is sent. ACKs count from the start of the file, including what a resume
// skipped (irssi dcc-resume.c:127), and are credited only up to what was sent.
//
// The FIN waits a while for the final ACK, as irssi, HexChat and KVIrc senders do:
// through znc's bouncedcc a FIN tears down the user's side before their last
// ACK is relayed. A receiver that has never ACKed may be waiting for the FIN and
// gets it after a short wait: a small file is read to its end before the first
// ACK can arrive.

import fs from 'fs';
import net from 'net';

const ACK_MODULUS = 0x1_0000_0000;

export interface DccSendOptions {
  /** Already connected to the receiver. */
  socket: net.Socket;
  filePath: string;
  /** Bytes; the receiver expects exactly this many. */
  size: number;
  /** Resume offset the receiver asked for; 0 = whole file. */
  startOffset?: number;
  idleTimeoutMs?: number;
  /** With everything sent, how long a receiver that ACKs gets to confirm it
   *  all before the FIN. */
  finalAckGraceMs?: number;
  /** With everything sent and no ACK yet, how long to wait for one before
   *  taking the receiver for one that never ACKs. */
  firstAckWaitMs?: number;
  /** Bytes the receiver has confirmed, or, from a receiver that never ACKs, the
   *  bytes sent. */
  onProgress?: (confirmed: number) => void;
  onDone?: (size: number) => void;
  /** `confirmed` is as onProgress reports it. */
  onError?: (err: Error, confirmed: number) => void;
}

export class DccSender {
  private readonly socket: net.Socket;
  private stream: fs.ReadStream | null = null;
  private sent: number;
  // Whether the receiver ACKs at all, and the most it has confirmed, in bytes
  // from the file's start.
  private acks = false;
  private confirmed: number;
  private grace: ReturnType<typeof setTimeout> | null = null;
  // Bytes still in the socket's buffer when the receiver hung up: for one that
  // never ACKs, the only sign it left before it had everything.
  private unflushedAtEnd = 0;
  private finishedReading = false;
  private settled = false;
  // The most onProgress has said, so it never goes back: bytes sent until the
  // first ACK, then ACKs, which trail what was sent.
  private reported: number;

  constructor(private readonly opts: DccSendOptions) {
    this.socket = opts.socket;
    this.sent = opts.startOffset ?? 0;
    this.confirmed = opts.startOffset ?? 0;
    this.reported = opts.startOffset ?? 0;
  }

  get bytesConfirmed(): number {
    return this.acks ? this.confirmed : this.sent;
  }

  start(): void {
    const {
      filePath,
      size,
      startOffset = 0,
      idleTimeoutMs = 120_000,
      finalAckGraceMs = 30_000,
      firstAckWaitMs = 5_000,
    } = this.opts;
    const sock = this.socket;
    // The idle timeout stays on while waiting for 'drain': a receiver that stops
    // reading but keeps its socket open would otherwise hold the send forever.
    sock.setTimeout(idleTimeoutMs);
    sock.on('timeout', () => this.settle(new Error('DCC send timed out')));
    sock.on('error', (e) => this.settle(e));

    // ACKs are 4-byte big-endian cumulative counts and can arrive fragmented.
    // Sending is not gated on them (fast send).
    let ackBuf = Buffer.alloc(0);
    sock.on('data', (chunk: Buffer | string) => {
      ackBuf = Buffer.concat([ackBuf, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
      while (ackBuf.length >= 4) {
        this.noteAck(ackBuf.readUInt32BE(0));
        ackBuf = ackBuf.subarray(4);
      }
      if (this.finishedReading && this.confirmed === size) this.settle(null);
    });

    sock.on('end', () => {
      this.unflushedAtEnd = sock.writableLength;
    });
    sock.on('close', () => {
      if (this.settled) return;
      if (!this.finishedReading) {
        this.settle(new Error('receiver closed before the transfer finished'));
      } else if (this.acks && this.confirmed !== size) {
        this.settle(
          new Error(`receiver closed having confirmed ${this.confirmed} of ${size} bytes`),
        );
      } else if (!this.acks && this.unflushedAtEnd > 0) {
        this.settle(new Error('receiver closed before the transfer finished'));
      } else {
        this.settle(null);
      }
    });

    // Nothing left to send (an empty file, or a resume at the end): the close
    // handler judges it.
    if (size <= startOffset) {
      this.finishedReading = true;
      sock.end();
      return;
    }

    this.stream = fs.createReadStream(filePath, { start: startOffset, end: size - 1 });
    this.stream.on('error', (e) => this.settle(e));
    this.stream.on('data', (chunk: Buffer | string) => {
      if (this.settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      this.sent += buf.length;
      if (!this.acks) this.report(this.sent);
      if (!sock.write(buf)) {
        this.stream?.pause();
        sock.once('drain', () => {
          if (!this.settled) this.stream?.resume();
        });
      }
    });
    this.stream.on('end', () => {
      if (this.settled) return;
      this.finishedReading = true;
      if (this.sent !== size) {
        // The file shrank mid-send.
        this.settle(new Error(`the file ended at ${this.sent} of ${size} bytes`));
        return;
      }
      // The final ACK can arrive before the read ends.
      if (this.confirmed === size) {
        this.settle(null);
        return;
      }
      // A receiver that ACKs completes the send in the data handler, and the
      // FIN waits finalAckGraceMs for that. One that never ACKs may be waiting
      // for the FIN.
      const fin = (): void => {
        if (!this.settled) sock.end();
      };
      const firstWait = Math.min(firstAckWaitMs, finalAckGraceMs);
      this.grace = setTimeout(() => {
        if (!this.acks) fin();
        else this.grace = setTimeout(fin, finalAckGraceMs - firstWait);
      }, firstWait);
    });
  }

  private noteAck(ack: number): void {
    this.acks = true;
    // The ACK is the low 32 bits of a count that can pass 4 GiB. It stands for
    // the largest count at or below what was sent with those low bits, and
    // never moves backwards.
    const back = (((this.sent - ack) % ACK_MODULUS) + ACK_MODULUS) % ACK_MODULUS;
    const abs = this.sent - back;
    if (abs > this.confirmed) {
      this.confirmed = abs;
      this.report(abs);
    }
  }

  private report(n: number): void {
    if (n <= this.reported) return;
    this.reported = n;
    this.opts.onProgress?.(n);
  }

  /** Surfaces as an error to the caller. */
  cancel(): void {
    this.settle(new Error('cancelled'));
  }

  private settle(err: Error | null): void {
    if (this.settled) return;
    this.settled = true;
    if (this.grace) clearTimeout(this.grace);
    try {
      this.stream?.destroy();
    } catch {
      /* already gone */
    }
    // Done means the receiver has every byte or has closed, so nothing is left
    // to flush.
    try {
      this.socket.destroy();
    } catch {
      /* already gone */
    }
    if (err) this.opts.onError?.(err, this.bytesConfirmed);
    else this.opts.onDone?.(this.opts.size);
  }
}
