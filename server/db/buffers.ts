// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { encryptSecret, decryptSecret } from '../utils/secretCrypto.js';
import { foldTargetWith, normalizeCasemapping } from './casemapping.js';
import { isChannelTarget, isDccChatTarget } from '../../shared/channels.js';
import type { Casemapping } from './casemapping.js';

// The buffer registry: a buffer exists because a row exists here, and closing
// is a state flip. `target` keeps display casing (first writer wins);
// `target_folded` is the only lookup key (#268/#289/#327).
// A join echo or a message creates and reopens rows; a NOTICE may create but
// never reopens; part/kick only lower autojoin.

export type BufferKind = 'channel' | 'dm' | 'dcc' | 'server' | 'system';
export type BufferState = 'open' | 'closed';

export interface BufferRecord {
  id: number;
  userId: number;
  networkId: number | null;
  target: string;
  kind: BufferKind;
  state: BufferState;
  autojoin: boolean;
  /** Decrypted channel +k key, null when keyless. */
  key: string | null;
  createdAt: string;
  closedAt: string | null;
}

/** Unicode-lowercase fold, for the system buffer and any network that has not
 *  declared a CASEMAPPING. Network-scoped callers use `foldTargetFor`. */
export function foldTarget(target: string): string {
  return target.toLowerCase();
}

const casemappingStmt = db.prepare(`SELECT casemapping FROM networks WHERE id = ?`);

// Invalidated by the refold pass and by network deletion (SQLite may reuse the id).
const casemappingCache = new Map<number, Casemapping | null>();

/** No argument clears everything: an import rollback reverts sqlite_sequence,
 *  so the retry mints the same ids the cache still holds. */
export function invalidateCasemappingCache(networkId?: number): void {
  if (networkId === undefined) casemappingCache.clear();
  else casemappingCache.delete(networkId);
}

/** The ISUPPORT CASEMAPPING captured on connect (#707); null until declared. */
export function networkCasemapping(networkId: number): Casemapping | null {
  const cached = casemappingCache.get(networkId);
  if (cached !== undefined) return cached;
  const raw = (casemappingStmt.get(networkId) as { casemapping: string | null } | undefined)
    ?.casemapping;
  const mapping = normalizeCasemapping(raw) ?? null;
  casemappingCache.set(networkId, mapping);
  return mapping;
}

export function foldTargetFor(networkId: number | null, raw: string): string {
  if (networkId == null) return foldTarget(raw);
  return foldTargetWith(networkCasemapping(networkId), raw);
}

/** Server/system rows are minted explicitly, never inferred. A `=nick` DCC chat
 *  must not class as 'dm': the kind-keyed queries behind MONITOR and bouncer
 *  playback would pick up a non-IRC target, and MONITOR would send it upstream. */
export function kindForTarget(target: string): BufferKind {
  if (isChannelTarget(target)) return 'channel';
  return isDccChatTarget(target) ? 'dcc' : 'dm';
}

interface BufferRow {
  id: number;
  user_id: number;
  network_id: number | null;
  target: string;
  kind: BufferKind;
  state: BufferState;
  autojoin: number;
  key: string | null;
  created_at: string;
  closed_at: string | null;
}

function toRecord(row: BufferRow): BufferRecord;
function toRecord(row: BufferRow | undefined): BufferRecord | undefined;
function toRecord(row: BufferRow | undefined): BufferRecord | undefined {
  if (!row) return undefined;
  return {
    id: row.id,
    userId: row.user_id,
    networkId: row.network_id,
    target: row.target,
    kind: row.kind,
    state: row.state,
    autojoin: !!row.autojoin,
    key: decryptSecret(row.key),
    createdAt: row.created_at,
    closedAt: row.closed_at,
  };
}

// IFNULL on both sides so a NULL network_id (app-scoped) row matches itself.
const getStmt = db.prepare(`
  SELECT * FROM buffers
  WHERE user_id = ? AND IFNULL(network_id, 0) = IFNULL(?, 0) AND target_folded = ?
`);

const insertStmt = db.prepare(`
  INSERT INTO buffers (user_id, network_id, target, target_folded, kind, state, autojoin, key)
  VALUES (@userId, @networkId, @target, @targetFolded, @kind, @state, @autojoin, @key)
`);

