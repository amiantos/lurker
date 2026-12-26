// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Folds an IRC nick or channel by its network's CASEMAPPING (#1425): under
// rfc1459 `[ \ ] ^` are the upper case of `{ | } ~`. A bare `toLowerCase()`
// misses those, and on an ascii network folds letters the server keeps apart.
// Do not key a map shared with the server by the result: its lowercase-keyed
// maps use its own rule.

import { foldTargetWith, type Casemapping } from '../../../shared/casemapping.js';
import { useNetworksStore } from '../stores/networks.js';

// Per-mapping memo: a speaker lookup folds the member list for every rendered
// row. Emptied when it passes MEMO_MAX.
const MEMO_MAX = 20_000;
const memos = new Map<Casemapping | null, Map<string, string>>();

function folderWith(mapping: Casemapping | null): (name: string) => string {
  let memo = memos.get(mapping);
  if (!memo) memos.set(mapping, (memo = new Map()));
  const cache = memo;
  return (name) => {
    let folded = cache.get(name);
    if (folded === undefined) {
      if (cache.size >= MEMO_MAX) cache.clear();
      cache.set(name, (folded = foldTargetWith(mapping, name)));
    }
    return folded;
  };
}

/**
 * Reads the store once, for a loop. Call it inside a computed or a render so a
 * `casemapping` frame re-runs the caller.
 */
export function folderFor(networkId: number | string | null | undefined): (name: string) => string {
  // `states?.`: a store with no network state yet folds as an undeclared network.
  const mapping = networkId == null ? null : useNetworksStore().states?.[networkId]?.casemapping;
  return folderWith(mapping ?? null);
}

export function foldName(networkId: number | string | null | undefined, name: string): string {
  return folderFor(networkId)(name);
}

export function sameName(
  networkId: number | string | null | undefined,
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  return a === b || foldName(networkId, a) === foldName(networkId, b);
}

/**
 * The key of `map` that names `name`. A map the server fills is keyed by the
 * casing of its buffer row, which can differ from the open buffer's (#327).
 */
export function findNameKey(
  networkId: number | string | null | undefined,
  map: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  if (!map) return undefined;
  if (name in map) return name;
  const fold = folderFor(networkId);
  const folded = fold(name);
  return Object.keys(map).find((k) => fold(k) === folded);
}

/**
 * Every key of `map` that names `name`. More than one after a merge whose
 * absorbed entry the server cased differently from the open buffer.
 */
export function findNameKeys(
  networkId: number | string | null | undefined,
  map: Record<string, unknown>,
  name: string,
): string[] {
  const fold = folderFor(networkId);
  const folded = fold(name);
  return Object.keys(map).filter((k) => k === name || fold(k) === folded);
}

/**
 * sameName, or equal ignoring letter case. For "is this me" and "is this the
 * open channel" checks, where a miss costs more than a false match: ergo
 * declares `CASEMAPPING=ascii` and still folds `Élan` to `élan`. Not for keying.
 */
export function sameNameLoose(
  networkId: number | string | null | undefined,
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  return sameName(networkId, a, b) || a.toLowerCase() === b.toLowerCase();
}
