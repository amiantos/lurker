// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Chat lines the server has not answered for. A line typed while the socket is
// down, or sent into one that died before its ack, is held here and sent again
// on the next socket under the same idempotency key, which the server answers
// without sending the line twice.

import { shallowRef, type ShallowRef } from 'vue';
import { makeClientId } from '../utils/clientId.js';
import { isDccChatTarget } from '../../../shared/channels.js';

export interface OutboxResult {
  ok: boolean;
  error?: string;
  data?: unknown;
}

// A held line as its buffer shows it.
export interface HeldLine {
  id: string;
  networkId: number;
  target: string;
  kind: 'message' | 'action' | 'notice';
  text: string;
  at: string;
  // It was on a socket that was lost before the ack, so the server may have
  // taken it: dropping it here does not unsend it.
  mayHaveGone: boolean;
}

// The lines the app's outbox holds, for the buffers that show them as pending
// rows. Here and not on the socket module, so a view reads it without the socket.
export const outboxHeld = shallowRef<HeldLine[]>([]);

// What a line dropped by /flushq settles with: not a failure to report.
export const OUTBOX_FLUSHED = 'flushed';

interface Entry {
  clientId: string;
  wire: Record<string, unknown>;
  resolve: (result: OutboxResult) => void;
  timeoutMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  // 'held' waits for a socket; 'sent' waits for its ack.
  state: 'held' | 'sent';
  // The pong that settles a late ack, as a count of the socket's pongs. Null
  // until the ack is late and the ping has gone.
  pongDue: number | null;
  // Sockets lost with this line on them and unanswered.
  lost: number;
  at: string;
}

export interface OutboxSocket {
  // Puts a frame on the socket. False when there is no open socket.
  send(wire: Record<string, unknown>): boolean;
  // Sends a ping and returns how many pongs the socket will have had once it
  // is answered. Null when it could not go.
  ping(): number | null;
  // How many pongs the socket has had.
  pongs(): number;
  // Whether the line's IRC network can take it. 'down' holds the line: the
  // server is back before its networks are. 'gone' fails it.
  network(networkId: number): 'up' | 'down' | 'gone';
}

// A line that takes its socket down with it (a frame over the server's size
// limit) would do so on every socket after. This many and it fails.
const MAX_SOCKETS_LOST = 3;

const KINDS: Record<string, HeldLine['kind']> = {
  send: 'message',
  action: 'action',
  notice: 'notice',
};

export function isChatLine(payload: Record<string, unknown>): boolean {
  return typeof payload.type === 'string' && payload.type in KINDS;
}

// How often a late ack looks for the verdict on its socket.
const VERDICT_POLL_MS = 250;

