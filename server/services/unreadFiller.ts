// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Builds the stored unread count (db/unreadCounts.ts) for a buffer whose unread
// range is too long to count in one statement, a bounded chunk at a time with
// yields between (better-sqlite3 is synchronous). Progress lives in the
// buffer's row, so a restart loses nothing.

import { noteSyncWork } from './syncWork.js';
import {
  dropUnreadFill,
  fillUnreadStep,
  nextFillBuffer,
  queueInterruptedFills,
  setUnreadFillWaker,
} from '../db/unreadCounts.js';

let filled: (bufferId: number) => void = () => {};

export function onUnreadFilled(fn: (bufferId: number) => void): void {
  filled = fn;
}

const MAX_REST_MS = 250;

let pumping = false;

function pump(): void {
  if (pumping) return;
  pumping = true;
  setImmediate(step);
}

function step(): void {
  const bufferId = nextFillBuffer();
  if (bufferId === undefined) {
    pumping = false;
    return;
  }
  const started = performance.now();
  try {
    if (fillUnreadStep(bufferId) === 'done') filled(bufferId);
  } catch (err) {
    // Dropped, not retried every turn: its badge keeps the capped walk and the
    // next read queues it again.
    dropUnreadFill(bufferId);
    console.warn(`[unread] fill failed for buffer ${bufferId}:`, (err as Error).message);
  }
  // Rest as long as the chunk held the loop, up to MAX_REST_MS, so a fill takes
  // about half of it. A chunk under 1 ms only yields.
  const held = performance.now() - started;
  noteSyncWork('unread fill', held);
  if (held < 1) setImmediate(step);
  else setTimeout(step, Math.min(held, MAX_REST_MS));
}

export function drainUnreadFillsForTests(): void {
  for (let id = nextFillBuffer(); id !== undefined; id = nextFillBuffer()) {
    if (fillUnreadStep(id) === 'done') filled(id);
  }
}

/** Resumes fills a previous process left part-built, then runs on demand. */
export function startUnreadFiller(): void {
  setUnreadFillWaker(pump);
  if (queueInterruptedFills() > 0 || nextFillBuffer() !== undefined) pump();
}
