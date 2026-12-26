// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import {
  foldTargetFor,
  ensureServerBuffer,
  ensureExists,
  kindForTarget,
  setAutojoin,
} from './buffers.js';
import type { BufferKind, BufferState } from './buffers.js';

// Name → buffer_id resolution. Uncached: it is one idx_buffers_key point
// seek, and a name→id cache would be a second place storing the name.
//
// Names are folded by the network's ISUPPORT CASEMAPPING (#707), Unicode
// lowercase until a network declares one.

export { foldTargetFor } from './buffers.js';

/** Carries no +k key material: a rotated secret must not make resolution
 *  throw. */
export interface BufferIdentity {
  id: number;
  userId: number;
  networkId: number | null;
  target: string;
  targetFolded: string;
  kind: BufferKind;
  state: BufferState;
}

interface IdentityRow {
  id: number;
  user_id: number;
  network_id: number | null;
  target: string;
  target_folded: string;
  kind: BufferKind;
  state: BufferState;
}

const IDENTITY_COLS = `id, user_id, network_id, target, target_folded, kind, state`;

function toIdentity(row: IdentityRow | undefined): BufferIdentity | undefined {
  if (!row) return undefined;
  return {
    id: row.id,
    userId: row.user_id,
    networkId: row.network_id,
    target: row.target,
    targetFolded: row.target_folded,
    kind: row.kind,
    state: row.state,
  };
}

const byUserStmt = db.prepare(`
  SELECT ${IDENTITY_COLS} FROM buffers
  WHERE user_id = ? AND IFNULL(network_id, 0) = IFNULL(?, 0) AND target_folded = ?
`);

// Messages carry no user_id, so the owner is derived from the network.
const byNetworkStmt = db.prepare(`
  SELECT ${IDENTITY_COLS} FROM buffers
  WHERE user_id = (SELECT user_id FROM networks WHERE id = ?)
    AND IFNULL(network_id, 0) = ?
    AND target_folded = ?
`);

// Excludes a row a merge is still draining (#1307): the merge told clients
// that id is gone.
const byIdStmt = db.prepare(
  `SELECT ${IDENTITY_COLS} FROM buffers WHERE id = ? AND merged_into IS NULL`,
);

export function resolveBuffer(
  userId: number,
  networkId: number | null,
  target: string,
): BufferIdentity | undefined {
  return toIdentity(
    byUserStmt.get(userId, networkId, foldTargetFor(networkId, target)) as IdentityRow | undefined,
  );
}

export function resolveBufferIdByNetwork(networkId: number, target: string): number | undefined {
  return (
    byNetworkStmt.get(networkId, networkId, foldTargetFor(networkId, target)) as
      | IdentityRow
      | undefined
  )?.id;
}

const drainingIntoStmt = db.prepare(
  `SELECT id FROM buffers WHERE merged_into = ? ORDER BY id DESC`,
);

/** Ids of rows a merge is still draining into `bufferId` (#1307). Their
 *  messages are this buffer's older history that has not arrived. */
export function drainingInto(bufferId: number): number[] {
  return (drainingIntoStmt.all(bufferId) as Array<{ id: number }>).map((r) => r.id);
}

/**
 * For the lookups a write depends on (the line a REDACT, a reaction or a
 * reply names), where a miss during a drain would be permanent. The survivor
 * is tried first: the newest copy of a msgid wins.
 */
export function findAcrossDrain<T>(
  bufferId: number,
  find: (id: number) => T | null | undefined,
): T | null {
  const found = find(bufferId);
  if (found != null) return found;
  for (const id of drainingInto(bufferId)) {
    const older = find(id);
    if (older != null) return older;
  }
  return null;
}

export function getBufferById(id: number): BufferIdentity | undefined {
  return toIdentity(byIdStmt.get(id) as IdentityRow | undefined);
}

/** A bufferId that does not belong to the user resolves to nothing. */
export function requireBufferForUser(userId: number, id: number): BufferIdentity | undefined {
  const found = getBufferById(id);
  return found && found.userId === userId ? found : undefined;
}

const networkOwnerStmt = db.prepare(`SELECT user_id FROM networks WHERE id = ?`);

/**
 * Mints an open row for a target that has none. An existing closed row is
 * returned with its state untouched, so wsHub's reopen gate still decides
 * whether the buffer resurfaces.
 *
 * A stray ':'-prefixed non-sentinel target (an imported ':server:<foreignId>')
 * is minted 'server'-kinded so kindForTarget never claims it.
 *
 * A DM whose first line is from an ignored sender is minted closed, so an
 * ignored user cannot put a DM in the sidebar.
 */
export function resolveOrMintForInsert(
  networkId: number,
  target: string,
  fromIgnored = false,
): number | undefined {
  const found = resolveBufferIdByNetwork(networkId, target);
  if (found !== undefined) return found;
  if (target === `:server:${networkId}`) return ensureServerBuffer(networkId)?.id;
  const owner = networkOwnerStmt.get(networkId) as { user_id: number } | undefined;
  if (!owner) return undefined;
  const kind: BufferKind | undefined = target.startsWith(':') ? 'server' : undefined;
  const closed = fromIgnored && !kind && kindForTarget(target) === 'dm';
  return ensureExists(owner.user_id, networkId, target, {
    ...(kind ? { kind } : {}),
    ...(closed ? { closed } : {}),
  }).record.id;
}

/**
 * The id of a channel the connection is in. The join echo writes its row; one
 * lost since is written again here as the echo writes it, with autojoin on (the
 * socket is in the channel, and a restore reads autojoin off as "the user
 * left"). The lookup reads no key column, so a key that no longer decrypts
 * (#868) cannot throw. Undefined only when the write fails.
 */
export function joinedChannelBufferId(
  userId: number,
  networkId: number,
  name: string,
): number | undefined {
  const found = resolveBuffer(userId, networkId, name)?.id;
  if (found !== undefined) return found;
  try {
    const { id } = ensureExists(userId, networkId, name, { kind: 'channel' }).record;
    setAutojoin(userId, networkId, name, true);
    return id;
  } catch {
    return undefined;
  }
}
