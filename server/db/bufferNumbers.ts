// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { resolveBuffer } from './bufferResolve.js';

// Numbered buffers (#1734). A number names one buffer and a buffer has one
// number, per user.

export interface BufferNumberEntry {
  bufferId: number;
  number: number;
}

const listStmt = db.prepare(`
  SELECT buffer_id AS bufferId, number FROM buffer_numbers
  WHERE user_id = ?
  ORDER BY number ASC
`);

const takeStmt = db.prepare(`
  DELETE FROM buffer_numbers
  WHERE user_id = ? AND (number = ? OR buffer_id = ?)
`);

const insertStmt = db.prepare(`
  INSERT INTO buffer_numbers (user_id, buffer_id, number) VALUES (?, ?, ?)
`);

const clearStmt = db.prepare(`
  DELETE FROM buffer_numbers WHERE user_id = ? AND buffer_id = ?
`);

const numberOfStmt = db.prepare(`
  SELECT number FROM buffer_numbers WHERE user_id = ? AND buffer_id = ?
`);

const holderStmt = db.prepare(`
  SELECT buffer_id AS bufferId FROM buffer_numbers WHERE user_id = ? AND number = ?
`);

export function listBufferNumbers(userId: number): BufferNumberEntry[] {
  return listStmt.all(userId) as BufferNumberEntry[];
}

export interface BufferNumberChange {
  /** The number the buffer had before, null for none. */
  had: number | null;
  /** The other buffer the number was taken from, null when it was free. */
  takenFrom: number | null;
}

// The number moves: whichever buffer held it loses it, and the buffer's old
// number is freed.
const setTx = db.transaction(
  (userId: number, bufferId: number, number: number): BufferNumberChange => {
    const had = (numberOfStmt.get(userId, bufferId) as { number: number } | undefined)?.number;
    const holder = (holderStmt.get(userId, number) as { bufferId: number } | undefined)?.bufferId;
    takeStmt.run(userId, number, bufferId);
    insertStmt.run(userId, bufferId, number);
    return {
      had: had ?? null,
      takenFrom: holder !== undefined && holder !== bufferId ? holder : null,
    };
  },
);

export function setBufferNumber(
  userId: number,
  bufferId: number,
  number: number,
): BufferNumberChange {
  return setTx.immediate(userId, bufferId, number);
}

const clearTx = db.transaction((userId: number, bufferId: number): number | null => {
  const had = (numberOfStmt.get(userId, bufferId) as { number: number } | undefined)?.number;
  if (had === undefined) return null;
  clearStmt.run(userId, bufferId);
  return had;
});

/** The number the buffer had, null when it had none. */
export function clearBufferNumber(userId: number, bufferId: number): number | null {
  return clearTx.immediate(userId, bufferId);
}

/** By name, for a caller about to delete the row: the cascade would take the
 *  number without anyone telling the clients. True when it had one. */
export function clearBufferNumberByName(
  userId: number,
  networkId: number,
  target: string,
): boolean {
  const buffer = resolveBuffer(userId, networkId, target);
  return buffer ? clearBufferNumber(userId, buffer.id) !== null : false;
}
