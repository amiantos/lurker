// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Chat lines the server has not answered for. Each is shown in its buffer from
// the keypress. One typed while the socket is down, or sent into a socket that
// died before its ack, is sent again on the next socket under the same
// idempotency key, which the server answers without sending the line twice.
// One the server refuses stays, for the user to send again or drop.

import { shallowRef, type ShallowRef } from 'vue';
import { makeClientId } from '../utils/clientId.js';
import { isDccChatTarget } from '../../../shared/channels.js';

export interface OutboxResult {
  ok: boolean;
  error?: string;
  data?: unknown;
  // Its buffer shows what became of the line: nothing to report, and nothing
  // to hand back to the input.
  quiet?: boolean;
}

// A line as its buffer shows it.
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
  // Why the server would not take it. Unset while it waits.
  failed?: string;
}

// The lines in the app's outbox, for the buffers that show them as pending
// rows. Here and not on the socket module, so a view reads it without the socket.
export const outboxHeld = shallowRef<HeldLine[]>([]);

// What a line the user dropped settles with: not a failure to report.
export const OUTBOX_FLUSHED = 'flushed';

// A failed row's caption.
export function notSentCaption(error: string): string {
  const why =
    error === 'not-connected'
      ? 'network offline'
      : error === 'disconnected'
        ? 'connection lost'
        : error === 'timeout'
          ? 'no answer'
          : '';
  return why ? `Not sent: ${why}` : 'Not sent';
}

interface Entry {
  clientId: string;
  wire: Record<string, unknown>;
  resolve: (result: OutboxResult) => void;
  timeoutMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  // 'held' waits for a socket; 'sent' waits for its ack; 'failed' waits for
  // the user.
  state: 'held' | 'sent' | 'failed';
  error?: string;
  // The sender has had its answer; a line that failed and was kept gives none
  // when sent again.
  answered: boolean;
  // The server has announced it as a pending send of its own (`send-pending`
  // with this key), and shows it from there on.
  taken: boolean;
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
  // Whether there is a buffer to show the line in. A line that fails with
  // none is handed back to its sender.
  hasRow(networkId: number, target: string): boolean;
  // The buffer a line to `target` is shown in: `@#chan` is the channel's.
  rowTarget(networkId: number, target: string): string;
  // A line failed and stays as a row, which may not be on screen.
  failed(networkId: number, target: string, text: string, error: string): void;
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
    const shown = entries.filter((entry) => !entry.taken);
    const next = shown.map((entry): HeldLine => ({
      id: entry.clientId,
      networkId: Number(entry.wire.networkId),
      target: socket.rowTarget(Number(entry.wire.networkId), String(entry.wire.target ?? '')),
      kind: KINDS[String(entry.wire.type)] ?? 'message',
      text: String(entry.wire.text ?? ''),
      at: entry.at,
      mayHaveGone: entry.lost > 0 || entry.state === 'sent',
      ...(entry.state === 'failed' ? { failed: entry.error ?? 'unknown' } : {}),
    }));
    if (next.length || held.value.length) held.value = next;
  }

  function stopTimer(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
  }

  function answer(entry: Entry, result: OutboxResult): void {
    if (entry.answered) return;
    entry.answered = true;
    entry.resolve(result);
  }

  function settle(entry: Entry, result: OutboxResult): void {
    stopTimer(entry);
    entries = entries.filter((other) => other !== entry);
    answer(entry, result);
  }

  // Not taken. It stays in its buffer as a failed row, where there is one.
  function fail(entry: Entry, error: string): void {
    const wire = entry.wire;
    if (!socket.hasRow(Number(wire.networkId), String(wire.target ?? ''))) {
      settle(entry, { ok: false, error });
      return;
    }
    stopTimer(entry);
    entry.state = 'failed';
    entry.taken = false;
    entry.error = error;
    answer(entry, { ok: false, error, quiet: true });
    socket.failed(
      Number(wire.networkId),
      String(wire.target ?? ''),
      String(wire.text ?? ''),
      error,
    );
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
    fail(entry, 'timeout');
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
      if (networkOf(entry) === 'gone') fail(entry, 'unknown-network');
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
        answered: false,
        taken: false,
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
    if (result.ok) settle(entry, result);
    else fail(entry, result.error ?? 'unknown');
    publish();
    pump();
    return true;
  }

  function socketLost(): void {
    ready = false;
    // settle() replaces the array, so this one is safe to walk.
    for (const entry of entries) {
      stopTimer(entry);
      // Its row was the server's, and what the next socket knows of that is
      // not known yet: shown from here again, and able to be dropped.
      if (entry.state !== 'failed') entry.taken = false;
      if (entry.state !== 'sent') continue;
      entry.state = 'held';
      entry.lost += 1;
      if (entry.lost >= MAX_SOCKETS_LOST) fail(entry, 'disconnected');
    }
    publish();
  }

  // The socket has its snapshot: what it says of each network is current.
  function socketReady(): void {
    ready = true;
    pump();
  }

  // Something changed that a held line may have been waiting on. A failed
  // line whose buffer has since been closed has no row to send it again or
  // drop it from, and goes.
  function kick(): void {
    if (!entries.length) return;
    const rowless = entries.filter(
      (entry) =>
        entry.state === 'failed' &&
        !socket.hasRow(Number(entry.wire.networkId), String(entry.wire.target ?? '')),
    );
    for (const entry of rowless) settle(entry, { ok: false, error: OUTBOX_FLUSHED, quiet: true });
    if (rowless.length) publish();
    pump();
  }

  // The session is over: nothing will send these, and the text is not put on
  // the next account's screen.
  function dropAll(error: string): void {
    ready = false;
    const dropped = entries;
    entries = [];
    for (const entry of dropped) {
      stopTimer(entry);
      answer(entry, { ok: false, error, quiet: true });
    }
    publish();
  }

  // The server has the line and shows it as its own pending row, which ends
  // when the line's row lands. Showing it here too would be a second row, and
  // one that outlived the first by the time the ack takes to arrive.
  function taken(key: unknown): void {
    const entry = entries.find((other) => other.clientId === key);
    if (!entry || entry.taken || entry.state === 'failed') return;
    entry.taken = true;
    publish();
  }

  // The user sends a failed line again, under the key it had: a refusal is
  // not remembered by the server.
  function retry(id: string): void {
    const entry = entries.find((other) => other.clientId === id);
    if (!entry || entry.state !== 'failed') return;
    entry.state = 'held';
    entry.error = undefined;
    entry.lost = 0;
    publish();
    pump();
  }

  // The user drops one line, which is returned.
  function discard(id: string): HeldLine | null {
    const line = held.value.find((other) => other.id === id) ?? null;
    const entry = entries.find((other) => other.clientId === id);
    if (!entry) return null;
    settle(entry, { ok: false, error: OUTBOX_FLUSHED, quiet: true });
    publish();
    pump();
    return line;
  }

  // /flushq: the held lines of one network, which are returned.
  function flush(networkId: number): HeldLine[] {
    const dropped = held.value.filter((line) => line.networkId === networkId);
    for (const line of dropped) {
      const entry = entries.find((other) => other.clientId === line.id);
      if (entry) settle(entry, { ok: false, error: OUTBOX_FLUSHED, quiet: true });
    }
    publish();
    return dropped;
  }

  return {
    held,
    submit,
    handleAck,
    socketLost,
    socketReady,
    kick,
    dropAll,
    flush,
    retry,
    discard,
    taken,
  };
}