const reopenStmt = db.prepare(`
  UPDATE buffers SET state = 'open', closed_at = NULL
  WHERE user_id = ? AND IFNULL(network_id, 0) = IFNULL(?, 0) AND target_folded = ?
    AND state = 'closed'
`);

// Server/system rows are permanent; the kind guard makes closing one impossible.
const closeStmt = db.prepare(`
  UPDATE buffers SET state = 'closed', closed_at = datetime('now')
  WHERE user_id = ? AND IFNULL(network_id, 0) = IFNULL(?, 0) AND target_folded = ?
    AND state = 'open' AND kind NOT IN ('server', 'system')
`);

const setAutojoinStmt = db.prepare(`
  UPDATE buffers SET autojoin = ?
  WHERE user_id = ? AND IFNULL(network_id, 0) = IFNULL(?, 0) AND target_folded = ?
`);

const setKeyStmt = db.prepare(`
  UPDATE buffers SET key = ?
  WHERE user_id = ? AND IFNULL(network_id, 0) = IFNULL(?, 0) AND target_folded = ?
`);

// Kind guard: satellite rows cascade from buffers(id), so deleting a sentinel
// row would take its read pointer and messages with it.
const deleteStmt = db.prepare(`
  DELETE FROM buffers
  WHERE user_id = ? AND IFNULL(network_id, 0) = IFNULL(?, 0) AND target_folded = ?
    AND kind NOT IN ('server', 'system')
`);

// Import path: closes with the archive's closed_at.
const setClosedAtStmt = db.prepare(`
  UPDATE buffers SET state = 'closed', closed_at = ?
  WHERE user_id = ? AND IFNULL(network_id, 0) = IFNULL(?, 0) AND target_folded = ?
`);

// Listings skip a row a merge is still draining (merged_into set, #1307).
const listForUserStmt = db.prepare(`
  SELECT * FROM buffers WHERE user_id = ? AND merged_into IS NULL
  ORDER BY network_id, target_folded
`);

const listForNetworkStmt = db.prepare(`
  SELECT * FROM buffers WHERE network_id = ? AND merged_into IS NULL ORDER BY target_folded
`);

const listChannelBuffersStmt = db.prepare(`
  SELECT * FROM buffers
  WHERE network_id = ? AND kind = 'channel' AND merged_into IS NULL
  ORDER BY target_folded
`);

const listAutojoinStmt = db.prepare(`
  SELECT * FROM buffers
  WHERE network_id = ? AND kind = 'channel' AND autojoin = 1 AND merged_into IS NULL
  ORDER BY target_folded
`);

const listOpenDmsStmt = db.prepare(`
  SELECT * FROM buffers
  WHERE network_id = ? AND kind = 'dm' AND state = 'open' AND merged_into IS NULL
  ORDER BY target_folded
`);

/** Decrypts the key; hot paths that need only existence or state use getState. */
export function getBuffer(
  userId: number,
  networkId: number | null,
  target: string,
): BufferRecord | undefined {
  return toRecord(
    getStmt.get(userId, networkId, foldTargetFor(networkId, target)) as BufferRow | undefined,
  );
}

// Decrypt-free projections for the per-event hot paths. A key stored under a
// rotated key-id makes decryptSecret throw, which must not happen in fanout.
const stateStmt = db.prepare(`
  SELECT state FROM buffers
  WHERE user_id = ? AND IFNULL(network_id, 0) = IFNULL(?, 0) AND target_folded = ?
`);

const listStatesForUserStmt = db.prepare(`
  SELECT id, network_id, target, target_folded, state FROM buffers
  WHERE user_id = ? AND merged_into IS NULL ORDER BY network_id, target_folded
`);

const closedFoldedForNetworkStmt = db.prepare(`
  SELECT target_folded FROM buffers
  WHERE network_id = ? AND state = 'closed' AND merged_into IS NULL
`);

const autojoinFlagStmt = db.prepare(`
  SELECT autojoin FROM buffers
  WHERE user_id = ? AND IFNULL(network_id, 0) = IFNULL(?, 0) AND target_folded = ?
`);

/** Undefined when no row exists. */
export function getState(
  userId: number,
  networkId: number | null,
  target: string,
): BufferState | undefined {
  return (
    stateStmt.get(userId, networkId, foldTargetFor(networkId, target)) as
      | { state: BufferState }
      | undefined
  )?.state;
}

