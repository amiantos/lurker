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

export function listBufferNumbers(userId: number): BufferNumberEntry[] {
  return listStmt.all(userId) as BufferNumberEntry[];
}

// The number moves: whichever buffer held it loses it, and the buffer's old
// number is freed.
const setTx = db.transaction((userId: number, bufferId: number, number: number) => {
  takeStmt.run(userId, number, bufferId);
  insertStmt.run(userId, bufferId, number);
});

export function setBufferNumber(userId: number, bufferId: number, number: number): void {
  setTx(userId, bufferId, number);
}

/** By name, for a caller about to delete the row: the cascade would take the
 *  number without anyone telling the clients. True when it had one. */
export function clearBufferNumberByName(
  userId: number,
  networkId: number,
  target: string,
): boolean {
  const buffer = resolveBuffer(userId, networkId, target);
  return buffer ? clearBufferNumber(userId, buffer.id) : false;
}

/** True when the buffer had a number. */
export function clearBufferNumber(userId: number, bufferId: number): boolean {
  return clearStmt.run(userId, bufferId).changes > 0;
}
