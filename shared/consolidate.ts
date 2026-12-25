// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Folds runs of join/part/quit/nick/chghost events, and member-status and
// user-limit mode changes, into one summary row of net effects. Pure: no DOM or
// Vue deps.
// A chghost is ignored when classifying joins and leaves, so a netsplit rejoin
// (JOIN then CHGHOST) reads as "joined", not "joined" plus "changed host" (#593).

import { isFoldableMode, isLimitChange, modeLetter, type ModeChange } from './modes.js';

export interface ConsolidatableMessage {
  id?: number | string | null;
  type: string;
  nick?: string;
  newNick?: string;
  time: string;
  to?: string;
  modes?: readonly ModeChange[] | null;
}

/** A list row: a message (`m`) or a non-message row such as a divider. */
export interface MessageStreamRow {
  m?: ConsolidatableMessage | null;
  key: string | number;
}

/** Join, leave (part or quit), rename, rehost (chghost). */
type EventAction = 'J' | 'L' | 'R' | 'H';

/**
 * The first six are per identity. The `mode*` kinds are per (nick, mode letter);
 * the `limit*` kinds are about the channel and name nobody.
 */
export type ConsolidationKind =
  | 'joined'
  | 'left'
  | 'reconnected'
  | 'joinedAndLeft'
  | 'renamed'
  | 'rehosted'
  | 'modeGranted'
  | 'modeRevoked'
  | 'modeBriefly'
  | 'modeRegranted'
  | 'limitSet'
  | 'limitRemoved';

type IdentityKind = Exclude<
  ConsolidationKind,
  'modeGranted' | 'modeRevoked' | 'modeBriefly' | 'modeRegranted' | 'limitSet' | 'limitRemoved'
>;

export interface NickEntry {
  nick: string;
}

export interface RenameEntry {
  from: string;
  to: string;
}

export interface ConsolidationGroup {
  kind: ConsolidationKind;
  visible: Array<NickEntry | RenameEntry>;
  hidden: number;
  /** For the `mode*` kinds: the member-prefix letter (`o`, `v`, …). */
  letter?: string;
  /** For `limitSet`: the limit the run ended on. Absent when the change carried no value. */
  value?: string;
}

export interface ConsolidationRow {
  consolidation: true;
  groups: ConsolidationGroup[];
  eventCount: number;
  time: string;
  /** The lowest and highest id in the run, not its ends: rows are in time order,
   *  and a line fetched after the fact has a high id and an old time. */
  firstId: number | null;
  lastId: number | null;
  key: string;
  /** The rows the summary stands for, in order. */
  rows: readonly MessageStreamRow[];
  /** Set when those rows follow the summary in the list (`isExpanded`). */
  expanded?: true;
}

export interface ConsolidateOptions {
  enabled?: boolean;
  recentSpeakers?: Iterable<string> | null;
  maxNames?: number;
  /** Whether the reader has opened this run; an open run's rows follow its summary (#1430). */
  isExpanded?: (rows: readonly MessageStreamRow[]) => boolean;
}

interface IdentityState {
  displayNick: string;
  originalNick: string;
  actions: EventAction[];
  seenIndex: number;
}

interface RunOptions {
  recentSpeakers: Iterable<string> | null;
  maxNames: number;
}

const CONSOLIDATABLE_TYPES: ReadonlySet<string> = new Set([
  'join',
  'part',
  'quit',
  'nick',
  'chghost',
]);

/**
 * `mode` stays out of CONSOLIDATABLE_TYPES because that set also defines the
 * `renderable` page unit (shared/eventFilter.ts), which shipped clients count by.
 * `countsTowardPage` must subtract the same mode rows: folding more than the unit
 * counts renders a page shorter than budgeted and the client re-fetches (#10).
 */
function foldsIntoRun(m: ConsolidatableMessage): boolean {
  if (CONSOLIDATABLE_TYPES.has(m.type)) return true;
  return m.type === 'mode' && isFoldableMode(m.modes);
}

function classify(actions: readonly EventAction[]): IdentityKind {
  const jl = actions.filter((a) => a === 'J' || a === 'L');
  // With no join or leave, a rename outranks a rehost.
  if (jl.length === 0) return actions.includes('R') ? 'renamed' : 'rehosted';
  const first = jl[0];
  const last = jl[jl.length - 1];
  const wasPresent = first === 'L';
  const isPresent = last === 'J';
  if (!wasPresent && isPresent) return 'joined';
  if (wasPresent && !isPresent) return 'left';
  if (!wasPresent && !isPresent) return 'joinedAndLeft';
  return 'reconnected';
}

