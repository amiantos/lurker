// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { EventEmitter } from 'events';
import { upsertDraft, clearDraft, listForUser, getDraftForBuffer } from '../db/drafts.js';
import type { DraftRow } from '../db/drafts.js';
import { resolveBuffer } from '../db/bufferResolve.js';
import type { DraftReplyRef } from '../../shared/replies.js';
import { sqliteUtcToIso } from '../utils/sqliteDatetime.js';

// Drafts are last-write-wins per buffer, where "last" is by when the text was
// typed, not when it arrived: a device that was offline must not overwrite a
// newer draft or bring back one that was sent elsewhere.
//
// A draft with no text and no reply is a delete. A reply with no text is a draft.
//
// `reply`: undefined keeps the stored one, null clears it. Emptying the text with
// no reply key clears the whole draft, for clients that know nothing of replies.
// A reply that does not resolve is dropped.

/**
 * - `base`: the revision of this buffer's draft the client last had. If it equals
 *   the current one, the write stands whatever the clocks say.
 * - `ageMs`: how long ago the text was typed, by the client's clock. Only used
 *   when `base` is behind: the write is stale if the draft here was typed later.
 * A write with no guard always stands.
 */
export interface DraftGuard {
  base?: number;
  ageMs?: number;
}

export type DraftWrite =
  | { ok: true; bufferId: number; rev: number }
  /** Nothing stored, nothing announced. */
  | { ok: false; error: 'unknown-buffer' }
  /** `current` undefined: no draft. */
  | { ok: false; error: 'stale'; bufferId: number; rev: number; current: DraftRow | undefined };

// Revision and typed time per (user, buffer). In memory, because it has to
// outlive a cleared draft (the row is deleted).
// After a restart every draft is at `bootRev`, which no client holds, so the
// first write to each is judged on age against the row's timestamp.
interface DraftState {
  rev: number;
  typedMs: number;
}
const bootRev = Date.now();
let lastRev = bootRev;
const states = new Map<string, DraftState>();
const stateKey = (userId: number, bufferId: number): string => `${userId}:${bufferId}`;

function stateOf(userId: number, bufferId: number): DraftState {
  const known = states.get(stateKey(userId, bufferId));
  if (known) return known;
  const iso = sqliteUtcToIso(getDraftForBuffer(userId, bufferId)?.updatedAt);
  return { rev: bootRev, typedMs: iso ? Date.parse(iso) : 0 };
}

function typedAt(guard: DraftGuard | undefined, now: number): number {
  const age = guard?.ageMs;
  return typeof age === 'number' && Number.isFinite(age) && age > 0 ? now - age : now;
}

class DraftsService extends EventEmitter {
  revOf(userId: number, bufferId: number): number {
    return states.get(stateKey(userId, bufferId))?.rev ?? bootRev;
  }

  /** For a change made outside set/clear (a buffer merge). */
  touch(userId: number, bufferId: number): number {
    return this.stamp(userId, bufferId, Date.now());
  }

  private stamp(userId: number, bufferId: number, typedMs: number): number {
    const rev = ++lastRev;
    states.set(stateKey(userId, bufferId), { rev, typedMs });
    return rev;
  }

  // Returns undefined for a write that stands.
  private refuse(
    userId: number,
    bufferId: number,
    guard: DraftGuard | undefined,
    typedMs: number,
  ): Extract<DraftWrite, { error: 'stale' }> | undefined {
    if (!guard) return undefined;
    const state = stateOf(userId, bufferId);
    if (guard.base === state.rev || state.typedMs <= typedMs) return undefined;
    return {
      ok: false,
      error: 'stale',
      bufferId,
      rev: state.rev,
      current: getDraftForBuffer(userId, bufferId),
    };
  }

  set(
    userId: number,
    networkId: number,
    target: string,
    body: unknown,
    reply: DraftReplyRef | null | undefined,
    originWs: unknown = null,
    guard?: DraftGuard,
  ): DraftWrite {
    const text = typeof body === 'string' ? body : '';
    if (text.length === 0 && !reply) return this.clear(userId, networkId, target, originWs, guard);
    const buffer = resolveBuffer(userId, networkId, target);
    if (!buffer) return { ok: false, error: 'unknown-buffer' };
    const typedMs = typedAt(guard, Date.now());
    const refused = this.refuse(userId, buffer.id, guard, typedMs);
    if (refused) return refused;
    const bufferId = upsertDraft(userId, networkId, target, text, reply);
    if (bufferId === undefined) return { ok: false, error: 'unknown-buffer' };
    if (reply === null) {
      const rev = this.stamp(userId, bufferId, typedMs);
      this.emit('change', {
        userId,
        networkId,
        target,
        bufferId,
        body: text,
        reply: null,
        rev,
        originWs,
      });
      return { ok: true, bufferId, rev };
    }
    const stored = getDraftForBuffer(userId, bufferId);
    // A reply sent and not kept: the sender still shows it, so it is told too.
    const dropped = !!reply && !stored?.reply;
    if (!stored?.body && !stored?.reply) {
      // Already judged above, so no guard.
      return this.clear(userId, networkId, target, dropped ? null : originWs, undefined, typedMs);
    }
    const rev = this.stamp(userId, bufferId, typedMs);
    this.emit('change', {
      userId,
      networkId,
      target,
      bufferId,
      body: stored.body,
      reply: stored.reply,
      rev,
      originWs: dropped ? null : originWs,
    });
    return { ok: true, bufferId, rev };
  }

  clear(
    userId: number,
    networkId: number,
    target: string,
    originWs: unknown = null,
    guard?: DraftGuard,
    typedMs: number = typedAt(guard, Date.now()),
  ): DraftWrite {
    const buffer = resolveBuffer(userId, networkId, target);
    if (!buffer) return { ok: false, error: 'unknown-buffer' };
    const refused = this.refuse(userId, buffer.id, guard, typedMs);
    if (refused) return refused;
    const bufferId = clearDraft(userId, networkId, target);
    if (bufferId === undefined) return { ok: false, error: 'unknown-buffer' };
    const rev = this.stamp(userId, bufferId, typedMs);
    this.emit('change', {
      userId,
      networkId,
      target,
      bufferId,
      body: '',
      reply: null,
      rev,
      originWs,
    });
    return { ok: true, bufferId, rev };
  }

  snapshotForUser(userId: number): unknown[] {
    return listForUser(userId).map((d) => ({ ...d, rev: this.revOf(userId, d.bufferId) }));
  }
}

const draftsService = new DraftsService();
export default draftsService;

export function parseDraftGuard(raw: { base?: unknown; age?: unknown }): DraftGuard | undefined {
  const base = typeof raw.base === 'number' && Number.isFinite(raw.base) ? raw.base : undefined;
  const ageMs = typeof raw.age === 'number' && Number.isFinite(raw.age) ? raw.age : undefined;
  if (base === undefined && ageMs === undefined) return undefined;
  return { base, ageMs };
}
