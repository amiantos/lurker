// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Keeps an open list tab in the channel modal current from incoming `mode` rows (#727).
// Save never refetches: a fetch would take a 482 aimed at the MODE change just sent.

export interface ListEntry {
  mask: string;
  setBy: string | null;
  setAt: string | null;
}

export interface ModeRowLike {
  nick?: string | null;
  time?: string | null;
  modes?: readonly { mode: string; param?: string | null; kind?: string }[] | null;
}

export function patchModeList(
  entries: readonly ListEntry[],
  rows: readonly ModeRowLike[],
  letter: string,
): ListEntry[] {
  let out = [...entries];
  for (const row of rows) {
    for (const change of row.modes ?? []) {
      if (change.kind !== 'list' || change.mode.slice(1) !== letter || !change.param) continue;
      const key = change.param.toLowerCase();
      const at = out.findIndex((e) => e.mask.toLowerCase() === key);
      if (change.mode[0] === '+') {
        if (at === -1) {
          out.push({ mask: change.param, setBy: row.nick ?? null, setAt: row.time ?? null });
        }
      } else if (at !== -1) {
        out = out.toSpliced(at, 1);
      }
    }
  }
  return out;
}
