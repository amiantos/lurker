// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The `mark-read` frames of the buffer being read, at most one a second
// (#1721). One per live line tripped the server's inbound message limit in a
// burst (a netsplit, a flood) and the socket was closed; each also costs the
// server a write and a broadcast. The server only moves the pointer forward,
// so the ids skipped in between are covered by the newest.

import { socketSend } from '../composables/useSocket.js';

export interface MarkReadFrame {
  bufferId?: number;
  networkId: number | string | null;
  target: string;
  messageId: number;
}

export const MARK_READ_INTERVAL_MS = 1000;

// The buffer the last frame was for, and when it went.
let lastKey: string | null = null;
let lastSentAt = 0;
// The newest pointer held back, sent when the interval is up or on a flush.
let pending: { key: string; frame: MarkReadFrame } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function send(key: string, frame: MarkReadFrame): void {
  lastKey = key;
  lastSentAt = Date.now();
  socketSend({ type: 'mark-read', ...frame });
}

/**
 * The first frame for a buffer goes at once; others inside the interval wait,
 * the newest replacing the one before. `key` is the buffer's handle.
 */
export function markRead(key: string, frame: MarkReadFrame): void {
  // One buffer is read at a time: a frame for another means the reader left.
  if (pending && pending.key !== key) flushMarkRead();
  const wait = lastSentAt + MARK_READ_INTERVAL_MS - Date.now();
  if (!pending || frame.messageId > pending.frame.messageId) pending = { key, frame };
  // Also when a late timer left a frame held past the interval.
  if (lastKey !== key || wait <= 0) flushMarkRead();
  else timer ??= setTimeout(flushMarkRead, wait);
}

/** Sends what is held back, now: the reader is leaving the buffer or the page. */
export function flushMarkRead(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  const held = pending;
  pending = null;
  if (held) send(held.key, held.frame);
}

export function resetMarkReadForTests(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  pending = null;
  lastKey = null;
  lastSentAt = 0;
}
