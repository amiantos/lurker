// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Unset, blank, or anything that is not a whole number >= 0 returns the fallback.
// 0 is valid (several knobs read it as "off" or "no cap"); a caller that needs
// a floor applies it itself.
export function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}