// Recent speakers first; the rest keep insertion order.
function rankEntries<T extends { nick?: string; to?: string }>(
  entries: readonly T[],
  recentSpeakersLc: ReadonlySet<string> | null,
): T[] {
  const idx = new Map(entries.map((e, i) => [e, i] as const));
  return entries.toSorted((a, b) => {
    const aKey = (a.nick || a.to || '').toLowerCase();
    const bKey = (b.nick || b.to || '').toLowerCase();
    const aRecent = recentSpeakersLc && recentSpeakersLc.has(aKey) ? 0 : 1;
    const bRecent = recentSpeakersLc && recentSpeakersLc.has(bKey) ? 0 : 1;
    if (aRecent !== bRecent) return aRecent - bRecent;
    return (idx.get(a) ?? 0) - (idx.get(b) ?? 0);
  });
}

function cap<T extends { nick?: string; to?: string }>(
  entries: readonly T[],
  maxNames: number,
  recentSpeakersLc: ReadonlySet<string> | null,
): { visible: T[]; hidden: number } {
  if (entries.length <= maxNames) return { visible: entries.slice(), hidden: 0 };
  const ranked = rankEntries(entries, recentSpeakersLc);
  return {
    visible: ranked.slice(0, maxNames),
    hidden: ranked.length - maxNames,
  };
}

interface ModeState {
  nick: string;
  letter: string;
  first: '+' | '-';
  last: '+' | '-';
  seenIndex: number;
}

/**
 * The first change implies the prior state: an opening `-o` means op was held
 * before the run.
 *
 *   +…+  modeGranted     -…-  modeRevoked
 *   +…-  modeBriefly     -…+  modeRegranted
 *
 * A cancelled pair is reported, not dropped: some clients cannot open the
 * summary (#1430).
 */
function classifyMode(first: '+' | '-', last: '+' | '-'): ConsolidationKind {
  if (first === '+') return last === '+' ? 'modeGranted' : 'modeBriefly';
  return last === '+' ? 'modeRegranted' : 'modeRevoked';
}

/**
 * Folds member-status changes into per-(nick, letter) net effects. Separate from
 * the identity walk because the target need not have joined inside the run.
 * Renames are not followed: alice→bob opped as bob is reported as bob.
 */
