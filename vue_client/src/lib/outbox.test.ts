// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OUTBOX_FLUSHED, createOutbox, isChatLine, type OutboxResult } from './outbox.js';

type Wire = Record<string, unknown>;

function rig() {
  const sent: Wire[] = [];
  const state = { open: true, unanswered: false, probes: 0 };
  const outbox = createOutbox({
    send(wire) {
      if (!state.open) return false;
      sent.push(wire);
      return true;
    },
    probe() {
      state.probes += 1;
    },
    probeUnanswered: () => state.unanswered,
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
  const heldTexts = () => outbox.held.value.map((held) => held.text);
  return { outbox, sent, state, line, track, texts, heldTexts };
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

  it('a line goes at once on an open socket, and is not shown as held', async () => {
    const { outbox, sent, line, track, heldTexts } = rig();
    outbox.socketReady();
    const a = track(outbox.submit(line('a'), 8000));
    expect(sent).toHaveLength(1);
    expect(heldTexts()).toEqual([]);
    outbox.handleAck(sent[0]!.clientId, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: true });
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
    expect(heldTexts()).toEqual([]);
    outbox.handleAck(sent[0]!.clientId, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: true });
  });

  it('a line whose socket is lost before the ack is sent again under the same clientId', () => {
    const { outbox, sent, line, heldTexts } = rig();
    outbox.socketReady();
    void outbox.submit(line('a'), 8000);
    outbox.socketLost();
    expect(heldTexts()).toEqual(['a']);
    outbox.socketReady();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.clientId).toBe(sent[0]!.clientId);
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
    expect(heldTexts()).toEqual(['b', 'c']);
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
    const { outbox, sent, state, line, track, texts } = rig();
    state.open = false;
    const a = track(outbox.submit(line('a'), 8000));
    void outbox.submit(line('b'), 8000);
    state.open = true;
    outbox.socketReady();
    outbox.handleAck(sent[0]!.clientId, { ok: false, error: 'not-connected' });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: false, error: 'not-connected' });
    expect(texts()).toEqual(['a', 'b']);
  });

  it('a late ack on a socket that answers is a timeout, as before', async () => {
    const { outbox, state, line, track } = rig();
    outbox.socketReady();
    const a = track(outbox.submit(line('a'), 8000));
    await vi.advanceTimersByTimeAsync(8000);
    expect(state.probes).toBe(1);
    expect(a.result).toEqual({ ok: false, error: 'timeout' });
  });

  it('a late ack waits for the verdict on its socket, and the line is held if the socket is replaced', async () => {
    const { outbox, sent, state, line, track, heldTexts } = rig();
    outbox.socketReady();
    const a = track(outbox.submit(line('a'), 8000));
    state.unanswered = true;
    await vi.advanceTimersByTimeAsync(9900);
    expect(a.result).toBeNull();
    // The probe finds the socket dead.
    state.unanswered = false;
    outbox.socketLost();
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.result).toBeNull();
    expect(heldTexts()).toEqual(['a']);
    outbox.socketReady();
    expect(sent).toHaveLength(2);
  });

  it('a late ack whose socket turns out alive fails once the probe is answered', async () => {
    const { outbox, state, line, track } = rig();
    outbox.socketReady();
    const a = track(outbox.submit(line('a'), 8000));
    state.unanswered = true;
    await vi.advanceTimersByTimeAsync(9000);
    expect(a.result).toBeNull();
    state.unanswered = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(a.result).toEqual({ ok: false, error: 'timeout' });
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
    expect(a.result).toEqual({ ok: false, error: OUTBOX_FLUSHED });
    expect(b.result).toBeNull();
    expect(heldTexts()).toEqual(['b']);
  });

  it('the end of the session fails everything, and a later socket sends nothing', async () => {
    const { outbox, sent, state, line, track } = rig();
    state.open = false;
    const a = track(outbox.submit(line('a'), 8000));
    outbox.dropAll('disconnected');
    await vi.advanceTimersByTimeAsync(0);
    expect(a.result).toEqual({ ok: false, error: 'disconnected' });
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