export interface BufferStateRow {
  id: number;
  networkId: number | null;
  target: string;
  targetFolded: string;
  state: BufferState;
}

export function listStatesForUser(userId: number): BufferStateRow[] {
  return (
    listStatesForUserStmt.all(userId) as Array<{
      id: number;
      network_id: number | null;
      target: string;
      target_folded: string;
      state: BufferState;
    }>
  ).map((r) => ({
    id: r.id,
    networkId: r.network_id,
    target: r.target,
    targetFolded: r.target_folded,
    state: r.state,
  }));
}

/** Shared by the bouncer's playback burst and CHATHISTORY TARGETS. */
export function closedFoldedSetForNetwork(networkId: number): Set<string> {
  const set = new Set<string>();
  for (const r of closedFoldedForNetworkStmt.all(networkId) as Array<{ target_folded: string }>) {
    set.add(r.target_folded);
  }
  return set;
}

export function isClosed(userId: number, networkId: number | null, target: string): boolean {
  return getState(userId, networkId, target) === 'closed';
}

/** Decrypt-free (#868): runs inside the IRC error handler, where getBuffer's
 *  decryptSecret could throw. False when no row exists. */
export function isAutojoin(userId: number, networkId: number | null, target: string): boolean {
  const row = autojoinFlagStmt.get(userId, networkId, foldTargetFor(networkId, target)) as
    | { autojoin: number }
    | undefined;
  return !!row?.autojoin;
}

export interface EnsureResult {
  record: BufferRecord;
  created: boolean;
  reopened: boolean;
}

// `:server:<netId>` and `:system:` rows are minted at network/user creation and
// below, never by the channel/dm paths: kindForTarget would class a
// ':'-prefixed name as a DM.

const networkOwnerStmt = db.prepare(`SELECT user_id FROM networks WHERE id = ?`);

const sentinelInsertStmt = db.prepare(`
  INSERT INTO buffers (user_id, network_id, target, target_folded, kind, state, autojoin, key)
  VALUES (?, ?, ?, ?, ?, 'open', 0, NULL)
  ON CONFLICT(user_id, IFNULL(network_id, 0), target_folded) DO NOTHING
`);

/** Undefined only for an unknown networkId. */
export function ensureServerBuffer(networkId: number): BufferRecord | undefined {
  const owner = networkOwnerStmt.get(networkId) as { user_id: number } | undefined;
  if (!owner) return undefined;
  const target = `:server:${networkId}`;
  sentinelInsertStmt.run(owner.user_id, networkId, target, target, 'server');
  return toRecord(getStmt.get(owner.user_id, networkId, target) as BufferRow | undefined);
}

export function ensureSystemBuffer(userId: number): BufferRecord {
  sentinelInsertStmt.run(userId, null, ':system:', ':system:', 'system');
  return toRecord(getStmt.get(userId, null, ':system:') as BufferRow);
}

/** Undefined for non-sentinel targets. */
function ensureSentinel(
  userId: number,
  networkId: number | null,
  target: string,
): EnsureResult | undefined {
  if (!target.startsWith(':')) return undefined;
  const record =
    target === ':system:' || networkId == null
      ? ensureSystemBuffer(userId)
      : ensureServerBuffer(networkId);
  if (!record) {
    throw new Error(`ensureSentinel: no network ${networkId} for target ${target}`);
  }
  return { record, created: false, reopened: false };
}

/** Makes (user, network, target) exist and be open. `autojoin` changes only
 *  when passed. `key`: undefined leaves it, null clears it. An existing row's
 *  target casing is never rewritten. */
