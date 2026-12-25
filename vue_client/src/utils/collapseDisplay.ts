// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Runs after consolidateRows and mutates rows in place: continuationAuthor hides
// the nick prefix, continuationTime hides a repeated timestamp. A divider resets
// both chains.

// Row types whose author is separate from the text; the compact layout groups
// them under one head (#1180). Actions and activity events name their actor in
// the sentence and stay single lines.
export const HEADED_TYPES: ReadonlySet<string> = new Set([
  'message',
  'notice',
  'motd',
  'system',
  'e2e',
  'ctcp',
  'dcc',
]);
export function headedType(type: string | undefined): boolean {
  return !!type && HEADED_TYPES.has(type);
}

export interface MessageRowInner {
  id?: number | string;
  type?: string;
  nick?: string;
  time?: string;
  self?: boolean;
  // A re-attributed relay line (#277). Part of the author's identity for runs.
  relayBot?: string | null;
  relaySource?: string | null;
}

export interface DisplayRow {
  m?: MessageRowInner;
  consolidation?: boolean;
  divider?: string | boolean;
  time?: string;
  key?: string | number;
  continuationAuthor?: boolean;
  continuationTime?: boolean;
}

export interface CollapseOptions {
  collapseAuthors?: boolean;
  // Plain messages only when absent.
  collapseTypes?: (type: string | undefined) => boolean;
  // The nick when absent.
  authorOf?: (m: MessageRowInner) => string;
  collapseTimestamps?: boolean;
  formatTime?: (iso: string | undefined) => string;
  authorWindowMs?: number;
}

export function collapseDisplay(rows: DisplayRow[], options: CollapseOptions = {}): DisplayRow[] {
  const collapseAuthors = !!options.collapseAuthors;
  const collapseTypes = options.collapseTypes ?? ((type) => type === 'message');
  const authorOf = options.authorOf ?? ((m) => m.nick || '');
  const collapseTimestamps = !!options.collapseTimestamps;
  if (!collapseAuthors && !collapseTimestamps) return rows;

  const formatTime = options.formatTime || ((): string => '');
  const authorWindowMs = Math.max(0, options.authorWindowMs ?? 0);

  let prevAuthorKey: string | null = null;
  let prevAuthorTimeMs: number | null = null;
  let prevTimeStr: string | null = null;
  let prevTimeSeen = false;

  for (const row of rows) {
    if (row.divider) {
      prevAuthorKey = null;
      prevAuthorTimeMs = null;
      prevTimeStr = null;
      prevTimeSeen = false;
      continue;
    }

    const iso = row.consolidation ? row.time : row.m?.time;
    const timeMs = iso ? Date.parse(iso) || 0 : 0;
    const timeStr = collapseTimestamps ? formatTime(iso) : '';

    const type = row.consolidation ? undefined : row.m?.type;
    if (collapseAuthors && row.m && collapseTypes(type)) {
      // The run key covers type, self, and relay origin: a bridged `alice` is not
      // the local `alice` (anyone on a bridged platform can pick an IRC regular's
      // nick), and a notice never continues a message run. Nick case is folded
      // because servers send it inconsistently.
      const key = `${type}:${row.m.self ? '1' : '0'}:${authorOf(row.m).toLowerCase()}:${(row.m.relayBot || '').toLowerCase()}:${row.m.relaySource || ''}`;
      // A bouncer replay can stamp a row older than the one before it; a negative
      // delta must not pass the window check.
      const deltaMs = prevAuthorTimeMs != null ? timeMs - prevAuthorTimeMs : -1;
      if (prevAuthorKey === key && deltaMs >= 0 && deltaMs <= authorWindowMs) {
        row.continuationAuthor = true;
      }
      prevAuthorKey = key;
      prevAuthorTimeMs = timeMs;
    } else {
      prevAuthorKey = null;
      prevAuthorTimeMs = null;
    }

    if (collapseTimestamps) {
      if (prevTimeSeen && prevTimeStr === timeStr && timeStr !== '') {
        row.continuationTime = true;
      }
      prevTimeStr = timeStr;
      prevTimeSeen = true;
    }
  }

  return rows;
}
