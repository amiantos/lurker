// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Chat lines the server has not answered for. A line typed while the socket is
// down, or sent into one that died before its ack, is held here and sent again
// on the next socket under the same clientId, which the server answers without
// sending the line twice.

import { shallowRef, type ShallowRef } from 'vue';
import { makeClientId } from '../utils/clientId.js';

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
  // The ack was late once and the socket has been asked whether it is alive.
  probed: boolean;
  at: string;
}

export interface OutboxSocket {
  // Puts a frame on the socket. False when there is no open socket.
  send(wire: Record<string, unknown>): boolean;
  // Asks the socket whether it is alive, if nothing is asking already.
  probe(): void;
  // Whether that question is still unanswered.
  probeUnanswered(): boolean;
}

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
  // so the socket is asked, and the line waits for the answer: held if the
  // socket is replaced (socketLost), failed if it turns out to be alive.
  function ackLate(entry: Entry): void {
    entry.timer = null;
    if (!entry.probed) {
      entry.probed = true;
      socket.probe();
    }
    if (socket.probeUnanswered()) {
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
    entry.probed = false;
    entry.timer = setTimeout(() => ackLate(entry), entry.timeoutMs);
  }

  // Held lines go one at a time, each after the last was answered: in order,
  // and without a burst the server's flood control would close the socket on.
  function pump(): void {
    if (!ready || entries.some((entry) => entry.state === 'sent')) return;
    const head = entries.find((entry) => entry.state === 'held');
    if (!head) return;
    transmit(head);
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
        probed: false,
        at: new Date().toISOString(),
      };
      entry.wire = { ...payload, clientId: entry.clientId };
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
    for (const entry of entries) {
      stopTimer(entry);
      entry.state = 'held';
    }
    publish();
  }

  function socketReady(): void {
    ready = true;
    pump();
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

  return { held, submit, handleAck, socketLost, socketReady, dropAll, flush };
}