function modeGroups(
  events: readonly ConsolidatableMessage[],
  maxNames: number,
  speakersLc: ReadonlySet<string> | null,
): ConsolidationGroup[] {
  const net = new Map<string, ModeState>();
  let seen = 0;
  for (const e of events) {
    for (const c of e.modes ?? []) {
      // Member-status changes only: a limit change in the same run is limitGroup's.
      if (!c || c.kind !== 'prefix' || !c.param) continue;
      const letter = modeLetter(c.mode);
      if (!letter) continue;
      const key = `${c.param.toLowerCase()}\u0000${letter}`;
      const sign: '+' | '-' = c.mode.startsWith('-') ? '-' : '+';
      const prev = net.get(key);
      net.set(key, {
        nick: c.param,
        letter,
        first: prev ? prev.first : sign,
        last: sign,
        seenIndex: prev ? prev.seenIndex : seen++,
      });
    }
  }

  interface Bucket {
    kind: ConsolidationKind;
    letter: string;
    entries: NickEntry[];
    seenIndex: number;
  }
  const buckets = new Map<string, Bucket>();
  for (const st of Array.from(net.values()).toSorted((a, b) => a.seenIndex - b.seenIndex)) {
    const kind = classifyMode(st.first, st.last);
    const bucketKey = `${kind}${st.letter}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = { kind, letter: st.letter, entries: [], seenIndex: st.seenIndex };
      buckets.set(bucketKey, bucket);
    }
    bucket.entries.push({ nick: st.nick });
  }

  const groups: ConsolidationGroup[] = [];
  for (const bucket of Array.from(buckets.values()).toSorted((a, b) => a.seenIndex - b.seenIndex)) {
    const { visible, hidden } = cap(bucket.entries, maxNames, speakersLc);
    groups.push({ kind: bucket.kind, visible, hidden, letter: bucket.letter });
  }
  return groups;
}

/**
 * The run's user limit: the last change wins (#1586). A limit bot resets `+l` on
 * every join and part, so only the final value is reported.
 */
function limitGroup(events: readonly ConsolidatableMessage[]): ConsolidationGroup | null {
  let last: ModeChange | null = null;
  for (const e of events) {
    for (const c of e.modes ?? []) {
      if (isLimitChange(c)) last = c;
    }
  }
  if (!last) return null;
  if (last.mode.startsWith('-')) return { kind: 'limitRemoved', visible: [], hidden: 0 };
  return {
    kind: 'limitSet',
    visible: [],
    hidden: 0,
    ...(last.param ? { value: last.param } : {}),
  };
}

function consolidateRun(
  events: readonly ConsolidatableMessage[],
  opts: RunOptions,
): ConsolidationGroup[] {
  const speakersLc: ReadonlySet<string> | null = opts.recentSpeakers
    ? new Set(Array.from(opts.recentSpeakers, (s) => String(s).toLowerCase()))
    : null;
  const maxNames = Math.max(1, opts.maxNames || 5);

  const modeEvents = events.filter((e) => e.type === 'mode');
  const presenceEvents = modeEvents.length > 0 ? events.filter((e) => e.type !== 'mode') : events;

  // Keyed by lowercased current nick.
  const ids = new Map<string, IdentityState>();
  // seenIndex keeps first-seen order when a rename moves an entry to a new key.
  let seenCounter = 0;

  for (const e of presenceEvents) {
    if (e.type === 'nick') {
      const oldLc = String(e.nick || '').toLowerCase();
      const newLc = String(e.newNick || '').toLowerCase();
      const existing = ids.get(oldLc);
      if (existing) {
        existing.actions.push('R');
        existing.displayNick = e.newNick ?? '';
        ids.delete(oldLc);
        ids.set(newLc, existing);
      } else {
        ids.set(newLc, {
          displayNick: e.newNick ?? '',
          originalNick: e.nick ?? '',
          actions: ['R'],
          seenIndex: seenCounter++,
        });
      }
    } else {
      const lc = String(e.nick || '').toLowerCase();
      let state = ids.get(lc);
      if (!state) {
        state = {
          displayNick: e.nick ?? '',
          originalNick: e.nick ?? '',
          actions: [],
          seenIndex: seenCounter++,
        };
        ids.set(lc, state);
      }
      if (e.type === 'join') state.actions.push('J');
      else if (e.type === 'part' || e.type === 'quit') state.actions.push('L');
      else if (e.type === 'chghost') state.actions.push('H');
    }
  }

  const buckets: Record<IdentityKind, Array<NickEntry | RenameEntry>> = {
    joined: [],
    left: [],
    reconnected: [],
    joinedAndLeft: [],
    renamed: [],
    rehosted: [],
  };
  const sorted = Array.from(ids.values()).toSorted((a, b) => a.seenIndex - b.seenIndex);
  for (const id of sorted) {
    const cls = classify(id.actions);
    if (cls === 'renamed') {
      buckets.renamed.push({ from: id.originalNick, to: id.displayNick });
    } else {
      buckets[cls].push({ nick: id.displayNick });
    }
  }

  const groupOrder: IdentityKind[] = [
    'joined',
    'left',
    'reconnected',
    'joinedAndLeft',
    'renamed',
    'rehosted',
  ];
  const groups: ConsolidationGroup[] = [];
  for (const kind of groupOrder) {
    if (buckets[kind].length === 0) continue;
    const { visible, hidden } = cap(buckets[kind], maxNames, speakersLc);
    groups.push({ kind, visible, hidden });
  }
  groups.push(...modeGroups(modeEvents, maxNames, speakersLc));
  const limit = limitGroup(modeEvents);
  if (limit) groups.push(limit);
  return groups;
}

export function consolidateRows<R extends MessageStreamRow>(
  rows: readonly R[],
  options: ConsolidateOptions = {},
): Array<R | ConsolidationRow> {
  if (!options.enabled) return rows.slice();
  const opts: RunOptions = {
    recentSpeakers: options.recentSpeakers || null,
    maxNames: options.maxNames || 5,
  };
  const out: Array<R | ConsolidationRow> = [];
  let run: R[] = [];

  const flush = (): void => {
    if (run.length === 0) return;
    if (run.length === 1) {
      out.push(run[0]);
      run = [];
      return;
    }
    // Rows enter `run` only with `r.m` present.
    const events = run.map((r) => r.m as ConsolidatableMessage);
    const groups = consolidateRun(events, opts);
    // Unreachable unless foldsIntoRun widens to a type no pass reports; avoids a
    // blank summary.
    if (groups.length === 0) {
      out.push(...run);
      run = [];
      return;
    }
    const expanded = !!options.isExpanded?.(run);
    const ids = events.map((e) => Number(e.id)).filter((id) => id > 0);
    out.push({
      consolidation: true,
      groups,
      eventCount: events.length,
      time: events[events.length - 1].time,
      firstId: ids.length ? ids.reduce((a, b) => Math.min(a, b)) : null,
      lastId: ids.length ? ids.reduce((a, b) => Math.max(a, b)) : null,
      key: `cons:${run[0].key}-${run[run.length - 1].key}`,
      rows: run,
      ...(expanded ? { expanded } : {}),
    });
    if (expanded) out.push(...run);
    run = [];
  };

  for (const r of rows) {
    if (r && r.m && foldsIntoRun(r.m)) {
      run.push(r);
    } else {
      flush();
      out.push(r);
    }
  }
  flush();
  return out;
}

export function consolidateMessages(
  messages: readonly ConsolidatableMessage[],
  options: ConsolidateOptions = {},
): Array<MessageStreamRow | ConsolidationRow> {
  const rows: MessageStreamRow[] = messages.map((m, i) => ({ m, key: m.id ?? `idx:${i}` }));
  return consolidateRows(rows, { enabled: true, ...options });
}

export { CONSOLIDATABLE_TYPES };
