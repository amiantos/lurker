// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OUTBOX_FLUSHED, createOutbox, isChatLine, type OutboxResult } from './outbox.js';

type Wire = Record<string, unknown>;

function rig() {
  const sent: Wire[] = [];
  const state = {
    open: true,
    pings: 0,
    pongs: 0,
    rows: true,
    told: [] as string[],
    networks: { 1: 'up', 2: 'up' } as Record<number, 'up' | 'down' | 'gone'>,
  };
  const outbox = createOutbox({
    send(wire) {
      if (!state.open) return false;
      sent.push(wire);
      return true;
    },
    ping() {
      if (!state.open) return null;
      state.pings += 1;
      return state.pings;
    },
    pongs: () => state.pongs,
    network: (networkId) => state.networks[networkId] ?? 'gone',
    hasRow: () => state.rows,
    rowTarget: (_networkId, target) => target.replace(/^@(?=#)/, ''),
    failed: (_networkId, target, text, error) => state.told.push(`${target} ${text}: ${error}`),
  });
  const line = (text: string, networkId = 1): Wire => ({
    type: 'send',
    networkId,
    target: '#chan',
    text,
  });
  // The settled result, or null while the line is still out.
  function track(promise: Promise<OutboxResult>): { result: OutboxResult | null } {
    const box: { result: OutboxResult | null } = { result: null };
    void promise.then((result) => (box.result = result));
    return box;
  }
  const texts = () => sent.map((wire) => wire.text);
  // Every line the outbox shows, waiting or failed.
  const heldTexts = () => outbox.held.value.map((held) => held.text);
  const failed = () =>
    outbox.held.value.filter((held) => held.failed).map((held) => `${held.text}: ${held.failed}`);
  return { outbox, sent, state, line, track, texts, heldTexts, failed };
}

describe('outbox', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('only chat lines are its business', () => {
    expect(isChatLine({ type: 'send' })).toBe(true);
    expect(isChatLine({ type: 'action' })).toBe(true);
    expect(isChatLine({ type: 'notice' })).toBe(true);
    expect(isChatLine({ type: 'flush-send-queue' })).toBe(false);
    expect(isChatLine({})).toBe(false);
  });

  it('a line goes at once on an open socket, and shows until it is answered', async () => {
    const { outbox, sent, line, track, heldTexts } = rig();
    outbox.socketReady();
    const a = track(outbox.submit(line('a'), 8000));
    expect(sent).toHaveLength(1);
    expect(heldTexts()).toEqual(['a']);
    outbox.handleAck(sent[0]!.clientId, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: true });
    expect(heldTexts()).toEqual([]);
  });

  it('lines typed one after another on an open socket do not wait on each other', () => {
    const { outbox, line, texts } = rig();
    outbox.socketReady();
    void outbox.submit(line('a'), 8000);
    void outbox.submit(line('b'), 8000);
    expect(texts()).toEqual(['a', 'b']);
  });

  it('a line typed with the socket down is held, and goes when it is back', async () => {
    const { outbox, sent, state, line, track, heldTexts } = rig();
    state.open = false;
    const a = track(outbox.submit(line('a'), 8000));
    expect(heldTexts()).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.result).toBeNull();
    state.open = true;
    outbox.socketReady();
    expect(sent).toHaveLength(1);
    outbox.handleAck(sent[0]!.clientId, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: true });
    expect(heldTexts()).toEqual([]);
  });

  it('a line whose socket is lost before the ack is sent again under the same key', () => {
    const { outbox, sent, line, heldTexts } = rig();
    outbox.socketReady();
    void outbox.submit(line('a'), 8000);
    expect(sent[0]!.idempotencyKey).toBe(sent[0]!.clientId);
    outbox.socketLost();
    expect(heldTexts()).toEqual(['a']);
    outbox.socketReady();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey);
    expect(sent[1]!.clientId).toBe(sent[0]!.clientId);
  });

  it('a line that has lost three sockets from under it fails, and is not sent a fourth time', async () => {
    const { outbox, sent, line, track, failed } = rig();
    const a = track(outbox.submit(line('a'), 8000));
    for (let i = 0; i < 3; i++) {
      outbox.socketReady();
      expect(a.result).toBeNull();
      outbox.socketLost();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: false, error: 'disconnected', quiet: true });
    expect(failed()).toEqual(['a: disconnected']);
    outbox.socketReady();
    expect(sent).toHaveLength(3);
  });

  it('a line held while the socket was down does not count that against it', async () => {
    const { outbox, state, line, track } = rig();
    state.open = false;
    const a = track(outbox.submit(line('a'), 8000));
    for (let i = 0; i < 5; i++) outbox.socketLost();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toBeNull();
  });

  it('a line for a network that is down waits for it, and does not hold up another network’s', async () => {
    const { outbox, sent, state, line, texts, heldTexts } = rig();
    state.open = false;
    void outbox.submit(line('a', 1), 8000);
    void outbox.submit(line('b', 2), 8000);
    state.open = true;
    state.networks[1] = 'down';
    outbox.socketReady();
    expect(texts()).toEqual(['b']);
    expect(heldTexts()).toEqual(['a', 'b']);
    outbox.handleAck(sent[0]!.clientId, { ok: true });
    outbox.kick();
    expect(texts()).toEqual(['b']);
    state.networks[1] = 'up';
    outbox.kick();
    expect(texts()).toEqual(['b', 'a']);
  });

  it('a DCC chat line does not wait for the network its chat was set up on', () => {
    const { outbox, state, texts } = rig();
    state.open = false;
    void outbox.submit({ type: 'send', networkId: 1, target: '=bob', text: 'over dcc' }, 8000);
    state.open = true;
    state.networks[1] = 'down';
    outbox.socketReady();
    expect(texts()).toEqual(['over dcc']);
  });

  it('says of a held line whether a socket was lost with it on it', () => {
    const { outbox, state, line } = rig();
    outbox.socketReady();
    void outbox.submit(line('sent, then lost'), 8000);
    outbox.socketLost();
    state.open = false;
    void outbox.submit(line('never sent'), 8000);
    expect(outbox.held.value.map((held) => held.mayHaveGone)).toEqual([true, false]);
  });

  // No buffer to show it in: the sender has it back.
  it('a line for a network that is gone fails', async () => {
    const { outbox, sent, state, line, track } = rig();
    state.open = false;
    state.rows = false;
    const a = track(outbox.submit(line('a', 1), 8000));
    state.open = true;
    state.networks[1] = 'gone';
    outbox.socketReady();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: false, error: 'unknown-network' });
    expect(sent).toHaveLength(0);
  });

  it('held lines go in the order typed, each after the last was answered', () => {
    const { outbox, sent, state, line, texts, heldTexts } = rig();
    state.open = false;
    void outbox.submit(line('a'), 8000);
    void outbox.submit(line('b'), 8000);
    void outbox.submit(line('c'), 8000);
    state.open = true;
    outbox.socketReady();
    expect(texts()).toEqual(['a']);
    expect(heldTexts()).toEqual(['a', 'b', 'c']);
    outbox.handleAck(sent[0]!.clientId, { ok: true });
    expect(texts()).toEqual(['a', 'b']);
    outbox.handleAck(sent[1]!.clientId, { ok: true });
    expect(texts()).toEqual(['a', 'b', 'c']);
  });

  it('a line typed while held lines are going out waits its turn', () => {
    const { outbox, sent, state, line, texts } = rig();
    state.open = false;
    void outbox.submit(line('a'), 8000);
    void outbox.submit(line('b'), 8000);
    state.open = true;
    outbox.socketReady();
    void outbox.submit(line('c'), 8000);
    expect(texts()).toEqual(['a']);
    outbox.handleAck(sent[0]!.clientId, { ok: true });
    outbox.handleAck(sent[1]!.clientId, { ok: true });
    expect(texts()).toEqual(['a', 'b', 'c']);
  });

  it('a refusal on the way out fails that line and the next still goes', async () => {
    const { outbox, sent, state, line, track, texts, failed } = rig();
    state.open = false;
    const a = track(outbox.submit(line('a'), 8000));
    void outbox.submit(line('b'), 8000);
    state.open = true;
    outbox.socketReady();
    outbox.handleAck(sent[0]!.clientId, { ok: false, error: 'not-connected' });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: false, error: 'not-connected', quiet: true });
    expect(failed()).toEqual(['a: not-connected']);
    expect(state.told).toEqual(['#chan a: not-connected']);
    expect(texts()).toEqual(['a', 'b']);
  });

  // No row to send it again or drop it from, and it would hold the page open.
  it('a failed line whose buffer is closed goes at the next thing that happens', () => {
    const { outbox, sent, state, line, heldTexts } = rig();
    outbox.socketReady();
    void outbox.submit(line('a'), 8000);
    void outbox.submit(line('b'), 8000);
    outbox.handleAck(sent[0]!.clientId, { ok: false, error: 'not-connected' });
    outbox.kick();
    expect(heldTexts()).toEqual(['a', 'b']);
    state.rows = false;
    outbox.kick();
    expect(heldTexts()).toEqual(['b']);
  });

  it('a failed line is sent again under its key when asked, and answers nobody twice', async () => {
    const { outbox, sent, line, track, heldTexts, failed } = rig();
    outbox.socketReady();
    const a = track(outbox.submit(line('a'), 8000));
    outbox.handleAck(sent[0]!.clientId, { ok: false, error: 'not-connected' });
    await vi.advanceTimersByTimeAsync(0);
    const first = a.result;
    outbox.retry(sent[0]!.clientId as string);
    expect(failed()).toEqual([]);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey);
    outbox.handleAck(sent[1]!.clientId, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(heldTexts()).toEqual([]);
    expect(a.result).toBe(first);
  });

  it('a failed line sent again with the socket down waits for it', () => {
    const { outbox, sent, state, line } = rig();
    outbox.socketReady();
    void outbox.submit(line('a'), 8000);
    outbox.handleAck(sent[0]!.clientId, { ok: false, error: 'not-connected' });
    outbox.socketLost();
    state.open = false;
    outbox.retry(sent[0]!.clientId as string);
    expect(sent).toHaveLength(1);
    state.open = true;
    outbox.socketReady();
    expect(sent).toHaveLength(2);
  });

  it('a failed line with no buffer to show it in is handed back', async () => {
    const { outbox, sent, state, line, track, heldTexts } = rig();
    state.rows = false;
    outbox.socketReady();
    const a = track(outbox.submit(line('a'), 8000));
    outbox.handleAck(sent[0]!.clientId, { ok: false, error: 'not-connected' });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: false, error: 'not-connected' });
    expect(heldTexts()).toEqual([]);
  });

  it('one line is dropped when asked, waiting or failed, and the rest go on', async () => {
    const { outbox, sent, state, line, track, heldTexts } = rig();
    state.open = false;
    const a = track(outbox.submit(line('a'), 8000));
    void outbox.submit(line('b'), 8000);
    expect(outbox.discard(outbox.held.value[0]!.id)?.text).toBe('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: false, error: OUTBOX_FLUSHED, quiet: true });
    state.open = true;
    outbox.socketReady();
    expect(sent.map((wire) => wire.text)).toEqual(['b']);
    outbox.handleAck(sent[0]!.clientId, { ok: false, error: 'not-connected' });
    expect(outbox.discard(sent[0]!.clientId as string)?.failed).toBe('not-connected');
    expect(heldTexts()).toEqual([]);
    expect(outbox.discard('nothing')).toBeNull();
  });

  // The server's pending row ends when the line's own row lands, which can be
  // before the ack: a row still shown here would come back for that moment.
  it('a line the server has announced is the server’s to show from then on', () => {
    const { outbox, sent, line, heldTexts } = rig();
    outbox.socketReady();
    void outbox.submit(line('a'), 8000);
    void outbox.submit(line('b'), 8000);
    outbox.taken(sent[0]!.idempotencyKey);
    expect(heldTexts()).toEqual(['b']);
    outbox.taken('not one of ours');
    expect(heldTexts()).toEqual(['b']);
  });

  // The ack was lost with the socket: the line is held again, and one nobody
  // can see can be neither dropped nor waited for.
  it('a line the server announced is shown again once its socket is lost, and still goes', () => {
    const { outbox, sent, state, line, heldTexts } = rig();
    outbox.socketReady();
    void outbox.submit(line('a'), 8000);
    outbox.taken(sent[0]!.idempotencyKey);
    outbox.socketLost();
    expect(heldTexts()).toEqual(['a']);
    state.networks[1] = 'down';
    outbox.socketReady();
    outbox.taken(sent[0]!.idempotencyKey);
    expect(heldTexts()).toEqual([]);
    expect(sent).toHaveLength(1);
    state.networks[1] = 'up';
    outbox.kick();
    expect(sent).toHaveLength(2);
  });

  it('a line to a rank of a channel is shown in the channel', () => {
    const { outbox, state } = rig();
    state.open = false;
    void outbox.submit({ type: 'send', networkId: 1, target: '@#chan', text: 'ops' }, 8000);
    expect(outbox.held.value[0]!.target).toBe('#chan');
    state.open = true;
    outbox.socketReady();
  });

  it('a line announced and then refused shows again, as failed', () => {
    const { outbox, sent, line, failed } = rig();
    outbox.socketReady();
    void outbox.submit(line('a'), 8000);
    outbox.taken(sent[0]!.idempotencyKey);
    outbox.handleAck(sent[0]!.clientId, { ok: false, error: 'not-connected' });
    expect(failed()).toEqual(['a: not-connected']);
  });

  it('a line on the wire may have gone, and one only held has not', () => {
    const { outbox, state, line } = rig();
    outbox.socketReady();
    void outbox.submit(line('a'), 8000);
    expect(outbox.held.value[0]!.mayHaveGone).toBe(true);
    outbox.dropAll('disconnected');
    state.open = false;
    void outbox.submit(line('b'), 8000);
    expect(outbox.held.value[0]!.mayHaveGone).toBe(false);
  });

  it('a late ack is a timeout once a ping sent after the line is answered', async () => {
    const { outbox, state, line, track } = rig();
    outbox.socketReady();
    const a = track(outbox.submit(line('a'), 8000));
    await vi.advanceTimersByTimeAsync(8000);
    expect(state.pings).toBe(1);
    expect(a.result).toBeNull();
    state.pongs += 1;
    await vi.advanceTimersByTimeAsync(250);
    expect(a.result).toEqual({ ok: false, error: 'timeout', quiet: true });
  });

  // #1744: on a slow link the ack is behind the pongs to earlier pings, and a
  // timeout there has the user send the line a second time.
  it('a late ack is not a timeout on the pong to a ping sent before the line was late', async () => {
    const { outbox, sent, state, line, track } = rig();
    outbox.socketReady();
    // The socket's own pings, one of them still unanswered.
    state.pings = 2;
    state.pongs = 1;
    const a = track(outbox.submit(line('a'), 8000));
    await vi.advanceTimersByTimeAsync(8000);
    state.pongs += 1;
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.result).toBeNull();
    outbox.handleAck(sent[0]!.clientId, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: true });
  });

  it('a late ack waits on a silent socket, and the line is held when the socket is replaced', async () => {
    const { outbox, sent, line, track, heldTexts } = rig();
    outbox.socketReady();
    const a = track(outbox.submit(line('a'), 8000));
    await vi.advanceTimersByTimeAsync(9900);
    expect(a.result).toBeNull();
    // The probe finds the socket dead.
    outbox.socketLost();
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.result).toBeNull();
    expect(heldTexts()).toEqual(['a']);
    outbox.socketReady();
    expect(sent).toHaveLength(2);
  });

  // A hidden page's probe gives no verdict, so silence alone decides nothing.
  it('a late ack on a silent socket waits as long as the silence lasts', async () => {
    const { outbox, state, line, track } = rig();
    outbox.socketReady();
    const a = track(outbox.submit(line('a'), 8000));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(a.result).toBeNull();
    expect(state.pings).toBe(1);
  });

  it('an answer to a line now held is not taken for the resend', async () => {
    const { outbox, sent, line, track } = rig();
    outbox.socketReady();
    const a = track(outbox.submit(line('a'), 8000));
    outbox.socketLost();
    expect(outbox.handleAck(sent[0]!.clientId, { ok: true })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toBeNull();
  });

  it('flush drops one network’s held lines and leaves the rest', async () => {
    const { outbox, state, line, track, heldTexts } = rig();
    state.open = false;
    const a = track(outbox.submit(line('a', 1), 8000));
    const b = track(outbox.submit(line('b', 2), 8000));
    expect(outbox.flush(1).map((held) => held.text)).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: false, error: OUTBOX_FLUSHED, quiet: true });
    expect(b.result).toBeNull();
    expect(heldTexts()).toEqual(['b']);
  });

  it('the end of the session fails everything, and a later socket sends nothing', async () => {
    const { outbox, sent, state, line, track } = rig();
    state.open = false;
    const a = track(outbox.submit(line('a'), 8000));
    outbox.dropAll('disconnected');
    await vi.advanceTimersByTimeAsync(0);
    // Quiet: the text is not toasted or put back for whoever signs in next.
    expect(a.result).toEqual({ ok: false, error: 'disconnected', quiet: true });
    state.open = true;
    outbox.socketReady();
    expect(sent).toHaveLength(0);
    expect(outbox.held.value).toEqual([]);
  });

  it('an ack that is not its own is left to the caller', () => {
    const { outbox } = rig();
    expect(outbox.handleAck('someone-else', { ok: true })).toBe(false);
  });
});
