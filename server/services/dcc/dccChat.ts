// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// One DCC CHAT socket as a line-oriented session (#270); IRC-free and DB-free.
// A line with no terminator is force-split at the cap, as irssi does
// (line-split.c:23-32), so memory stays bounded and no text is dropped.
// The inbound cap counts UTF-16 code units (the socket decodes utf8) and never
// splits inside a surrogate pair (#1038). Outbound is capped in bytes.

import net from 'net';
import { ACTION_WRAPPER_BYTES } from '../../../shared/wireBudget.js';
import { capText } from '../../utils/capText.js';
import { capUtf8 } from '../../utils/capUtf8.js';

// Matches irssi's MAX_CHARS_IN_LINE (line-split.c:32).
const MAX_LINE_CHARS = 64 * 1024;

export interface DccChatOptions {
  /** Already connected to the peer. When absent, `start()` dials host:port. */
  socket?: net.Socket;
  host?: string;
  port?: number;
  /** CRLF-stripped. */
  onLine?: (text: string) => void;
  /** Fires on the dial-out path only. */
  onConnect?: () => void;
  onClose?: () => void;
  onError?: (err: Error) => void;
}

export class DccChat {
  private socket: net.Socket | null = null;
  private buf = '';
  private closed = false;

  constructor(private readonly opts: DccChatOptions) {}

  start(): void {
    const provided = this.opts.socket ?? null;
    const sock =
      provided ?? net.connect({ host: this.opts.host as string, port: this.opts.port as number });
    this.socket = sock;

    const wire = (): void => {
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string) => this.onData(chunk));
      sock.on('error', (e) => this.fail(e));
      sock.on('close', () => this.end());
    };

    if (provided) {
      wire();
    } else {
      sock.on('connect', () => {
        this.opts.onConnect?.();
        wire();
      });
      sock.on('error', (e) => this.fail(e));
    }
  }

  private onData(chunk: string): void {
    if (this.closed) return;
    this.buf += chunk;
    let nl: number;
    while (!this.closed) {
      nl = this.buf.indexOf('\n');
      if (nl === -1) {
        if (this.buf.length <= MAX_LINE_CHARS) break;
        const head = capText(this.buf, MAX_LINE_CHARS);
        this.opts.onLine?.(head);
        this.buf = this.buf.slice(head.length);
        continue;
      }
      // irssi, HexChat and repartee send bare LF; WeeChat, HexDroid and znc send CRLF.
      const line = this.buf.slice(0, nl).replace(/\r$/, '');
      this.buf = this.buf.slice(nl + 1);
      this.opts.onLine?.(line);
    }
  }

  /** Embedded CR/LF is stripped so one message cannot inject extra lines.
   *  Returns the text as sent (cleaned and capped), or null if closed. */
  send(text: string, opts: { action?: boolean } = {}): string | null {
    if (this.closed || !this.socket) return null;
    // Capped before framing so a /me at the cap keeps its closing \x01 (#1051).
    // In bytes, the unit irssi splits by, less the CRLF: irssi force-splits a
    // full buffer with no LF in it, which would yield a stray empty line.
    const room = MAX_LINE_CHARS - 2 - (opts.action ? ACTION_WRAPPER_BYTES : 0);
    const clean = capUtf8(text.replace(/[\r\n]/g, ' '), room);
    const line = opts.action ? `\u0001ACTION ${clean}\u0001` : clean;
    try {
      this.socket.write(line + '\r\n');
      return clean;
    } catch {
      return null;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket?.end();
    } catch {
      /* already gone */
    }
    this.opts.onClose?.();
  }

  private end(): void {
    if (this.closed) return;
    this.closed = true;
    this.opts.onClose?.();
  }

  private fail(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket?.destroy();
    } catch {
      /* already gone */
    }
    this.opts.onError?.(err);
  }
}
