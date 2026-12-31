// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Deletes expired ignore rules and updates open tabs' lists (#301). Matching
// already honors expiry at call time, so this is cleanup only.

import ignoreRulesService from './ignoreRulesService.js';
import { timeSyncWork } from '../syncWork.js';
import { fanOutIgnoreList, refreshDmReadState } from '../ws/wsHub.js';

const SWEEP_INTERVAL_MS = 60 * 1000;
let timer: ReturnType<typeof setInterval> | null = null;

export function sweepExpiredIgnores(): void {
  let affected: { userId: number; networkId: number | null }[];
  try {
    affected = timeSyncWork('ignore sweep', () => ignoreRulesService.sweepExpired());
  } catch (e) {
    console.warn('[ignore] expiry sweep failed:', (e as Error)?.message || e);
    return;
  }
  // networkId null = a global rule lapsed.
  for (const { userId, networkId } of affected) fanOutIgnoreList(userId, networkId);
  // A lapsed mute un-mutes a DM's badge (#1192). One DM walk per user: every
  // network (null) when a global rule lapsed, else each touched network once.
  const scopes = new Map<number, Set<number> | null>();
  for (const { userId, networkId } of affected) {
    const cur = scopes.get(userId);
    if (cur === null) continue;
    if (networkId == null) scopes.set(userId, null);
    else (cur ?? scopes.set(userId, new Set()).get(userId)!).add(networkId);
  }
  for (const [userId, nets] of scopes) {
    if (nets === null) refreshDmReadState(userId, null);
    else for (const nid of nets) refreshDmReadState(userId, nid);
  }
}

export function startIgnoreSweeper(): void {
  if (timer) return;
  timer = setInterval(sweepExpiredIgnores, SWEEP_INTERVAL_MS);
  timer.unref();
}

export function stopIgnoreSweeper(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