export function createOutbox(
  socket: OutboxSocket,
  held: ShallowRef<HeldLine[]> = shallowRef<HeldLine[]>([]),
) {
  // In the order typed, which is the order they go out in.
  let entries: Entry[] = [];
  let ready = false;

  function publish(): void {
    const next = entries
      .filter((entry) => entry.state === 'held')
      .map((entry): HeldLine => ({
        id: entry.clientId,
        networkId: Number(entry.wire.networkId),
        target: String(entry.wire.target ?? ''),
        kind: KINDS[String(entry.wire.type)] ?? 'message',
        text: String(entry.wire.text ?? ''),
        at: entry.at,
        mayHaveGone: entry.lost > 0,
      }));
    if (next.length || held.value.length) held.value = next;
  }

  function stopTimer(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
  }

  function settle(entry: Entry, result: OutboxResult): void {
    stopTimer(entry);
    entries = entries.filter((other) => other !== entry);
    entry.resolve(result);
  }

  // The ack is late. A dead socket and a slow server look the same from here,
  // so the socket is asked, and the line waits: held if the socket is replaced
  // (socketLost), failed once a frame shows the socket is alive. However long
  // that takes: a hidden page learns neither until it is back on screen.
  function ackLate(entry: Entry): void {
    entry.timer = null;
    // The server answers in order, so the pong to a ping sent after the line
    // means the line was not answered. Any other frame may have left the server
    // before the line reached it, with the ack still on its way: a timeout then
    // has the user send a line the server took (#1744).
    if (entry.pongDue === null) entry.pongDue = socket.ping();
    if (entry.pongDue === null || socket.pongs() < entry.pongDue) {
      entry.timer = setTimeout(() => ackLate(entry), VERDICT_POLL_MS);
      return;
    }
    settle(entry, { ok: false, error: 'timeout' });
    publish();
    pump();
  }

  function transmit(entry: Entry): void {
    if (!socket.send(entry.wire)) {
      ready = false;
      return;
    }
    entry.state = 'sent';
    entry.pongDue = null;
    entry.timer = setTimeout(() => ackLate(entry), entry.timeoutMs);
  }

  // Held lines go one at a time, each after the last was answered: in order,
  // and without a burst the server's flood control would close the socket on.
  // A line for a network that is down waits without holding up the others.
  // A DCC chat is its own connection and outlives the network's.
  function networkOf(entry: Entry): 'up' | 'down' | 'gone' {
    const state = socket.network(Number(entry.wire.networkId));
    return state === 'down' && isDccChatTarget(String(entry.wire.target ?? '')) ? 'up' : state;
  }

  function pump(): void {
    if (!ready || !entries.some((entry) => entry.state === 'held')) return;
    for (const entry of entries.filter((other) => other.state === 'held')) {
      if (networkOf(entry) === 'gone') settle(entry, { ok: false, error: 'unknown-network' });
    }
    if (!entries.some((entry) => entry.state === 'sent')) {
      const head = entries.find((entry) => entry.state === 'held' && networkOf(entry) === 'up');
      if (head) transmit(head);
    }
    publish();
  }

  function submit(payload: Record<string, unknown>, timeoutMs: number): Promise<OutboxResult> {
    return new Promise<OutboxResult>((resolve) => {
      const entry: Entry = {
        clientId: makeClientId(),
        wire: {},
        resolve,
        timeoutMs,
        timer: null,
        state: 'held',
        pongDue: null,
        lost: 0,
        at: new Date().toISOString(),
      };
      // The key is what lets the server tell a resend from another line.
      entry.wire = { ...payload, clientId: entry.clientId, idempotencyKey: entry.clientId };
      const waiting = entries.some((other) => other.state === 'held');
      entries.push(entry);
      // Nothing held: it goes at once, alongside any line still unanswered.
      if (ready && !waiting) transmit(entry);
      else pump();
      publish();
    });
  }

  function handleAck(clientId: unknown, result: OutboxResult): boolean {
    const entry = entries.find((other) => other.clientId === clientId);
    if (!entry) return false;
    // An answer to a line now held is from a socket since replaced.
    if (entry.state !== 'sent') return true;
    settle(entry, result);
    publish();
    pump();
    return true;
  }

  function socketLost(): void {
    ready = false;
    // settle() replaces the array, so this one is safe to walk.
    for (const entry of entries) {
      stopTimer(entry);
      if (entry.state !== 'sent') continue;
      entry.state = 'held';
      entry.lost += 1;
      if (entry.lost >= MAX_SOCKETS_LOST) settle(entry, { ok: false, error: 'disconnected' });
    }
    publish();
  }

  // The socket has its snapshot: what it says of each network is current.
  function socketReady(): void {
    ready = true;
    pump();
  }

  // Something changed that a held line may have been waiting on.
  function kick(): void {
    if (held.value.length) pump();
  }

  // The session is over: nothing will send these.
  function dropAll(error: string): void {
    ready = false;
    const dropped = entries;
    entries = [];
    for (const entry of dropped) {
      stopTimer(entry);
      entry.resolve({ ok: false, error });
    }
    publish();
  }

  // /flushq: the held lines of one network, which are returned.
  function flush(networkId: number): HeldLine[] {
    const dropped = held.value.filter((line) => line.networkId === networkId);
    for (const line of dropped) {
      const entry = entries.find((other) => other.clientId === line.id);
      if (entry) settle(entry, { ok: false, error: OUTBOX_FLUSHED });
    }
    publish();
    return dropped;
  }

  return { held, submit, handleAck, socketLost, socketReady, kick, dropAll, flush };
}
