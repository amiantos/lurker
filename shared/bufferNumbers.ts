// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A buffer's number (#1734): a whole number the user gives a buffer, to jump
// to it with `/go <n>` or by typing it in the quick switcher. At most nine
// digits, so it is exact in every client and never mistaken for a buffer id.

const NUMBER_RE = /^\d{1,9}$/;

/** The number `text` spells, or null. Leading zeros fold (`007` is 7). */
export function parseBufferNumber(text: string): number | null {
  return NUMBER_RE.test(text) ? Number(text) : null;
}

export function isBufferNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 999_999_999;
}
