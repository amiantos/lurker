// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Attended = page visible and input within `client.idle.delay_seconds`: a
// visible tab on a machine nobody is at stays visible for days (#1402).
// Drives presence (push, auto-away) and whether a live line counts as read.

import { useSettingsStore } from '../stores/settings.js';

let wired = false;
let attended = true;
let lastInputAt = Date.now();
let lastInputType = 'start';
let lastPointer: { x: number; y: number } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let forced: boolean | null = null;
// setTimeout's delay is a signed 32-bit ms count; past it the timer fires at once.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const listeners = new Set<(attended: boolean) => void>();

function visible(): boolean {
  return typeof document !== 'undefined' && !document.hidden;
}

// 0 turns idle off.
function idleMs(): number {
  const seconds = Number(useSettingsStore().effective('client.idle.delay_seconds'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

function attendedNow(): boolean {
  const limit = idleMs();
  return visible() && (limit === 0 || Date.now() - lastInputAt < limit);
}

// `mayReturn` false only notices a departure: a raised limit must not
// announce a return without input.
function evaluate(mayReturn = true): void {
  if (timer) clearTimeout(timer);
  timer = null;
  const limit = idleMs();
  const idleFor = Date.now() - lastInputAt;
  const next = attendedNow() && (attended || mayReturn);
  // Input only moves lastInputAt; the timer re-arms when it fires.
  if (next && limit > 0) {
    timer = setTimeout(() => evaluate(), Math.min(limit - idleFor, MAX_TIMEOUT_MS));
  }
  if (next === attended) return;
  attended = next;
  for (const fn of listeners) fn(next);
}

function onInput(e: Event): void {
  // Browsers send pointermove when the page moves under a still pointer (a new
  // line scrolling the list). Only a change of screen position counts.
  if (e.type === 'pointermove') {
    const { screenX: x, screenY: y } = e as PointerEvent;
    const last = lastPointer;
    lastPointer = { x, y };
    if (!last || (last.x === x && last.y === y)) return;
  }
  noteInput(e.type);
}

function noteInput(type: string): void {
  // The flag can lag the clock (a laptop that slept through its idle timer).
  // Notice that departure first so listeners hear both changes.
  if (attended && !attendedNow()) evaluate();
  lastInputAt = Date.now();
  lastInputType = type;
  if (!attended) evaluate();
}

// Returning to the tab counts as input.
function onVisibility(e: Event): void {
  if (visible()) noteInput(e.type);
  else evaluate();
}

// No 'scroll': the list scrolls itself to the tail on every new line.
const INPUT_EVENTS = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart'] as const;

export function startAttention(): void {
  if (wired || typeof document === 'undefined') return;
  wired = true;
  for (const type of INPUT_EVENTS) {
    window.addEventListener(type, onInput, { capture: true, passive: true });
  }
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', onVisibility);
  lastInputAt = Date.now();
  evaluate();
}

export function isAttended(): boolean {
  if (forced !== null) return forced;
  // Not started yet: visibility is all there is.
  if (!wired) return typeof document === 'undefined' || !document.hidden;
  // The flag can lag the clock.
  return attended && attendedNow();
}

/** For the debug readout (AttentionDebug). */
export function attentionSnapshot() {
  return {
    attended: isAttended(),
    visible: visible(),
    idleForMs: Date.now() - lastInputAt,
    limitMs: idleMs(),
    lastInputType,
  };
}

export function onAttentionChange(fn: (attended: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Re-times from the last input. Never announces a return. */
export function attentionSettingChanged(): void {
  if (wired) evaluate(false);
}

export function resetAttentionForTests(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (wired) {
    for (const type of INPUT_EVENTS) window.removeEventListener(type, onInput, { capture: true });
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('focus', onVisibility);
  }
  wired = false;
  attended = true;
  lastInputAt = Date.now();
  lastInputType = 'start';
  lastPointer = null;
  forced = null;
  listeners.clear();
}

export function setAttendedForTests(value: boolean | null): void {
  forced = value;
}