const ensureOpenTx = db.transaction(
  (
    userId: number,
    networkId: number | null,
    target: string,
    opts: { kind?: BufferKind; autojoin?: boolean; key?: string | null } = {},
  ): EnsureResult => {
    const sentinel = ensureSentinel(userId, networkId, target);
    if (sentinel) return sentinel;
    const folded = foldTargetFor(networkId, target);
    const existing = getStmt.get(userId, networkId, folded) as BufferRow | undefined;
    if (!existing) {
      insertStmt.run({
        userId,
        networkId,
        target,
        targetFolded: folded,
        kind: opts.kind ?? kindForTarget(target),
        state: 'open',
        autojoin: opts.autojoin ? 1 : 0,
        key: opts.key === undefined ? null : encryptSecret(opts.key),
      });
      return {
        record: toRecord(getStmt.get(userId, networkId, folded) as BufferRow),
        created: true,
        reopened: false,
      };
    }
    const reopened = existing.state === 'closed';
    if (reopened) reopenStmt.run(userId, networkId, folded);
    if (opts.autojoin !== undefined && !!existing.autojoin !== opts.autojoin) {
      setAutojoinStmt.run(opts.autojoin ? 1 : 0, userId, networkId, folded);
    }
    if (opts.key !== undefined) {
      setKeyStmt.run(encryptSecret(opts.key), userId, networkId, folded);
    }
    return {
      record: toRecord(getStmt.get(userId, networkId, folded) as BufferRow),
      created: false,
      reopened,
    };
  },
);

type EnsureOpenOpts = { kind?: BufferKind; autojoin?: boolean; key?: string | null };

// The usual call finds the row open with nothing to change. That read stays
// outside the transaction, which waits for the write lock; the transaction
// reads again before it writes.
export function ensureOpen(
  userId: number,
  networkId: number | null,
  target: string,
  opts: EnsureOpenOpts = {},
): EnsureResult {
  if (!target.startsWith(':') && opts.key === undefined) {
    const existing = getStmt.get(userId, networkId, foldTargetFor(networkId, target)) as
      | BufferRow
      | undefined;
    if (
      existing &&
      existing.state !== 'closed' &&
      (opts.autojoin === undefined || !!existing.autojoin === opts.autojoin)
    ) {
      return { record: toRecord(existing), created: false, reopened: false };
    }
  }
  return ensureOpenTx(userId, networkId, target, opts);
}

/** Insert-if-absent that never reopens: a NOTICE must not resurrect a buffer
 *  the user closed. `closed` mints the row closed (an ignored sender's first
 *  DM line), with closed_at stamped so closed-buffer GC ages it out. */
const ensureExistsTx = db.transaction(
  (
    userId: number,
    networkId: number | null,
    target: string,
    opts: { kind?: BufferKind; closed?: boolean } = {},
  ): { record: BufferRecord; created: boolean } => {
    const sentinel = ensureSentinel(userId, networkId, target);
    if (sentinel) return { record: sentinel.record, created: sentinel.created };
    const folded = foldTargetFor(networkId, target);
    const existing = getStmt.get(userId, networkId, folded) as BufferRow | undefined;
    if (existing) return { record: toRecord(existing), created: false };
    insertStmt.run({
      userId,
      networkId,
      target,
      targetFolded: folded,
      kind: opts.kind ?? kindForTarget(target),
      state: 'open',
      autojoin: 0,
      key: null,
    });
    if (opts.closed) closeStmt.run(userId, networkId, folded);
    return {
      record: toRecord(getStmt.get(userId, networkId, folded) as BufferRow),
      created: true,
    };
  },
);

// As ensureOpen: an existing row is read outside the transaction.
export function ensureExists(
  userId: number,
  networkId: number | null,
  target: string,
  opts: { kind?: BufferKind; closed?: boolean } = {},
): { record: BufferRecord; created: boolean } {
  if (!target.startsWith(':')) {
    const existing = getStmt.get(userId, networkId, foldTargetFor(networkId, target)) as
      | BufferRow
      | undefined;
    if (existing) return { record: toRecord(existing), created: false };
  }
  return ensureExistsTx(userId, networkId, target, opts);
}

/** True if a row flipped; the buffer-reopened fanout keys off this. */
export function reopen(userId: number, networkId: number | null, target: string): boolean {
  return reopenStmt.run(userId, networkId, foldTargetFor(networkId, target)).changes > 0;
}

/** A no-op when the row does not exist: closing never creates a buffer. */
export function close(userId: number, networkId: number | null, target: string): boolean {
  return closeStmt.run(userId, networkId, foldTargetFor(networkId, target)).changes > 0;
}

/** Lowered on part/kick/470/442 so a failed or abandoned channel never
 *  auto-rejoins; raised only by the join echo. */
