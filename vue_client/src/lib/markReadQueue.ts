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
// The newest pointer held back for a buffer, sent when the interval is up or
// on a flush. More than one buffer only while the socket is down.
const held = new Map<string, MarkReadFrame>();
let timer: ReturnType<typeof setTimeout> | null = null;

// False when the socket is not open: the frame did not go.
function send(key: string, frame: MarkReadFrame): boolean {
  if (!socketSend({ type: 'mark-read', ...frame })) return false;
  lastKey = key;
  lastSentAt = Date.now();
  return true;
}

/**
 * The first frame for a buffer goes at once; others inside the interval wait,
 * the newest replacing the one before. `key` is the buffer's handle.
 */
export function markRead(key: string, frame: MarkReadFrame): void {
  // One buffer is read at a time: a frame for another means the reader left.
  if (held.size > (held.has(key) ? 1 : 0)) flushMarkRead();
  const waiting = held.get(key);
  if (!waiting || frame.messageId > waiting.messageId) held.set(key, frame);
  // Outside 0..interval is also a clock that stepped back: waiting on it
  // would hold the pointer for as long as the step.
  const since = Date.now() - lastSentAt;
  if (lastKey !== key || since < 0 || since >= MARK_READ_INTERVAL_MS) flushMarkRead();
  else timer ??= setTimeout(flushMarkRead, MARK_READ_INTERVAL_MS - since);
}

/**
 * Sends what is held back, now: the reader is leaving the buffer or the page,
 * or the socket has just opened. A frame that cannot go (no socket) stays
 * held: the pointer here has already moved, so nothing else would send it.
 */
export function flushMarkRead(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  for (const [key, frame] of held) if (send(key, frame)) held.delete(key);
}

/** Forgets what is held: the session it belonged to is over. */
export function resetMarkRead(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  held.clear();
  lastKey = null;
  lastSentAt = 0;
}