export function setAutojoin(
  userId: number,
  networkId: number | null,
  target: string,
  autojoin: boolean,
): void {
  setAutojoinStmt.run(autojoin ? 1 : 0, userId, networkId, foldTargetFor(networkId, target));
}

/** Null clears (MODE -k). */
export function setChannelKey(
  userId: number,
  networkId: number | null,
  target: string,
  key: string | null,
): void {
  setKeyStmt.run(encryptSecret(key), userId, networkId, foldTargetFor(networkId, target));
}

/** Config-time seed (default_channels): a new row carries autojoin and key but
 *  stays 'closed' with NULL closed_at until its first join echo, so a
 *  never-joined channel stays out of the sidebar. An existing row only gains
 *  autojoin and, when passed, the key; its state is untouched. */
export const seedAutojoinChannel = db.transaction(
  (userId: number, networkId: number, target: string, key?: string | null): void => {
    const folded = foldTargetFor(networkId, target);
    const existing = getStmt.get(userId, networkId, folded) as BufferRow | undefined;
    if (!existing) {
      insertStmt.run({
        userId,
        networkId,
        target,
        targetFolded: folded,
        kind: 'channel',
        state: 'closed',
        autojoin: 1,
        key: key == null ? null : encryptSecret(key),
      });
      return;
    }
    setAutojoinStmt.run(1, userId, networkId, folded);
    if (key !== undefined) setKeyStmt.run(encryptSecret(key), userId, networkId, folded);
  },
);

/** Import merge: autojoin = MAX, key = first non-null, closed wins and carries
 *  its closed_at. `key` is plaintext from the archive. */
export const importRow = db.transaction(
  (row: {
    userId: number;
    networkId: number | null;
    target: string;
    kind?: BufferKind;
    state: BufferState;
    autojoin?: boolean;
    key?: string | null;
    closedAt?: string | null;
  }): void => {
    const folded = foldTargetFor(row.networkId, row.target);
    const existing = getStmt.get(row.userId, row.networkId, folded) as BufferRow | undefined;
    if (!existing) {
      insertStmt.run({
        userId: row.userId,
        networkId: row.networkId,
        target: row.target,
        targetFolded: folded,
        kind: row.kind ?? kindForTarget(row.target),
        state: row.state,
        autojoin: row.autojoin ? 1 : 0,
        key: row.key == null ? null : encryptSecret(row.key),
      });
      if (row.state === 'closed' && row.closedAt != null) {
        setClosedAtStmt.run(row.closedAt, row.userId, row.networkId, folded);
      }
      return;
    }
    if (row.autojoin && !existing.autojoin) {
      setAutojoinStmt.run(1, row.userId, row.networkId, folded);
    }
    if (row.key != null && existing.key == null) {
      setKeyStmt.run(encryptSecret(row.key), row.userId, row.networkId, folded);
    }
    // Also stamps a row already closed with no timestamp (a never-surfaced seed).
    if (row.state === 'closed' && (existing.state === 'open' || row.closedAt != null)) {
      setClosedAtStmt.run(row.closedAt ?? null, row.userId, row.networkId, folded);
    }
  },
);

/** For a buffer with no history left. Callers with history use
 *  setAutojoin(false) so the buffer and its messages survive. */
export function deleteBuffer(userId: number, networkId: number | null, target: string): boolean {
  return deleteStmt.run(userId, networkId, foldTargetFor(networkId, target)).changes > 0;
}

export function listForUser(userId: number): BufferRecord[] {
  return (listForUserStmt.all(userId) as BufferRow[]).map((r) => toRecord(r));
}

export function listForNetwork(networkId: number): BufferRecord[] {
  return (listForNetworkStmt.all(networkId) as BufferRow[]).map((r) => toRecord(r));
}

export function listChannelsForNetwork(networkId: number): BufferRecord[] {
  return (listChannelBuffersStmt.all(networkId) as BufferRow[]).map((r) => toRecord(r));
}

export function listAutojoinChannels(networkId: number): BufferRecord[] {
  return (listAutojoinStmt.all(networkId) as BufferRow[]).map((r) => toRecord(r));
}

/** The MONITOR/presence seed. */
export function listOpenDms(networkId: number): BufferRecord[] {
  return (listOpenDmsStmt.all(networkId) as BufferRow[]).map((r) => toRecord(r));
}
